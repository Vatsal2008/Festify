import logging
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from app import pagination

from app.authz import is_college_admin, is_super_admin, org_roles, require_capability
from app.core import cache
from app.core.supabase_client import get_supabase
from app.deps import get_current_user, get_current_user_optional
from app.routers.media import BUCKET as MEDIA_BUCKET
from app.schemas import EventCreate, TicketTierCreate
from app.services import refund_policy
from app.serializers import serialize_event, serialize_tier

router = APIRouter(prefix="/events", tags=["events"])
logger = logging.getLogger(__name__)

BUCKET = "event-banners"


LIST_COLUMNS = (
    "id, title, category, visibility, status, venue, starts_at, ends_at, capacity, "
    "waitlist_enabled, org_group_id, college_id, sales_close_at, edit_lock_at"
)
ORG_COLUMNS = "id, name, trust_tier, successful_event_count, score"
TIER_COLUMNS = (
    "id, event_id, name, price, pool_capacity, is_college_only, valid_days, "
    "min_team_size, max_team_size_override"
)


def _rpc_rows(supabase, name: str, params: dict) -> list[dict] | None:
    """Call an aggregate function from migration 0011; None if unavailable."""
    try:
        return supabase.rpc(name, params).execute().data or []
    except Exception:
        logger.info("rpc %s unavailable; using the row-count fallback", name)
        return None


def _sold_by_tier(supabase, tier_ids: list[str]) -> dict[str, int]:
    if not tier_ids:
        return {}
    rows = _rpc_rows(supabase, "festify_tier_sold", {"tier_ids": tier_ids})
    if rows is not None:
        return {r["tier_id"]: int(r["sold"]) for r in rows}
    sold: dict[str, int] = {}
    for row in (
        supabase.table("tickets").select("ticket_tier_id")
        .in_("ticket_tier_id", tier_ids).in_("status", ["issued", "scanned"]).execute().data or []
    ):
        sold[row["ticket_tier_id"]] = sold.get(row["ticket_tier_id"], 0) + 1
    return sold


def _event_stats(supabase, event_ids: list[str]) -> dict[str, dict]:
    """hype_count, review_count and rating_sum per event."""
    rows = _rpc_rows(supabase, "festify_event_stats", {"event_ids": event_ids})
    if rows is not None:
        return {
            r["event_id"]: {
                "hype_count": int(r["hype_count"]),
                "review_count": int(r["review_count"]),
                "rating_sum": int(r["rating_sum"]),
            }
            for r in rows
        }
    stats = {eid: {"hype_count": 0, "review_count": 0, "rating_sum": 0} for eid in event_ids}
    for h in supabase.table("event_hypes").select("event_id").in_("event_id", event_ids).execute().data or []:
        stats[h["event_id"]]["hype_count"] += 1
    for r in supabase.table("event_reviews").select("event_id, rating").in_("event_id", event_ids).execute().data or []:
        stats[r["event_id"]]["review_count"] += 1
        stats[r["event_id"]]["rating_sum"] += r.get("rating") or 0
    return stats


def viewer_flags(supabase, event_ids: list[str], viewer: dict | None) -> tuple[set, set]:
    """Which of these events the viewer has hyped and wishlisted."""
    if not viewer or not event_ids:
        return set(), set()
    hyped = {
        h["event_id"]
        for h in supabase.table("event_hypes").select("event_id")
        .eq("user_id", viewer["id"]).in_("event_id", event_ids).execute().data or []
    }
    wishlisted = {
        w["event_id"]
        for w in supabase.table("event_wishlist").select("event_id")
        .eq("user_id", viewer["id"]).in_("event_id", event_ids).execute().data or []
    }
    return hyped, wishlisted


