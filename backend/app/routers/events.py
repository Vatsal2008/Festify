import base64
import json
import logging
import re
import uuid
from datetime import datetime, timezone

from fastapi import APIRouter, Depends, HTTPException, Query, Response

from app import rbac
from app.authz import is_college_admin, is_super_admin, require_org_manager
from app.core import cache
from app.core.supabase_client import get_supabase
from app.deps import get_current_user, get_current_user_optional
from app.routers.media import BUCKET as MEDIA_BUCKET
from app.schemas import EventCreate, TicketTierCreate
from app.serializers import serialize_event, serialize_tier

router = APIRouter(prefix="/events", tags=["events"])
logger = logging.getLogger(__name__)

BUCKET = "event-banners"

# What discovery shows. `completed` is deliberately absent: an event that
# has finished is over, so it no longer belongs on any "upcoming" surface.
LIVE_STATUSES = ["live", "early_access", "on_sale", "sold_out", "ongoing"]
# States a person may still open by direct link (when visibility allows).
LINKABLE_STATUSES = LIVE_STATUSES + ["completed", "postponed", "cancelled"]

# Public list cache lifetime. Writes invalidate immediately (cache.bump);
# this only bounds how stale a hype count or "N left" figure can get.
LIST_TTL_SECONDS = 60
DETAIL_TTL_SECONDS = 30

# Columns a card needs. `description` is the heavy one and only the detail
# page shows it, so lists never fetch it.
LIST_COLUMNS = (
    "id,org_group_id,college_id,title,category,visibility,status,venue,"
    "starts_at,ends_at,capacity,waitlist_enabled,sales_close_at,edit_lock_at,"
    "youtube_video_id,hype_count,min_price,max_price,effective_end"
)
TIER_COLUMNS = (
    "id,event_id,name,price,pool_capacity,is_college_only,valid_days,"
    "min_team_size,max_team_size_override"
)
ORG_COLUMNS = "id,name,trust_tier,successful_event_count,score"

# sort name -> (column, descending). Every sort is (column, id), so the
# keyset below is always a two-column comparison an index can serve.
SORTS = {
    "trending": ("hype_count", True),
    "date": ("starts_at", False),
    "price-asc": ("min_price", False),
    "price-desc": ("max_price", True),
}
SORT_ALIASES = {"soonest": "date", "upcoming": "date", "popular": "trending"}


# ---------------------------------------------------------------------------
# Pagination cursors
# ---------------------------------------------------------------------------
def _encode_cursor(sort: str, key, row_id: str) -> str:
    raw = json.dumps([sort, key, row_id], default=str).encode("utf-8")
    return base64.urlsafe_b64encode(raw).decode("ascii").rstrip("=")


# ISO-8601 as PostgREST returns it: 2026-12-05T18:30:00+00:00 (optionally with
# fractional seconds and "Z"). Deliberately has no comma, parenthesis or space.
_TIMESTAMP = re.compile(r"\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,6})?(Z|[+-]\d{2}:\d{2})?")


def _decode_cursor(cursor: str, sort: str) -> tuple:
    try:
        padded = cursor + "=" * (-len(cursor) % 4)
        cursor_sort, key, row_id = json.loads(base64.urlsafe_b64decode(padded))
    except Exception:  # noqa: BLE001
        raise HTTPException(status_code=400, detail="Invalid cursor")
    if cursor_sort != sort:
        raise HTTPException(status_code=400, detail="Cursor was issued for a different sort")

    # The key and id are interpolated into an or() filter, so a cursor is
    # input to a query language, not just an opaque token: base64 is no
    # protection, a caller can encode anything. Accept only the exact shape
    # this endpoint issues for the sort -- a number, or a timestamp, plus a
    # UUID -- and nothing a filter parser could read as syntax.
    column = SORTS[sort][0]
    try:
        row_id = str(uuid.UUID(str(row_id)))  # canonical form, whatever spelling came in
        if column == "starts_at":
            if not isinstance(key, str) or not _TIMESTAMP.fullmatch(key):
                raise ValueError("timestamp")
        elif isinstance(key, bool) or not isinstance(key, (int, float)) or key != key or abs(key) == float("inf"):
            raise ValueError("number")
    except (ValueError, AttributeError, TypeError):
        raise HTTPException(status_code=400, detail="Invalid cursor")
    return key, row_id


def _sanitise_search(q: str) -> str:
    """Strip characters that are syntax in a PostgREST filter expression.

    The term is interpolated into an or() filter, so an unescaped comma or
    parenthesis would let a caller append their own conditions.
    """
    return re.sub(r"[,()*\\\"%_]", " ", q).strip()[:80]


