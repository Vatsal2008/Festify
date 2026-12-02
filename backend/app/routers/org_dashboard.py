"""The organizer dashboard's data, shaped by role.

Every endpoint here asks for a specific permission (app/rbac.py), and the
response contains only what that role may see: a security guard's dashboard
response has no money in it at all, not money that the UI hides.

Live counters are pushed, not polled. Anything that changes a count (a scan
syncing, a ticket selling, a gate link being revoked) bumps a per-event
version key in Redis; the stream below watches that one cheap key and only
queries the database when it moves.
"""
import asyncio
import json
import logging
import re
import time
from collections import Counter
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse

from app import rbac
from app.core import redis_client
from app.core.dbutil import fetch_all, fetch_in
from app.core.supabase_client import get_supabase
from app.deps import get_current_user
from app.services import gate as gate_service

router = APIRouter(tags=["org-dashboard"])
logger = logging.getLogger(__name__)

DASHBOARD_EVENT_COLUMNS = (
    "id,title,status,visibility,category,venue,starts_at,ends_at,effective_end,"
    "capacity,hype_count,min_price,max_price,qr_revealed_at,gate_opened_at"
)
UPCOMING_STATUSES = ["live", "early_access", "on_sale", "sold_out", "ongoing"]

STREAM_POLL_SECONDS = 2  # how often the in-process change counter is read (free)
STREAM_REDIS_POLL_SECONDS = 15  # how often Redis is read, to hear about OTHER instances
STREAM_REAUTH_SECONDS = 60  # how often a long-lived stream re-checks the viewer's access
STREAM_KEEPALIVE_SECONDS = 15
STREAM_MAX_SECONDS = 30 * 60  # the client reconnects; bounds a leaked connection
MIN_SEARCH_CHARS = 3


def _iso_now() -> str:
    return datetime.now(timezone.utc).isoformat()


# ---------------------------------------------------------------------------
# Dashboard summary
# ---------------------------------------------------------------------------
def _sales_by_event(supabase, event_ids: list[str]) -> dict[str, dict] | None:
    try:
        rows = fetch_in(
            lambda c: supabase.rpc("event_sales_totals", {"p_event_ids": c}).execute().data,
            event_ids,
        )
    except Exception as exc:  # noqa: BLE001
        logger.warning("event_sales_totals unavailable (apply migration 0009): %s", exc)
        return None
    return {r["event_id"]: {"tickets_sold": int(r["tickets_sold"]), "revenue": float(r["revenue"])} for r in rows}