def _enrich_events(supabase, events: list[dict], viewer: dict | None) -> list[dict]:
    """Attach organizer, tiers, hype, reviews, cover and viewer state.

    Batched: one query per related table for the whole page, and counts
    come from Postgres aggregates rather than from fetching every hype,
    review and ticket row and counting them here -- which made a list's
    cost grow with every ticket ever sold.
    """
    if not events:
        return []

    event_ids = [e["id"] for e in events]
    org_ids = list({e["org_group_id"] for e in events if e.get("org_group_id")})

    orgs_by_id = {}
    if org_ids:
        orgs = supabase.table("org_groups").select(ORG_COLUMNS).in_("id", org_ids).execute()
        orgs_by_id = {o["id"]: o for o in orgs.data}

    tiers = supabase.table("ticket_tiers").select(TIER_COLUMNS).in_("event_id", event_ids).execute()
    tiers_by_event: dict[str, list[dict]] = {}
    for t in tiers.data:
        tiers_by_event.setdefault(t["event_id"], []).append(t)

    sold_by_tier = _sold_by_tier(supabase, [t["id"] for t in tiers.data])
    stats = _event_stats(supabase, event_ids)
    hyped_by_viewer, wishlisted = viewer_flags(supabase, event_ids, viewer)

    # Cover comes from uploaded media. An explicit 'cover' wins; failing
    # that the first gallery image stands in.
    media = (
        supabase.table("event_media")
        .select("event_id, storage_path, placement, sort_order, kind")
        .in_("event_id", event_ids)
        .eq("status", "active")
        .in_("placement", ["cover", "gallery"])
        .order("sort_order")
        .execute()
    )
    cover_by_event: dict[str, str] = {}
    fallback_by_event: dict[str, str] = {}
    for m in media.data:
        if m["kind"] != "image":
            continue
        url = supabase.storage.from_(MEDIA_BUCKET).get_public_url(m["storage_path"])
        if m["placement"] == "cover":
            cover_by_event[m["event_id"]] = url
        elif m["event_id"] not in fallback_by_event:
            fallback_by_event[m["event_id"]] = url
    for eid, url in fallback_by_event.items():
        cover_by_event.setdefault(eid, url)

    out = []
    for e in events:
        st = stats.get(e["id"]) or {"hype_count": 0, "review_count": 0, "rating_sum": 0}
        out.append(
            serialize_event(
                e,
                org=orgs_by_id.get(e.get("org_group_id")),
                tiers=tiers_by_event.get(e["id"], []),
                sold_by_tier=sold_by_tier,
                hype_count=st["hype_count"],
                is_hyped=e["id"] in hyped_by_viewer,
                is_wishlisted=e["id"] in wishlisted,
                cover_image=cover_by_event.get(e["id"]),
                review_stats={
                    "avg_rating": round(st["rating_sum"] / st["review_count"], 1) if st["review_count"] else None,
                    "review_count": st["review_count"],
                },
            )
        )
    return out


@router.post("")
def create_event(body: EventCreate, current_user: dict = Depends(get_current_user)):
    require_capability(current_user, body.org_group_id, "events.edit")

    supabase = get_supabase()

    # events.college_id is derived from the organizing org's own college
    # affiliation at creation time -- it's what §9.5's routing rule
    # ("college_id present on the event -> routes to college admin;
    # otherwise -> super admin") actually reads, so it must be set here
    # rather than left to the caller.
    org_result = supabase.table("org_groups").select("college_id").eq("id", body.org_group_id).execute()
    college_id = org_result.data[0]["college_id"] if org_result.data else None

    # Only states an organizer may set directly. The rest of the state
    # machine (sold_out, ongoing, completed) is reached by what happens
    # to the event, not by asking for it.
    allowed_status = {"draft", "live", "early_access", "on_sale"}
    if body.status not in allowed_status:
        raise HTTPException(
            status_code=422,
            detail=f"status must be one of: {', '.join(sorted(allowed_status))}",
        )
    policy = refund_policy.resolve(supabase, body.refund_policy)

    inserted = (
        supabase.table("events")
        .insert(
            {
                "org_group_id": body.org_group_id,
                "college_id": college_id,
                "title": body.title,
                "description": body.description,
                "category": body.category,
                "venue": body.venue,
                "starts_at": body.starts_at,
                "ends_at": body.ends_at,
                "capacity": body.capacity,
                "visibility": body.visibility,
                "status": body.status,
                "refund_policy": policy,
            }
        )
        .execute()
    )
    cache.invalidate()
    return _enrich_events(supabase, inserted.data, current_user)[0]


@router.get("/refund-limits")
def refund_limits():
    """Caps on custom refund policies, for the event builder. Declared
    before /{event_id} so the path is not read as an event id."""
    return refund_policy.limits(get_supabase())


PUBLIC_STATUSES = ["live", "early_access", "on_sale", "sold_out", "ongoing", "completed"]
# An event with no end time is treated as over this long after it starts.
NO_END_GRACE = timedelta(hours=24)
LIST_TTL = 60


def not_finished(query, now: datetime):
    """Exclude finished events at the query level.

    Applied on every public read, so an event drops out of discovery the
    moment it ends -- not when the hourly expiry job next runs.
    """
    cutoff = (now - NO_END_GRACE).isoformat()
    return query.or_(f'ends_at.gte."{now.isoformat()}",and(ends_at.is.null,starts_at.gte."{cutoff}")')


def _public_page(q, category, sort, limit, cursor, college_id, date_from, date_to, price_max):
    supabase = get_supabase()
    now = datetime.now(timezone.utc)
    # Drafts and cancelled events must never appear in public discovery,
    # nor finished ones.
    query = (
        supabase.table("events")
        .select(LIST_COLUMNS)
        .eq("visibility", "public")
        .in_("status", PUBLIC_STATUSES)
    )
    query = not_finished(query, now)

    if category and category != "All":
        query = query.eq("category", category)
    if college_id:
        query = query.eq("college_id", college_id)
    if date_from:
        query = query.gte("starts_at", date_from)
    if date_to:
        query = query.lte("starts_at", date_to)
    if q:
        term = q.replace(",", " ").replace("(", " ").replace(")", " ").strip()
        if term:
            query = query.or_(f"title.ilike.%{term}%,venue.ilike.%{term}%")

    query = pagination.after(query, "starts_at", cursor)
    rows = query.order("starts_at").order("id").limit(limit + 1).execute().data or []
    page = pagination.page(rows, limit, "starts_at")
    events = _enrich_events(supabase, page["items"], None)

    if price_max is not None:
        events = [e for e in events if not e["tiers"] or min(t["price"] for t in e["tiers"]) <= price_max]

    # Within the page only: trending and price are re-orderings of the
    # soonest upcoming events, which is the set discovery shows.
    if sort == "trending":
        events.sort(key=lambda e: e["hype_count"], reverse=True)
    elif sort == "price-asc":
        events.sort(key=lambda e: min([t["price"] for t in e["tiers"]], default=0))
    elif sort == "price-desc":
        events.sort(key=lambda e: max([t["price"] for t in e["tiers"]], default=0), reverse=True)
    return {"items": events, "next_cursor": page["next_cursor"]}


