from fastapi import APIRouter, Body, Depends, HTTPException, Query
from postgrest.exceptions import APIError

from app import pagination
from app.authz import (
    ROLES,
    STORAGE_ROLE,
    capabilities_for,
    normalize_role,
    org_capability,
    require_membership,
    super_admin,
)
from app.core.supabase_client import get_supabase
from app.deps import get_current_user, get_current_user_optional
from app.routers.events import _enrich_events
from app.schemas import OrgGroupCreate

router = APIRouter(prefix="/org-groups", tags=["org-groups"])


@router.post("")
def create_org_group(body: OrgGroupCreate, current_user: dict = Depends(super_admin)):
    """Create an org directly. Super admin only.

    This was open to any signed-in user, who became its owner and could
    then publish live events -- skipping the organizer application and
    the college's approval entirely. Organizers get their org when an
    application is approved (organizer_admin._provision_org); this route
    stays for platform staff setting one up by hand.
    """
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
            "role": STORAGE_ROLE["owner"],
            "granted_by": current_user["id"],
        }
    ).execute()

    return org_group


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
    events_run = (
        supabase.table("events")
        .select("id", count="exact")
        .eq("org_group_id", org_group_id)
        .in_("status", ["live", "early_access", "on_sale", "sold_out", "ongoing", "completed"])
        .execute()
        .count
    ) or 0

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
def list_org_events(org_group_id: str, current_user: dict = Depends(get_current_user)):
    """All of an org's events, including drafts and non-public ones.

    Any member may list them -- Security needs the list to pick the
    event to scan -- but what each member can *do* with an event is
    decided per action.
    """
    require_membership(current_user, org_group_id)

    supabase = get_supabase()
    result = (
        supabase.table("events")
        .select("*")
        .eq("org_group_id", org_group_id)
        .order("starts_at", desc=True)
        .execute()
    )
    return _enrich_events(supabase, result.data, current_user)


# ── team and roles ────────────────────────────────────────────────

def _member_rows(supabase, org_group_id: str) -> list[dict]:
    return (
        supabase.table("org_member_roles")
        .select("id, user_id, role, granted_by")
        .eq("org_group_id", org_group_id)
        .execute()
        .data
    ) or []


def _owners_after(rows: list[dict]) -> set[str]:
    return {r["user_id"] for r in rows if normalize_role(r.get("role")) == "owner"}


def _audit_role(supabase, actor_id: str, org_group_id: str, action: str, meta: dict) -> None:
    try:
        supabase.table("audit_log").insert({
            "actor_id": actor_id, "action_type": f"org.{action}", "target_type": "org_group",
            "target_id": org_group_id, "metadata": meta,
        }).execute()
    except Exception:
        pass


@router.get("/{org_group_id}/members")
def list_org_members(
    org_group_id: str,
    current_user: dict = Depends(org_capability("roles.manage", "events.edit")),
):
    supabase = get_supabase()
    roles = _member_rows(supabase, org_group_id)
    user_ids = list({r["user_id"] for r in roles})
    users_by_id = {}
    if user_ids:
        users = (
            supabase.table("users")
            .select("id, full_name, email, avatar_url")
            .in_("id", user_ids)
            .execute()
        )
        users_by_id = {u["id"]: u for u in users.data}

    return [
        {
            "id": r["id"],
            "role": normalize_role(r["role"]),
            "stored_role": r["role"],
            "capabilities": sorted(capabilities_for([r["role"]])),
            "user": users_by_id.get(r["user_id"], {"id": r["user_id"]}),
        }
        for r in roles
    ]