# ---------------------------------------------------------------------------
# Enrichment
# ---------------------------------------------------------------------------
def _load_stats(supabase, event_ids: list[str]) -> tuple[dict, dict]:
    """Sold counts per tier and review stats per event.

    Two aggregate RPCs return one row per group. The fallback is the old
    approach -- fetch every row and count in Python -- kept only so a
    missing or failing function (not yet created, or PostgREST's schema
    cache stale after the migration) degrades to slow instead of to a 500.
    Apply migration 0009 before deploying: the list query itself selects
    columns that migration adds.
    """
    try:
        sold_rows = supabase.rpc("tier_sold_counts", {"p_event_ids": event_ids}).execute().data
        review_rows = supabase.rpc("event_review_stats", {"p_event_ids": event_ids}).execute().data
        sold = {r["ticket_tier_id"]: int(r["sold"]) for r in sold_rows}
        reviews = {
            r["event_id"]: {
                "avg_rating": float(r["avg_rating"]) if r.get("avg_rating") is not None else None,
                "review_count": int(r["review_count"]),
            }
            for r in review_rows
        }
        return sold, reviews
    except Exception as exc:  # noqa: BLE001
        logger.warning("aggregate RPCs unavailable, counting in Python (apply migration 0009): %s", exc)

    tier_rows = supabase.table("ticket_tiers").select("id").in_("event_id", event_ids).execute().data
    sold: dict[str, int] = {}
    tier_ids = [t["id"] for t in tier_rows]
    if tier_ids:
        for row in (
            supabase.table("tickets")
            .select("ticket_tier_id")
            .in_("ticket_tier_id", tier_ids)
            .in_("status", ["issued", "scanned", "used", "theft_reported"])
            .execute()
            .data
        ):
            sold[row["ticket_tier_id"]] = sold.get(row["ticket_tier_id"], 0) + 1

    totals: dict[str, dict] = {}
    for r in supabase.table("event_reviews").select("event_id, rating").in_("event_id", event_ids).execute().data:
        s = totals.setdefault(r["event_id"], {"total": 0, "count": 0})
        s["total"] += r["rating"] or 0
        s["count"] += 1
    reviews = {
        eid: {"avg_rating": round(s["total"] / s["count"], 1), "review_count": s["count"]}
        for eid, s in totals.items()
        if s["count"]
    }
    return sold, reviews


def _covers(supabase, event_ids: list[str]) -> dict[str, str]:
    """Cover image URL per event: an explicit 'cover' wins, otherwise the
    first gallery image stands in so a card is never a blank rectangle."""
    media = (
        supabase.table("event_media")
        .select("event_id, storage_path, placement, sort_order, kind")
        .in_("event_id", event_ids)
        .eq("status", "active")
        .in_("placement", ["cover", "gallery"])
        .order("sort_order")
        .execute()
        .data
    )
    cover: dict[str, str] = {}
    fallback: dict[str, str] = {}
    for m in media:
        if m["kind"] != "image":
            continue
        url = supabase.storage.from_(MEDIA_BUCKET).get_public_url(m["storage_path"])
        if m["placement"] == "cover":
            cover[m["event_id"]] = url
        elif m["event_id"] not in fallback:
            fallback[m["event_id"]] = url
    for eid, url in fallback.items():
        cover.setdefault(eid, url)
    return cover


def _build_public(supabase, events: list[dict]) -> list[dict]:
    """Viewer-independent event objects. This is the part that is cached."""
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

    sold_by_tier, review_stats = _load_stats(supabase, event_ids)
    covers = _covers(supabase, event_ids)

    out = []
    for e in events:
        stats = review_stats.get(e["id"], {})
        out.append(
            serialize_event(
                e,
                org=orgs_by_id.get(e.get("org_group_id")),
                tiers=tiers_by_event.get(e["id"], []),
                sold_by_tier=sold_by_tier,
                # A maintained column (migration 0009), not a count over
                # every hype row.
                hype_count=e.get("hype_count") or 0,
                cover_image=covers.get(e["id"]),
                review_stats={
                    "avg_rating": stats.get("avg_rating"),
                    "review_count": stats.get("review_count", 0),
                },
            )
        )
    return out


def _overlay_viewer(supabase, items: list[dict], viewer: dict | None) -> list[dict]:
    """Per-viewer flags, added to (copies of) the shared cached objects.

    Kept out of the cache on purpose: caching `is_hyped` under a shared key
    would show one user's hearts to the next visitor.
    """
    if not items:
        return items
    ids = [i["id"] for i in items]
    hyped: set[str] = set()
    wishlisted: set[str] = set()
    if viewer:
        hyped = {
            h["event_id"]
            for h in supabase.table("event_hypes").select("event_id")
            .eq("user_id", viewer["id"]).in_("event_id", ids).execute().data
        }
        wishlisted = {
            w["event_id"]
            for w in supabase.table("event_wishlist").select("event_id")
            .eq("user_id", viewer["id"]).in_("event_id", ids).execute().data
        }
    return [{**i, "is_hyped": i["id"] in hyped, "is_wishlisted": i["id"] in wishlisted} for i in items]