@router.get("/org-groups/{org_group_id}/dashboard")
def dashboard(org_group_id: str, current_user: dict = Depends(get_current_user)):
    roles = rbac.require_org_permission(current_user["id"], org_group_id, rbac.MEMBER)
    perms = rbac.permissions_for(roles)
    supabase = get_supabase()

    org = supabase.table("org_groups").select(
        "id,name,trust_tier,score,successful_event_count"
    ).eq("id", org_group_id).execute().data
    if not org:
        raise HTTPException(status_code=404, detail="Organizer not found")

    # Expired events are included: the public no longer sees them, but the
    # organizer still needs last week's attendee list and sales until the
    # retention window closes and they are purged.
    events = (
        supabase.table("events").select(DASHBOARD_EVENT_COLUMNS)
        .eq("org_group_id", org_group_id)
        .order("starts_at", desc=True).limit(200).execute().data
    )
    now = _iso_now()
    by_status = Counter(e["status"] for e in events)
    upcoming = sorted(
        (e for e in events if e["status"] in UPCOMING_STATUSES and (e.get("effective_end") or e["starts_at"]) > now),
        key=lambda e: e["starts_at"],
    )
    recent = [e for e in events if e not in upcoming][:6]
    shown = (upcoming[:12] + recent)[:18]

    body = {
        "org": org[0],
        "role": rbac.highest_role(roles),
        "permissions": sorted(perms),
        "counts": {
            "total": len(events),
            "upcoming": len(upcoming),
            "draft": by_status.get("draft", 0) + by_status.get("pending", 0),
            "completed": by_status.get("completed", 0) + by_status.get("expired", 0),
        },
        "events": [
            {k: e.get(k) for k in (
                "id", "title", "status", "category", "venue", "starts_at", "ends_at", "capacity",
                "hype_count", "qr_revealed_at", "gate_opened_at",
            )}
            for e in shown
        ],
    }

    # Totals cover every event the organizer has (up to the 200 read above),
    # not only the 18 shown; per-event figures are attached to the shown ones.
    all_ids = [e["id"] for e in events]

    if rbac.VIEW_SALES in perms:
        sales = _sales_by_event(supabase, all_ids)
        if sales is None:
            body["sales"] = {"available": False}
        else:
            for item in body["events"]:
                s = sales.get(item["id"], {"tickets_sold": 0, "revenue": 0.0})
                item["tickets_sold"], item["revenue"] = s["tickets_sold"], s["revenue"]
            body["sales"] = {
                "available": True,
                "tickets_sold": sum(s["tickets_sold"] for s in sales.values()),
                "gross_revenue": sum(s["revenue"] for s in sales.values()),
            }
    elif rbac.VIEW_ATTENDEES in perms:
        # Staff see how full an event is, not what it earned.
        sales = _sales_by_event(supabase, [item["id"] for item in body["events"]]) or {}
        for item in body["events"]:
            item["tickets_sold"] = sales.get(item["id"], {}).get("tickets_sold", 0)

    if rbac.MANAGE_EVENTS in perms:
        pending = fetch_in(
            lambda c: supabase.table("bulk_purchase_requests").select("id")
            .in_("event_id", c).eq("status", "pending").execute().data,
            [e["id"] for e in events],
        )
        team = supabase.table("org_member_roles").select("id", count="exact").eq("org_group_id", org_group_id).execute()
        body["pending"] = {"bulk_requests": len(pending), "events_awaiting_approval": by_status.get("pending", 0)}
        body["team_size"] = team.count or 0

    if rbac.VIEW_PAYOUTS in perms:
        # Paged: summing a truncated ledger would understate what is owed.
        ledger = fetch_all(
            lambda: supabase.table("org_payouts").select("net_amount,status").eq("org_group_id", org_group_id).order("id")
        )
        body["payouts"] = {
            "simulated_pending": sum(r["net_amount"] for r in ledger if r["status"] == "simulated"),
            "transferred": sum(r["net_amount"] for r in ledger if r["status"] == "transferred"),
        }

    return body


# ---------------------------------------------------------------------------
# Attendees
# ---------------------------------------------------------------------------
def _mask_email(email: str | None) -> str | None:
    if not email or "@" not in email:
        return None
    local, _, domain = email.partition("@")
    return f"{local[:1]}{'*' * max(len(local) - 1, 2)}@{domain}"