@router.post("/{org_group_id}/members")
def add_org_member(
    org_group_id: str,
    body: dict = Body(...),
    current_user: dict = Depends(org_capability("roles.manage")),
):
    """Give an existing Festify account a role in this org. Owner only."""
    role = (body.get("role") or "").strip().lower()
    email = (body.get("email") or "").strip().lower()
    if role not in ROLES:
        raise HTTPException(status_code=422, detail=f"role must be one of: {', '.join(ROLES)}")
    if "@" not in email:
        raise HTTPException(status_code=422, detail="Enter the member's email address.")

    supabase = get_supabase()
    user = supabase.table("users").select("id, email, full_name").ilike("email", email).execute().data
    if not user:
        raise HTTPException(
            status_code=404,
            detail="No Festify account uses that email. Ask them to sign in once, then add them.",
        )
    user = user[0]
    if any(r["user_id"] == user["id"] for r in _member_rows(supabase, org_group_id)):
        raise HTTPException(status_code=409, detail="They are already on this team. Change their role instead.")

    try:
        inserted = supabase.table("org_member_roles").insert({
            "org_group_id": org_group_id,
            "user_id": user["id"],
            "role": STORAGE_ROLE[role],
            "granted_by": current_user["id"],
        }).execute().data[0]
    except APIError as e:
        if e.code == "23514":
            # The Staff role is new; the database rejects it until
            # migration 0010 widens the CHECK constraint.
            raise HTTPException(status_code=409, detail="This role is not enabled on the database yet.")
        raise

    _audit_role(supabase, current_user["id"], org_group_id, "member_added", {"member": user["id"], "role": role})
    return {"id": inserted["id"], "role": role, "user": user}


