"""Event expiry and retention purge.

Expiry (hourly): an event whose end has passed moves to 'expired', and
its unused ('issued') tickets with it. Scanned tickets keep their status:
they are the attendance record. Public lists already hide finished events
at query level (events.not_finished), so expiry is bookkeeping, not what
makes an event disappear.

Purge (after RETENTION_DAYS): personal data of an expired event is
deleted -- tickets and everything hanging off them, hypes, wishlists,
waitlists, reviews, poll votes, media and its Storage objects, Redis keys
under ev:{event_id}:. Before anything is deleted an aggregate row is
written to event_archives. The event row itself stays as a tombstone
(purged_at set), as do orders and payouts: they are financial records,
and keeping the row means no foreign key to it has to be cut.

The purge is a dry run unless called with execute=True. Events under a
hold are skipped: a manual retention_hold, an open theft report, an open
support ticket about the event or its tickets/orders, or an order in a
refund/dispute state. A failure on one event is reported and the rest
continue; re-running is safe (every step is idempotent and an existing
archive row is never overwritten with post-deletion counts).
"""
import logging
from datetime import datetime, timedelta, timezone

from app.core import cache, redis_client

logger = logging.getLogger(__name__)

EXPIRABLE = ["live", "early_access", "on_sale", "sold_out", "ongoing", "completed"]
# Same rule as the public list: no end time means over a day after start.
NO_END_GRACE = timedelta(hours=24)
NOT_SOLD = {"cancelled", "revoked"}
# Order states that mean money may still move. None exist yet (refunds
# are manual in Razorpay -- set events.retention_hold instead); listed so
# the hold works the day they are introduced.
OPEN_REFUND_ORDER_STATUSES = ["refund_requested", "refund_pending", "disputed"]
MEDIA_BUCKET = "event-media"
CHUNK = 200

# (table, column, which ids) in deletion order: children before parents.
# Not listed, so kept: events (tombstone), orders, org_payouts,
# ticket_tiers, event_polls (change requests point at them),
# event_change_requests, team_size_override_requests, event_co_hosts,
# score_events, audit_log.
PURGE_STEPS = [
    ("ticket_scans", "ticket_id", "tickets"),
    ("ticket_assignments", "ticket_id", "tickets"),
    ("ticket_assignments", "group_id", "groups"),
    ("ticket_theft_reports", "ticket_id", "tickets"),
    ("event_reviews", "event_id", "event"),
    ("gate_scan_log", "event_id", "event"),
    ("gate_tokens", "event_id", "event"),
    ("notifications", "event_id", "event"),
    ("user_group_members", "group_id", "groups"),
    ("user_groups", "event_id", "event"),
    ("tickets", "event_id", "event"),
    ("event_hypes", "event_id", "event"),
    ("event_wishlist", "event_id", "event"),
    ("event_waitlist", "event_id", "event"),
    ("event_poll_votes", "poll_id", "polls"),
    ("event_media", "event_id", "event"),
    ("bulk_purchase_requests", "event_id", "event"),
    ("org_feedback_requests", "event_id", "event"),
]

EVENT_COLUMNS = (
    "id, title, category, org_group_id, college_id, starts_at, ends_at, "
    "expired_at, retention_hold, retention_hold_reason"
)


def _chunks(values: list, size: int = CHUNK):
    for i in range(0, len(values), size):
        yield values[i:i + size]


def _ids(supabase, table: str, column: str, values: list, select: str = "id") -> list[dict]:
    rows: list[dict] = []
    for chunk in _chunks(values):
        rows += supabase.table(table).select(select).in_(column, chunk).execute().data or []
    return rows


def _count(supabase, table: str, column: str, values: list) -> int:
    total = 0
    for chunk in _chunks(values):
        total += supabase.table(table).select("*", count="exact").in_(column, chunk).limit(1).execute().count or 0
    return total


def _audit(supabase, actor_id: str | None, action: str, target_id: str | None, metadata: dict) -> None:
    supabase.table("audit_log").insert({
        "actor_id": actor_id,
        "action_type": action,
        "target_type": "event",
        "target_id": target_id,
        "metadata": metadata,
    }).execute()


# ── expiry ────────────────────────────────────────────────────────