def _enrich_events(supabase, events: list[dict], viewer: dict | None) -> list[dict]:
    """Attach organizer, tiers, hype and wishlist state to raw event rows.

    Public signature kept: org, college-admin and super-admin views call
    this with their own row sets. It is now a constant number of queries
    regardless of how many events are passed, and none of them downloads a
    row it only wants to count.
    """
    return _overlay_viewer(supabase, _build_public(supabase, events), viewer)


# ---------------------------------------------------------------------------
# Public feed
# ---------------------------------------------------------------------------
def _query_public_page(
    sort: str,
    category: str | None,
    q: str | None,
    college_id: str | None,
    cursor: str | None,
    limit: int,
) -> dict:
    supabase = get_supabase()
    column, desc = SORTS[sort]

    query = (
        supabase.table("events")
        .select(LIST_COLUMNS)
        .eq("visibility", "public")
        .in_("status", LIVE_STATUSES)
        # "Over" is a time fact, not a status someone has to remember to
        # set. This keeps an event off the feed the minute it ends, even if
        # the hourly expiry job has not run yet.
        .gt("effective_end", datetime.now(timezone.utc).isoformat())
    )
    if category and category != "All":
        query = query.eq("category", category)
    if college_id:
        query = query.eq("college_id", college_id)
    if q:
        term = _sanitise_search(q)
        if term:
            query = query.or_(f"title.ilike.%{term}%,venue.ilike.%{term}%")

    if cursor:
        key, row_id = _decode_cursor(cursor, sort)
        op = "lt" if desc else "gt"
        query = query.or_(f"{column}.{op}.{key},and({column}.eq.{key},id.{op}.{row_id})")

    rows = (
        query.order(column, desc=desc).order("id", desc=desc).limit(limit + 1).execute().data
    )
    has_more = len(rows) > limit
    rows = rows[:limit]

    next_cursor = _encode_cursor(sort, rows[-1][column], rows[-1]["id"]) if has_more and rows else None
    return {"items": _build_public(supabase, rows), "next_cursor": next_cursor}


def _public_feed(
    response: Response,
    viewer: dict | None,
    *,
    q: str | None,
    category: str | None,
    sort: str,
    college_id: str | None,
    cursor: str | None,
    limit: int,
) -> dict:
    sort = SORT_ALIASES.get(sort, sort)
    if sort not in SORTS:
        raise HTTPException(status_code=422, detail=f"sort must be one of: {', '.join(SORTS)}")

    page, hit = cache.get_or_set(
        cache.EVENTS,
        ("feed", sort, category, q, college_id, cursor, limit),
        LIST_TTL_SECONDS,
        lambda: _query_public_page(sort, category, q, college_id, cursor, limit),
    )
    response.headers["X-Cache"] = "HIT" if hit else "MISS"
    items = _overlay_viewer(get_supabase(), page["items"], viewer) if viewer else [
        {**i, "is_hyped": False, "is_wishlisted": False} for i in page["items"]
    ]
    return {"items": items, "next_cursor": page["next_cursor"]}


@router.get("/feed")
def event_feed(
    response: Response,
    q: str | None = None,
    category: str | None = None,
    sort: str = "trending",
    college_id: str | None = None,
    cursor: str | None = None,
    limit: int = Query(24, ge=1, le=60),
    viewer: dict | None = Depends(get_current_user_optional),
):
    """Cursor-paginated discovery feed: ``{items, next_cursor}``."""
    return _public_feed(
        response, viewer, q=q, category=category, sort=sort,
        college_id=college_id, cursor=cursor, limit=limit,
    )


@router.get("/suggest")
def suggest_events(
    response: Response,
    q: str = Query(..., min_length=2, max_length=80),
):
    """Instant-search suggestions: a handful of rows with only the fields a
    dropdown row shows. Cached per normalised term for a short time, since
    the same few prefixes are typed over and over."""
    term = _sanitise_search(q).lower()
    if len(term) < 2:
        return {"items": []}

    def load():
        rows = (
            get_supabase()
            .table("events")
            .select("id,title,venue,category,starts_at")
            .eq("visibility", "public")
            .in_("status", LIVE_STATUSES)
            .gt("effective_end", datetime.now(timezone.utc).isoformat())
            .or_(f"title.ilike.%{term}%,venue.ilike.%{term}%")
            .order("hype_count", desc=True)
            .limit(8)
            .execute()
            .data
        )
        return {"items": rows}

    value, hit = cache.get_or_set(cache.EVENTS, ("suggest", term), 30, load)
    response.headers["X-Cache"] = "HIT" if hit else "MISS"
    return value