@router.patch("/{org_group_id}/members/{member_id}")
def change_org_member_role(
    org_group_id: str,
    member_id: str,
    body: dict = Body(...),
    current_user: dict = Depends(org_capability("roles.manage")),
):
    role = (body.get("role") or "").strip().lower()
    if role not in ROLES:
        raise HTTPException(status_code=422, detail=f"role must be one of: {', '.join(ROLES)}")

    supabase = get_supabase()
    rows = _member_rows(supabase, org_group_id)
    target = next((r for r in rows if r["id"] == member_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="No such team member")

    after = [{**r, "role": STORAGE_ROLE[role]} if r["id"] == member_id else r for r in rows]
    if not _owners_after(after):
        raise HTTPException(
            status_code=409,
            detail="An organization always needs an Owner. Make someone else Owner first.",
        )

    try:
        supabase.table("org_member_roles").update({"role": STORAGE_ROLE[role]}).eq("id", member_id).execute()
    except APIError as e:
        if e.code == "23514":
            raise HTTPException(status_code=409, detail="This role is not enabled on the database yet.")
        raise
    _audit_role(supabase, current_user["id"], org_group_id, "member_role_changed",
                {"member": target["user_id"], "from": normalize_role(target["role"]), "to": role})
    return {"id": member_id, "role": role}


@router.delete("/{org_group_id}/members/{member_id}")
def remove_org_member(
    org_group_id: str,
    member_id: str,
    current_user: dict = Depends(org_capability("roles.manage")),
):
    supabase = get_supabase()
    rows = _member_rows(supabase, org_group_id)
    target = next((r for r in rows if r["id"] == member_id), None)
    if not target:
        raise HTTPException(status_code=404, detail="No such team member")
    if not _owners_after([r for r in rows if r["id"] != member_id]):
        raise HTTPException(
            status_code=409,
            detail="An organization always needs an Owner. Make someone else Owner first.",
        )

    supabase.table("org_member_roles").delete().eq("id", member_id).execute()
    _audit_role(supabase, current_user["id"], org_group_id, "member_removed",
                {"member": target["user_id"], "role": normalize_role(target["role"])})
    return {"removed": member_id}


# ── money and people ──────────────────────────────────────────────

@router.get("/{org_group_id}/payouts")
def get_org_payouts(org_group_id: str, current_user: dict = Depends(org_capability("payouts.view"))):
    supabase = get_supabase()
    result = (
        supabase.table("org_payouts")
        .select("id, order_id, gross_amount, platform_fee, net_amount, status, created_at")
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


SOLD_STATUSES = ["issued", "scanned", "used", "theft_reported"]


@router.get("/{org_group_id}/sales")
def get_org_sales(org_group_id: str, current_user: dict = Depends(org_capability("sales.view"))):
    """Tickets sold and gross revenue per event, from paid orders."""
    supabase = get_supabase()
    events = (
        supabase.table("events")
        .select("id, title, starts_at, ends_at, status, capacity")
        .eq("org_group_id", org_group_id)
        .order("starts_at", desc=True)
        .execute()
        .data
    ) or []
    if not events:
        return {"events": [], "totals": {"tickets": 0, "revenue": 0}}

    orders = (
        supabase.table("orders")
        .select("event_id, quantity, total_amount")
        .in_("event_id", [e["id"] for e in events])
        .eq("status", "paid")
        .execute()
        .data
    ) or []
    by_event: dict[str, dict] = {}
    for o in orders:
        agg = by_event.setdefault(o["event_id"], {"tickets": 0, "revenue": 0.0})
        agg["tickets"] += int(o.get("quantity") or 0)
        agg["revenue"] += float(o.get("total_amount") or 0)
    # A cancelled ticket is no longer sold, and its refund is not revenue.
    refunds = (
        supabase.table("refunds")
        .select("event_id, amount, status")
        .in_("event_id", [e["id"] for e in events])
        .execute()
        .data
    ) or []
    for r in refunds:
        agg = by_event.setdefault(r["event_id"], {"tickets": 0, "revenue": 0.0})
        agg["tickets"] -= 1
        if r.get("status") in ("pending", "processed"):
            agg["revenue"] -= float(r.get("amount") or 0)

    rows = [{**e, **by_event.get(e["id"], {"tickets": 0, "revenue": 0.0})} for e in events]
    return {
        "events": rows,
        "totals": {
            "tickets": sum(r["tickets"] for r in rows),
            "revenue": round(sum(r["revenue"] for r in rows), 2),
        },
    }


@router.get("/{org_group_id}/events/{event_id}/attendees")
def list_event_attendees(
    org_group_id: str,
    event_id: str,
    q: str | None = None,
    cursor: str | None = None,
    limit: int = Query(50, ge=1, le=200),
    current_user: dict = Depends(org_capability("attendees.view")),
):
    """Ticket holders for one event, a page at a time.

    Only what check-in needs: name, booking code, tier, status and
    whether they are in. No email or phone.
    """
    supabase = get_supabase()
    event = supabase.table("events").select("id, org_group_id").eq("id", event_id).execute().data
    if not event or event[0]["org_group_id"] != org_group_id:
        raise HTTPException(status_code=404, detail="Event not found in this organization")

    query = (
        supabase.table("tickets")
        .select("id, owner_id, ticket_tier_id, status, verify_code, created_at")
        .eq("event_id", event_id)
    )
    if q and len(q.strip()) >= 3:
        query = query.ilike("verify_code", f"{q.strip().lower()}%")
    query = pagination.after(query, "created_at", cursor)
    rows = query.order("created_at").order("id").limit(limit + 1).execute().data or []
    result = pagination.page(rows, limit, "created_at")
    tickets = result["items"]

    owner_ids = list({t["owner_id"] for t in tickets if t.get("owner_id")})
    tier_ids = list({t["ticket_tier_id"] for t in tickets if t.get("ticket_tier_id")})
    names = {}
    if owner_ids:
        names = {
            u["id"]: u.get("full_name")
            for u in supabase.table("users").select("id, full_name").in_("id", owner_ids).execute().data or []
        }
    tiers = {}
    if tier_ids:
        tiers = {
            t["id"]: t.get("name")
            for t in supabase.table("ticket_tiers").select("id, name").in_("id", tier_ids).execute().data or []
        }
    scanned = set()
    if tickets:
        scanned = {
            s["ticket_id"]
            for s in supabase.table("ticket_scans").select("ticket_id").in_("ticket_id", [t["id"] for t in tickets]).execute().data or []
        }

    return {
        "items": [
            {
                "ticket_id": t["id"],
                "holder": names.get(t.get("owner_id")) or "Ticket holder",
                "booking_code": (t.get("verify_code") or "")[:8].upper(),
                "tier": tiers.get(t.get("ticket_tier_id")),
                "status": t.get("status"),
                "checked_in": t["id"] in scanned,
            }
            for t in tickets
        ],
        "next_cursor": result["next_cursor"],
    }