def expire_events(supabase, now: datetime | None = None, actor_id: str | None = None) -> dict:
    now = now or datetime.now(timezone.utc)
    cutoff = (now - NO_END_GRACE).isoformat()
    finished = (
        supabase.table("events")
        .select("id")
        .in_("status", EXPIRABLE)
        .or_(f'ends_at.lt."{now.isoformat()}",and(ends_at.is.null,starts_at.lt."{cutoff}")')
        .execute()
        .data
    ) or []
    event_ids = [e["id"] for e in finished]
    if not event_ids:
        return {"expired_events": 0, "expired_tickets": 0, "event_ids": []}

    tickets = 0
    for chunk in _chunks(event_ids):
        supabase.table("events").update(
            {"status": "expired", "expired_at": now.isoformat()}, returning="minimal"
        ).in_("id", chunk).in_("status", EXPIRABLE).execute()
        tickets += supabase.table("tickets").update(
            {"status": "expired"}, count="exact", returning="minimal"
        ).in_("event_id", chunk).eq("status", "issued").execute().count or 0

    cache.invalidate()
    _audit(supabase, actor_id, "events.expired", None, {
        "count": len(event_ids), "tickets": tickets, "event_ids": event_ids[:100],
    })
    logger.info("expired %d events, %d tickets", len(event_ids), tickets)
    return {"expired_events": len(event_ids), "expired_tickets": tickets, "event_ids": event_ids}


# ── purge ─────────────────────────────────────────────────────────

def purge_candidates(supabase, retention_days: int, now: datetime, limit: int) -> list[dict]:
    cutoff = (now - timedelta(days=retention_days)).isoformat()
    return (
        supabase.table("events")
        .select(EVENT_COLUMNS)
        .eq("status", "expired")
        .is_("purged_at", "null")
        .lt("expired_at", cutoff)
        .order("expired_at")
        .limit(limit)
        .execute()
        .data
    ) or []


def _scope(supabase, event_id: str) -> dict:
    """The ids each purge step deletes by."""
    tickets = supabase.table("tickets").select("id, ticket_tier_id, status").eq("event_id", event_id).execute().data or []
    groups = supabase.table("user_groups").select("id").eq("event_id", event_id).execute().data or []
    polls = supabase.table("event_polls").select("id").eq("event_id", event_id).execute().data or []
    orders = supabase.table("orders").select("id, status, total_amount").eq("event_id", event_id).execute().data or []
    return {
        "event": [event_id],
        "tickets": [t["id"] for t in tickets],
        "groups": [g["id"] for g in groups],
        "polls": [p["id"] for p in polls],
        "_tickets": tickets,
        "_orders": orders,
    }


def holds_for(supabase, event: dict, scope: dict) -> list[str]:
    reasons = []
    if event.get("retention_hold"):
        reasons.append(f"manual hold: {event.get('retention_hold_reason') or 'no reason given'}")
    if any(t["status"] == "theft_reported" for t in scope["_tickets"]):
        reasons.append("ticket under theft report")
    if scope["tickets"]:
        pending = _ids(supabase, "ticket_theft_reports", "ticket_id", scope["tickets"], "id, status")
        if any(r.get("status") == "pending" for r in pending):
            reasons.append("open theft report")
    related = scope["event"] + scope["tickets"] + [o["id"] for o in scope["_orders"]]
    support = _ids(supabase, "support_tickets", "related_id", related, "id, status")
    if any(s.get("status") == "open" for s in support):
        reasons.append("open support ticket")
    if any(o.get("status") in OPEN_REFUND_ORDER_STATUSES for o in scope["_orders"]):
        reasons.append("open refund or dispute")
    refunds = supabase.table("refunds").select("status").eq("event_id", event["id"]).execute().data or []
    # A failed refund holds through the support ticket it opened.
    if any(r.get("status") == "pending" for r in refunds):
        reasons.append("ticket refund not settled")
    return reasons


def archive_row(supabase, event: dict, scope: dict) -> dict:
    sold = [t for t in scope["_tickets"] if t["status"] not in NOT_SOLD]
    scanned = {s["ticket_id"] for s in _ids(supabase, "ticket_scans", "ticket_id", scope["tickets"], "ticket_id")}
    paid = [o for o in scope["_orders"] if o.get("status") == "paid"]
    refunded = (
        supabase.table("refunds").select("amount").eq("event_id", event["id"])
        .in_("status", ["pending", "processed"]).execute().data
    ) or []
    tiers = supabase.table("ticket_tiers").select("id, name, price").eq("event_id", event["id"]).execute().data or []
    reviews = supabase.table("event_reviews").select("rating").eq("event_id", event["id"]).execute().data or []
    ratings = [r["rating"] for r in reviews if r.get("rating") is not None]
    return {
        "event_id": event["id"],
        "org_group_id": event.get("org_group_id"),
        "college_id": event.get("college_id"),
        "title": event.get("title"),
        "category": event.get("category"),
        "starts_at": event.get("starts_at"),
        "ends_at": event.get("ends_at"),
        "tickets_sold": len(sold),
        "tickets_checked_in": len(scanned),
        "orders_paid": len(paid),
        "gross_revenue": float(
            sum(float(o.get("total_amount") or 0) for o in paid)
            - sum(float(r.get("amount") or 0) for r in refunded)
        ),
        "tiers": [
            {"name": t["name"], "price": float(t.get("price") or 0),
             "sold": sum(1 for s in sold if s.get("ticket_tier_id") == t["id"])}
            for t in tiers
        ],
        "hype_count": _count(supabase, "event_hypes", "event_id", scope["event"]),
        "wishlist_count": _count(supabase, "event_wishlist", "event_id", scope["event"]),
        "waitlist_count": _count(supabase, "event_waitlist", "event_id", scope["event"]),
        "review_count": len(reviews),
        "avg_rating": round(sum(ratings) / len(ratings), 2) if ratings else None,
    }