@router.get("/events/{event_id}/attendees")
def attendees(
    event_id: str,
    q: str | None = Query(None, max_length=60),
    status: str | None = None,
    cursor: str | None = None,
    limit: int = Query(50, ge=1, le=100),
    current_user: dict = Depends(get_current_user),
):
    event = rbac.event_for_permission(current_user, event_id, rbac.VIEW_ATTENDEES)
    perms = rbac.permissions_for(rbac.get_org_roles(current_user["id"], event["org_group_id"]))
    supabase = get_supabase()

    query = (
        supabase.table("tickets")
        .select("id,owner_id,ticket_tier_id,status,verify_code,created_at")
        .eq("event_id", event_id)
        .in_("status", gate_service.EXPECTED_STATUSES + ["revoked", "cancelled"])
    )
    if status:
        query = query.eq("status", status)
    if q:
        term = re.sub(r"[,()*\\\"%_]", " ", q).strip()
        if re.fullmatch(r"[0-9a-fA-F]{4,}", term):
            query = query.like("verify_code", f"{term.lower()}%")
        elif term:
            # Staff see masked emails, and a search that matched on the email
            # would let them recover one a character at a time ("a" ... "ab"
            # ... "abc"). Only roles that may see the address may search it.
            if len(term) < MIN_SEARCH_CHARS:
                return {"items": [], "next_cursor": None}
            match = f"full_name.ilike.%{term}%"
            if rbac.VIEW_SALES in perms:
                match += f",email.ilike.%{term}%"
            owners = supabase.table("users").select("id").or_(match).limit(50).execute().data
            if not owners:
                return {"items": [], "next_cursor": None}
            query = query.in_("owner_id", [o["id"] for o in owners])
    if cursor:
        query = query.gt("id", cursor)

    rows = query.order("id").limit(limit + 1).execute().data
    has_more = len(rows) > limit
    rows = rows[:limit]

    users = {
        u["id"]: u for u in fetch_in(
            lambda c: supabase.table("users").select("id,full_name,email").in_("id", c).execute().data,
            [r["owner_id"] for r in rows if r.get("owner_id")],
        )
    }
    tiers = {
        t["id"]: t["name"]
        for t in supabase.table("ticket_tiers").select("id,name").eq("event_id", event_id).execute().data
    }
    scans = fetch_in(
        lambda c: supabase.table("ticket_scans").select("ticket_id,day_number,scanned_at,gate_label")
        .in_("ticket_id", c).execute().data,
        [r["id"] for r in rows],
    )
    scans_by_ticket: dict[str, list[dict]] = {}
    for s in scans:
        scans_by_ticket.setdefault(s["ticket_id"], []).append(s)

    # Managers and owners may contact attendees; staff need to identify
    # them at the door, which a name and booking code does.
    show_email = rbac.VIEW_SALES in perms
    items = []
    for r in rows:
        user = users.get(r.get("owner_id"), {})
        mine = sorted(scans_by_ticket.get(r["id"], []), key=lambda s: s["scanned_at"])
        items.append({
            "ticket_id": r["id"],
            "booking_code": (r.get("verify_code") or "")[:8].upper(),
            "name": user.get("full_name"),
            "email": user.get("email") if show_email else _mask_email(user.get("email")),
            "tier": tiers.get(r.get("ticket_tier_id")),
            "status": r["status"],
            "checked_in": bool(mine),
            "checked_in_at": mine[0]["scanned_at"] if mine else None,
            "gate": mine[0].get("gate_label") if mine else None,
        })
    return {"items": items, "next_cursor": rows[-1]["id"] if has_more and rows else None}


# ---------------------------------------------------------------------------
# Sales
# ---------------------------------------------------------------------------
@router.get("/events/{event_id}/sales")
def sales(event_id: str, current_user: dict = Depends(get_current_user)):
    event = rbac.event_for_permission(current_user, event_id, rbac.VIEW_SALES)
    supabase = get_supabase()

    tiers = supabase.table("ticket_tiers").select("id,name,price,pool_capacity").eq("event_id", event_id).execute().data
    sold = {}
    try:
        for r in supabase.rpc("tier_sold_counts", {"p_event_ids": [event_id]}).execute().data:
            sold[r["ticket_tier_id"]] = int(r["sold"])
    except Exception:  # noqa: BLE001
        logger.warning("tier_sold_counts unavailable", exc_info=True)
    totals = (_sales_by_event(supabase, [event_id]) or {}).get(event_id, {"tickets_sold": 0, "revenue": 0.0})

    orders = fetch_all(
        lambda: supabase.table("orders").select("status,total_amount").eq("event_id", event_id).order("id")
    )
    return {
        "event_id": event_id,
        "capacity": event.get("capacity"),
        "tickets_sold": totals["tickets_sold"],
        "gross_revenue": totals["revenue"],
        "orders_paid": sum(1 for o in orders if o["status"] == "paid"),
        "refunded_amount": sum(o["total_amount"] or 0 for o in orders if o["status"] == "refunded"),
        "tiers": [
            {
                "id": t["id"], "name": t["name"], "price": float(t["price"] or 0),
                "capacity": t["pool_capacity"], "sold": sold.get(t["id"], 0),
                "revenue": float(t["price"] or 0) * sold.get(t["id"], 0),
            }
            for t in tiers
        ],
    }


