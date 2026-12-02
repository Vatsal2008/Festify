import logging

from fastapi import APIRouter, Depends, HTTPException, Query

from app import rbac
from app.authz import require_org_manager, require_super_admin
from app.core.dbutil import fetch_all
from app.core.supabase_client import get_supabase
from app.deps import get_current_user, get_current_user_optional
from app.routers.events import _enrich_events
from app.schemas import OrgGroupCreate

router = APIRouter(prefix="/org-groups", tags=["org-groups"])
logger = logging.getLogger(__name__)


@router.post("")
def create_org_group(body: OrgGroupCreate, current_user: dict = Depends(get_current_user)):
    # Super admins only. This used to accept any signed-in user, who became
    # the group's leader and could then publish events -- a complete bypass
    # of the organizer application and approval flow. Organizers get their
    # group from an approved application (organizer_admin._provision_org).
    require_super_admin(current_user)

    supabase = get_supabase()

    inserted = (
        supabase.table("org_groups")
        .insert(
            {
                "name": body.name,
                "college_id": body.college_id,
                "is_college_committee": body.is_college_committee,
            }
        )
        .execute()
    )
    org_group = inserted.data[0]

    supabase.table("org_member_roles").insert(
        {
            "org_group_id": org_group["id"],
            "user_id": current_user["id"],
            "role": rbac.OWNER,
            "granted_by": current_user["id"],
        }
    ).execute()

    return org_group


RAN_STATUSES = ["live", "early_access", "on_sale", "sold_out", "ongoing", "completed", "expired"]


def _events_run(supabase, org_group_id: str) -> int:
    """How many events this organizer has actually run.

    Counts the events table AND event_history, by event id. The hourly expiry
    job eventually deletes an event's row and leaves only its history record;
    counting the table alone made every organizer's "events run" shrink as
    their old events aged out. Both hold a row for an event that is expired
    but not yet purged, hence the union rather than a sum.
    """
    ids = {
        r["id"] for r in fetch_all(
            lambda: supabase.table("events").select("id")
            .eq("org_group_id", org_group_id).in_("status", RAN_STATUSES).order("id")
        )
    }
    try:
        ids |= {
            r["event_id"] for r in fetch_all(
                lambda: supabase.table("event_history").select("event_id")
                .eq("org_group_id", org_group_id).order("event_id")
            )
        }
    except Exception:  # noqa: BLE001 - migration 0012 not applied yet
        logger.warning("event_history unavailable; counting live rows only", exc_info=True)
    return len(ids)


@router.get("/{org_group_id}")
def get_org_group(org_group_id: str, viewer: dict | None = Depends(get_current_user_optional)):
    """One organizer, with the counts and follow state the card shows.

    This returned the raw row, so three fields the organizer card reads
    did not exist on it: `followers` (never counted anywhere),
    `successful_events_count` (the column is singular --
    successful_event_count), and `score_rank` (no such concept). The
    card rendered "0 followers", "0 events" and "#undefined Organizer"
    for every organizer on the platform, permanently.
    """
    supabase = get_supabase()
    result = supabase.table("org_groups").select("*").eq("id", org_group_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail="Org group not found")
    org = result.data[0]

    followers = (
        supabase.table("org_follows")
        .select("id", count="exact")
        .eq("org_group_id", org_group_id)
        .execute()
        .count
    ) or 0

    # Counted from events rather than read from successful_event_count,
    # which is only bumped by the scoring flow and sits at zero for any
    # organizer whose events have not been through it.
    events_run = _events_run(supabase, org_group_id)

    is_following = False
    if viewer:
        is_following = bool(
            supabase.table("org_follows")
            .select("id")
            .eq("org_group_id", org_group_id)
            .eq("user_id", viewer["id"])
            .execute()
            .data
        )

    return {
        **org,
        "followers": followers,
        # Published under the name the client already reads.
        "successful_events_count": events_run,
        "score_points": org.get("score") or 0,
        "is_following": is_following,
    }


@router.get("/{org_group_id}/events")
def list_org_events(
    org_group_id: str,
    limit: int = Query(100, ge=1, le=200),
    current_user: dict = Depends(get_current_user),
):
    """All of an org's events, including drafts and non-public ones, for any
    member -- the scanner role needs the list to find its event, and the
    list carries no money. Capped (it was unbounded)."""
    rbac.require_org_permission(current_user["id"], org_group_id, rbac.MEMBER)

    supabase = get_supabase()
    result = (
        supabase.table("events")
        .select("*")
        .eq("org_group_id", org_group_id)
        .order("starts_at", desc=True)
        .limit(limit)
        .execute()
    )
    return _enrich_events(supabase, result.data, current_user)


@router.get("/{org_group_id}/members")
def list_org_members(org_group_id: str, current_user: dict = Depends(get_current_user)):
    require_org_manager(current_user["id"], org_group_id)

    supabase = get_supabase()
    roles = (
        supabase.table("org_member_roles")
        .select("*")
        .eq("org_group_id", org_group_id)
        .execute()
    )
    user_ids = [r["user_id"] for r in roles.data]
    users_by_id = {}
    if user_ids:
        users = (
            supabase.table("users")
            .select("id, full_name, email, avatar_url, customer_level")
            .in_("id", user_ids)
            .execute()
        )
        users_by_id = {u["id"]: u for u in users.data}

    return [
        {
            "id": r["id"],
            "role": r["role"],
            "user": users_by_id.get(r["user_id"], {"id": r["user_id"]}),
        }
        for r in roles.data
    ]


@router.get("/{org_group_id}/payouts")
def get_org_payouts(org_group_id: str, current_user: dict = Depends(get_current_user)):
    # Money is owner-only. A manager can see sales for the events they run
    # but not the payout ledger.
    rbac.require_org_permission(current_user["id"], org_group_id, rbac.VIEW_PAYOUTS)

    supabase = get_supabase()
    result = (
        supabase.table("org_payouts")
        .select("*")
        .eq("org_group_id", org_group_id)
        .order("created_at", desc=True)
        .execute()
    )
    ledger = result.data
    simulated_total = sum(row["net_amount"] for row in ledger if row["status"] == "simulated")
    transferred_total = sum(row["net_amount"] for row in ledger if row["status"] == "transferred")

    return {
        "ledger": ledger,
        "simulated_pending_total": simulated_total,
        "actually_transferred_total": transferred_total,
        "note": "simulated_pending_total is what Route would send once approved -- no real transfer has happened.",
    }