@router.get("")
def list_events(
    response: Response,
    q: str | None = None,
    category: str | None = None,
    sort: str = "trending",
    limit: int = Query(60, ge=1, le=200),
    cursor: str | None = None,
    college_id: str | None = None,
    date_from: str | None = None,
    date_to: str | None = None,
    price_max: float | None = None,
    paged: bool = False,
    viewer: dict | None = Depends(get_current_user_optional),
):
    """Public, upcoming events.

    Cached in Redis for a minute per parameter set (viewer-independent);
    the viewer's own hype/wishlist flags are laid over the cached page.
    `paged=true` returns {items, next_cursor}; without it the response is
    the bare list the existing client expects.
    """
    params = {
        "q": (q or "").strip().lower(), "category": category, "sort": sort, "limit": limit,
        "cursor": cursor, "college_id": college_id, "date_from": date_from, "date_to": date_to,
        "price_max": price_max,
    }
    page, hit = cache.get_or_compute(
        cache.EVENTS, params, LIST_TTL,
        lambda: _public_page(q, category, sort, limit, cursor, college_id, date_from, date_to, price_max),
    )
    response.headers["X-Cache"] = "HIT" if hit else "MISS"

    items = page["items"]
    if viewer and items:
        hyped, wishlisted = viewer_flags(get_supabase(), [e["id"] for e in items], viewer)
        items = [{**e, "is_hyped": e["id"] in hyped, "is_wishlisted": e["id"] in wishlisted} for e in items]

    if paged:
        return {"items": items, "next_cursor": page["next_cursor"]}
    return items


UNPUBLISHED_STATUSES = {"draft", "pending"}


def _may_preview(viewer: dict | None, event: dict) -> bool:
    """Who may see an event before it is published."""
    if not viewer:
        return False
    if org_roles(viewer["id"], event.get("org_group_id")):
        return True
    if event.get("college_id") and is_college_admin(viewer["id"], event["college_id"]):
        return True
    return is_super_admin(viewer)


@router.get("/{event_id}")
def get_event(event_id: str, viewer: dict | None = Depends(get_current_user_optional)):
    supabase = get_supabase()
    result = supabase.table("events").select("*").eq("id", event_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail="Event not found")
    # Drafts were readable by anyone holding the id. 404 rather than 403,
    # so an unpublished event's existence is not confirmed either.
    if result.data[0].get("status") in UNPUBLISHED_STATUSES and not _may_preview(viewer, result.data[0]):
        raise HTTPException(status_code=404, detail="Event not found")
    return _enrich_events(supabase, result.data, viewer)[0]


@router.post("/{event_id}/tiers")
def create_ticket_tier(
    event_id: str, body: TicketTierCreate, current_user: dict = Depends(get_current_user)
):
    supabase = get_supabase()
    event_result = supabase.table("events").select("org_group_id").eq("id", event_id).execute()
    if not event_result.data:
        raise HTTPException(status_code=404, detail="Event not found")

    require_capability(current_user, event_result.data[0]["org_group_id"], "events.edit")

    inserted = (
        supabase.table("ticket_tiers")
        .insert(
            {
                "event_id": event_id,
                "name": body.name,
                "price": body.price,
                "pool_capacity": body.pool_capacity,
                "is_college_only": body.is_college_only,
            }
        )
        .execute()
    )
    cache.invalidate()
    return serialize_tier(inserted.data[0], 0)


@router.get("/{event_id}/tiers")
def list_ticket_tiers(event_id: str):
    supabase = get_supabase()
    result = supabase.table("ticket_tiers").select("*").eq("event_id", event_id).execute()
    tier_ids = [t["id"] for t in result.data]

    sold_by_tier: dict[str, int] = {}
    if tier_ids:
        sold = (
            supabase.table("tickets")
            .select("ticket_tier_id")
            .in_("ticket_tier_id", tier_ids)
            .in_("status", ["issued", "scanned"])
            .execute()
        )
        for row in sold.data:
            sold_by_tier[row["ticket_tier_id"]] = sold_by_tier.get(row["ticket_tier_id"], 0) + 1

    return [serialize_tier(t, sold_by_tier.get(t["id"], 0)) for t in result.data]