# ---------------------------------------------------------------------------
# Live check-ins
# ---------------------------------------------------------------------------
def _scan_totals(supabase, event_id: str) -> tuple[Counter, int, str | None]:
    """(scans per gate, total scans, latest scan time) for one event.

    The aggregate runs in the database. The fallback pages through every
    scan row instead of trusting one request: PostgREST caps a response at
    1,000 rows, so a plain select under-counts a large event silently (and
    the dashboard would show "1000 of 4000 checked in" and never move).
    """
    try:
        rows = supabase.rpc("event_checkin_by_gate", {"p_event_id": event_id}).execute().data
        by_gate: Counter = Counter()
        latest = None
        for r in rows:
            by_gate[r.get("gate_label") or "Unlabelled"] += int(r["scans"])
            if r.get("last_scan_at") and (latest is None or r["last_scan_at"] > latest):
                latest = r["last_scan_at"]
        return by_gate, sum(by_gate.values()), latest
    except Exception:  # noqa: BLE001
        logger.warning("event_checkin_by_gate unavailable (apply migration 0011); paging scans", exc_info=True)

    scan_rows = fetch_all(
        lambda: supabase.table("ticket_scans").select("gate_label,scanned_at").eq("event_id", event_id).order("id")
    )
    by_gate = Counter((r.get("gate_label") or "Unlabelled") for r in scan_rows)
    return by_gate, len(scan_rows), max((r["scanned_at"] for r in scan_rows), default=None)


def checkin_snapshot(supabase, event: dict) -> dict:
    event_id = event["id"]
    issued = (
        supabase.table("tickets").select("id", count="exact").eq("event_id", event_id)
        .in_("status", gate_service.EXPECTED_STATUSES).execute().count
    ) or 0
    by_gate, checked_in, latest = _scan_totals(supabase, event_id)

    alerts = (
        supabase.table("scan_conflicts").select("*").eq("event_id", event_id)
        .is_("acknowledged_at", "null").order("created_at", desc=True).limit(50).execute().data
    )
    gates = (
        supabase.table("gate_tokens").select("id,label,last_used_at,revoked_at,expires_at")
        .eq("event_id", event_id).is_("parent_id", "null").execute().data
    )
    now = gate_service.utcnow()
    live_gates = [
        g for g in gates
        if not g.get("revoked_at") and (ts := gate_service.parse_ts(g.get("last_used_at")))
        and (now - ts).total_seconds() < 120
    ]

    return {
        "event_id": event_id,
        "tickets_issued": issued,
        "checked_in": checked_in,
        "remaining": max(0, issued - checked_in),
        "by_gate": [{"gate": g, "count": n} for g, n in by_gate.most_common()],
        "gates_online": len(live_gates),
        "gates_total": sum(1 for g in gates if not g.get("revoked_at")),
        "last_scan_at": latest,
        "alerts": [
            {
                "id": a["id"], "kind": a["kind"], "detail": a.get("detail"), "gate": a.get("gate_label"),
                "ticket_id": a.get("ticket_id"), "scanned_at": a.get("scanned_at"), "created_at": a.get("created_at"),
            }
            for a in alerts
        ],
        "alert_count": len(alerts),
        "gate_open": bool(event.get("gate_opened_at")),
        "server_time": _iso_now(),
    }


@router.get("/events/{event_id}/checkins")
def checkins(event_id: str, current_user: dict = Depends(get_current_user)):
    event = rbac.event_for_permission(current_user, event_id, rbac.VIEW_ATTENDEES)
    return checkin_snapshot(get_supabase(), event)