def _media_paths(supabase, event_id: str) -> list[str]:
    rows = supabase.table("event_media").select("storage_path").eq("event_id", event_id).execute().data or []
    return [r["storage_path"] for r in rows if r.get("storage_path")]


def _purge_one(supabase, event: dict, scope: dict, actor_id: str | None) -> dict:
    event_id = event["id"]
    # 1. Aggregate first. Never overwrite: on a re-run after a partial
    #    purge the counts would be computed from what is left.
    existing = supabase.table("event_archives").select("event_id").eq("event_id", event_id).execute().data
    if not existing:
        supabase.table("event_archives").insert(archive_row(supabase, event, scope)).execute()

    media_paths = _media_paths(supabase, event_id)

    # 2. Rows, children first.
    deleted: dict[str, int] = {}
    for table, column, source in PURGE_STEPS:
        for chunk in _chunks(scope[source]):
            n = supabase.table(table).delete(count="exact", returning="minimal").in_(column, chunk).execute().count or 0
            deleted[table] = deleted.get(table, 0) + n

    supabase.table("events").update(
        {"purged_at": datetime.now(timezone.utc).isoformat()}, returning="minimal"
    ).eq("id", event_id).execute()

    # 3. Outside the database: rows are gone, so a failure here leaves
    #    only unreferenced objects/keys, which a re-run cannot find again
    #    -- log them for manual cleanup instead of failing the event.
    storage_failed = []
    for chunk in _chunks(media_paths, 100):
        try:
            supabase.storage.from_(MEDIA_BUCKET).remove(chunk)
        except Exception:
            storage_failed += chunk
            logger.warning("storage removal failed for %d objects of event %s", len(chunk), event_id)
    try:
        redis_keys = redis_client.scan_delete(f"ev:{event_id}:*")
    except Exception:
        redis_keys = None
        logger.warning("redis cleanup failed for event %s", event_id)

    result = {
        "deleted_rows": deleted,
        "storage_objects": len(media_paths) - len(storage_failed),
        "storage_failed": storage_failed,
        "redis_keys": redis_keys,
    }
    _audit(supabase, actor_id, "retention.purged", event_id, result)
    return result


def purge_expired(
    supabase,
    retention_days: int,
    execute: bool = False,
    actor_id: str | None = None,
    now: datetime | None = None,
    limit: int = 50,
) -> dict:
    now = now or datetime.now(timezone.utc)
    report = {"dry_run": not execute, "retention_days": retention_days, "purged": [], "held": [], "failed": [], "would_purge": []}

    for event in purge_candidates(supabase, retention_days, now, limit):
        summary = {"event_id": event["id"], "title": event.get("title")}
        try:
            scope = _scope(supabase, event["id"])
            holds = holds_for(supabase, event, scope)
            if holds:
                report["held"].append({**summary, "reasons": holds})
                continue
            if not execute:
                report["would_purge"].append({
                    **summary,
                    "rows": {
                        f"{table}.{column}": _count(supabase, table, column, scope[source])
                        for table, column, source in PURGE_STEPS if scope[source]
                    },
                    "storage_objects": len(_media_paths(supabase, event["id"])),
                })
                continue
            report["purged"].append({**summary, **_purge_one(supabase, event, scope, actor_id)})
        except Exception as e:
            logger.exception("purge failed for event %s", event["id"])
            error = f"{type(e).__name__}: {str(e)[:200]}"
            report["failed"].append({**summary, "error": error})
            if execute:
                _audit(supabase, actor_id, "retention.purge_failed", event["id"], {"error": error})

    if report["purged"]:
        cache.invalidate()
    return report