@router.get("")
def list_events(
    response: Response,
    q: str | None = None,
    category: str | None = None,
    sort: str = "trending",
    limit: int = Query(60, ge=1, le=200),
    cursor: str | None = None,
    viewer: dict | None = Depends(get_current_user_optional),
):
    """The original list endpoint, kept as a bare array for existing
    clients. The next page's cursor is in the X-Next-Cursor header; new
    code should use /events/feed."""
    page = _public_feed(
        response, viewer, q=q, category=category, sort=sort,
        college_id=None, cursor=cursor, limit=limit,
    )
    if page["next_cursor"]:
        response.headers["X-Next-Cursor"] = page["next_cursor"]
    return page["items"]


# ---------------------------------------------------------------------------
# Single event
# ---------------------------------------------------------------------------
def _may_view_event(supabase, event: dict, viewer: dict | None) -> bool:
    """Whether this viewer may see this event at all.

    GET /events/{id} used to return any event to anyone holding its id --
    drafts, unapproved events, private and college-only events included.
    Ids are not secret (they are in every shared link) and drafts are
    exactly what an organizer has not decided to publish.
    """
    status, visibility = event.get("status"), event.get("visibility")
    if status in LINKABLE_STATUSES and visibility == "public":
        return True
    if not viewer:
        return False
    if is_super_admin(viewer):
        return True
    if rbac.get_org_roles(viewer["id"], event.get("org_group_id")):
        return True
    if status in ("draft", "pending"):
        return False
    if (
        visibility == "college_only"
        and status in LINKABLE_STATUSES
        and viewer.get("college_verified_at")
        and viewer.get("college_id")
        and viewer.get("college_id") == event.get("college_id")
    ):
        return True
    if event.get("college_id") and is_college_admin(viewer["id"], event["college_id"]):
        return True
    # Ticket holders keep access to an event they paid for even after it
    # has expired or been made private.
    held = (
        supabase.table("tickets")
        .select("id")
        .eq("event_id", event["id"])
        .eq("owner_id", viewer["id"])
        .limit(1)
        .execute()
        .data
    )
    return bool(held)


def _event_or_404(supabase, event_id: str, viewer: dict | None) -> dict:
    rows = supabase.table("events").select("*").eq("id", event_id).execute().data
    # 404, not 403: a draft's existence is not the visitor's business.
    if not rows or not _may_view_event(supabase, rows[0], viewer):
        raise HTTPException(status_code=404, detail="Event not found")
    return rows[0]


@router.get("/{event_id}")
def get_event(
    event_id: str,
    response: Response,
    viewer: dict | None = Depends(get_current_user_optional),
):
    supabase = get_supabase()
    event = _event_or_404(supabase, event_id, viewer)

    publicly_listed = event.get("status") in LINKABLE_STATUSES and event.get("visibility") == "public"
    if publicly_listed:
        # The public view of a public event is the same for everyone, so
        # it is cached; only the viewer's own flags are added afterwards.
        built, hit = cache.get_or_set(
            cache.EVENTS,
            ("detail", event_id),
            DETAIL_TTL_SECONDS,
            lambda: _build_public(supabase, [event])[0],
        )
        response.headers["X-Cache"] = "HIT" if hit else "MISS"
        return _overlay_viewer(supabase, [built], viewer)[0]

    return _enrich_events(supabase, [event], viewer)[0]


@router.post("")
def create_event(body: EventCreate, current_user: dict = Depends(get_current_user)):
    require_org_manager(current_user["id"], body.org_group_id)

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
            }
        )
        .execute()
    )
    cache.bump(cache.EVENTS)
    return _enrich_events(supabase, inserted.data, current_user)[0]


@router.post("/{event_id}/tiers")
def create_ticket_tier(
    event_id: str, body: TicketTierCreate, current_user: dict = Depends(get_current_user)
):
    supabase = get_supabase()
    event_result = supabase.table("events").select("org_group_id").eq("id", event_id).execute()
    if not event_result.data:
        raise HTTPException(status_code=404, detail="Event not found")

    require_org_manager(current_user["id"], event_result.data[0]["org_group_id"])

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
    cache.bump(cache.EVENTS)
    return serialize_tier(inserted.data[0], 0)


@router.get("/{event_id}/tiers")
def list_ticket_tiers(event_id: str, viewer: dict | None = Depends(get_current_user_optional)):
    supabase = get_supabase()
    # Same gate as the event itself: a draft's tiers and prices are not
    # public either.
    _event_or_404(supabase, event_id, viewer)

    result = supabase.table("ticket_tiers").select(TIER_COLUMNS).eq("event_id", event_id).execute()
    sold_by_tier, _ = _load_stats(supabase, [event_id])
    return [serialize_tier(t, sold_by_tier.get(t["id"], 0)) for t in result.data]