def _live_version(event_id: str) -> str | None:
    try:
        return redis_client.get(f"live:{event_id}:ver")
    except Exception:  # noqa: BLE001
        return None


@router.get("/events/{event_id}/checkins/stream")
async def checkins_stream(event_id: str, request: Request, current_user: dict = Depends(get_current_user)):
    """Server-sent events: a fresh snapshot whenever something changes.

    Uses fetch + Authorization header on the client (EventSource cannot set
    headers, and putting a JWT in a URL leaks it into logs).
    """
    event = await run_in_threadpool(rbac.event_for_permission, current_user, event_id, rbac.VIEW_ATTENDEES)

    def still_allowed() -> bool:
        try:
            rbac.event_for_permission(current_user, event_id, rbac.VIEW_ATTENDEES)
            return True
        except HTTPException as exc:
            if exc.status_code in (401, 403, 404):
                return False
            raise

    async def events():
        sentinel = object()
        last = sentinel
        redis_version = None
        started = last_sent = last_auth = time.monotonic()
        last_redis = None  # None = not read yet; a missing key is also None, so don't key off the value
        while time.monotonic() - started < STREAM_MAX_SECONDS:
            if await request.is_disconnected():
                return
            now = time.monotonic()

            # Access was checked once, on connect. A stream can outlive that by
            # half an hour, so a manager removed from the team (or a revoked
            # role) must be cut off here, not at the next page load.
            if now - last_auth >= STREAM_REAUTH_SECONDS:
                last_auth = now
                try:
                    allowed = await run_in_threadpool(still_allowed)
                except Exception:  # noqa: BLE001 - a database blip must not end the stream
                    logger.warning("stream re-authorization failed; keeping the stream", exc_info=True)
                    allowed = True
                if not allowed:
                    yield "event: forbidden\ndata: {}\n\n"
                    return

            # The local counter is free and catches everything done on this
            # instance at once. Redis is only needed for changes made on other
            # instances, so it is read slowly -- see STREAM_REDIS_POLL_SECONDS.
            if last_redis is None or now - last_redis >= STREAM_REDIS_POLL_SECONDS:
                last_redis = now
                redis_version = await run_in_threadpool(_live_version, event_id)
            version = (gate_service.local_live_version(event_id), redis_version)
            if version != last:
                fresh = await run_in_threadpool(
                    lambda: checkin_snapshot(get_supabase(), _reload(event_id) or event)
                )
                yield f"event: snapshot\ndata: {json.dumps(fresh, default=str)}\n\n"
                last, last_sent = version, time.monotonic()
            elif time.monotonic() - last_sent >= STREAM_KEEPALIVE_SECONDS:
                # Real elapsed time, not a count of polls: a loop that takes
                # longer than STREAM_POLL_SECONDS must not stretch the interval
                # past what a proxy's idle timeout allows.
                yield ": keepalive\n\n"
                last_sent = time.monotonic()
            await asyncio.sleep(STREAM_POLL_SECONDS)

    return StreamingResponse(
        events(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no", "Connection": "keep-alive"},
    )


def _reload(event_id: str) -> dict | None:
    rows = get_supabase().table("events").select("*").eq("id", event_id).execute().data
    return rows[0] if rows else None


@router.post("/events/{event_id}/scan-conflicts/{conflict_id}/ack")
def acknowledge_conflict(event_id: str, conflict_id: str, current_user: dict = Depends(get_current_user)):
    rbac.event_for_permission(current_user, event_id, rbac.CHECKIN_SUPPORT)
    supabase = get_supabase()
    rows = (
        supabase.table("scan_conflicts")
        .update({"acknowledged_at": _iso_now()})
        .eq("id", conflict_id).eq("event_id", event_id).execute().data
    )
    if not rows:
        raise HTTPException(status_code=404, detail="Alert not found")
    gate_service.bump_live(event_id)
    return {"acknowledged": conflict_id}
