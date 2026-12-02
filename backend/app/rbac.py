"""Organizer role-based access control -- the one place that decides what a
role may do.

    owner     everything, including payouts and role management
    manager   create/edit events, view sales and attendees, run the gate
    staff     view attendees, check-in support, scan
    security  the scanner and nothing else

Roles are mapped to *permissions*, and endpoints ask for a permission, never
for a role name. Adding a role or moving a capability is a one-line change
to ROLE_PERMISSIONS instead of an audit of every route.

This is enforced on the server. The dashboard also hides what a role cannot
use, but that is a courtesy, not the control.

Why not Supabase RLS for this: Festify authenticates users with its own JWT
rather than Supabase Auth, so ``auth.uid()`` is never populated and a
per-user policy could never match. RLS is enabled on every table (migration
0013) and the only policies are the public-catalogue reads from 0003/0013, so
the anon key cannot reach payouts, tickets, orders or unpublished events; the
API (which uses the service role) is the only door, and this module is the
lock on it.
"""
from fastapi import Depends, HTTPException

from app.core.supabase_client import get_supabase
from app.deps import get_current_user

OWNER = "owner"
MANAGER = "manager"
STAFF = "staff"
SECURITY = "security"

ROLES = (OWNER, MANAGER, STAFF, SECURITY)

# Names written before 0010_org_rbac.sql ran. Accepted on read so an API
# deployed a moment before the migration does not lock everyone out.
LEGACY_ROLES = {"leader": OWNER, "ticket_checker": SECURITY}

# --- permissions -----------------------------------------------------------
MANAGE_ROLES = "org.manage_roles"          # add/remove people, change roles
VIEW_PAYOUTS = "org.view_payouts"          # the payout ledger
MANAGE_EVENTS = "event.manage"             # create/edit events, tiers, media
VIEW_SALES = "event.view_sales"            # revenue and order figures
VIEW_ATTENDEES = "event.view_attendees"    # who holds a ticket
CHECKIN_SUPPORT = "gate.checkin_support"   # resolve problems at the door
SCAN = "gate.scan"                         # scan tickets
MANAGE_GATE = "gate.manage"                # open/close gate, reveal QR, gate links
MEMBER = "org.member"                      # any role at all

ROLE_PERMISSIONS: dict[str, frozenset[str]] = {
    OWNER: frozenset({
        MEMBER, MANAGE_ROLES, VIEW_PAYOUTS, MANAGE_EVENTS, VIEW_SALES,
        VIEW_ATTENDEES, CHECKIN_SUPPORT, SCAN, MANAGE_GATE,
    }),
    MANAGER: frozenset({
        MEMBER, MANAGE_EVENTS, VIEW_SALES, VIEW_ATTENDEES,
        CHECKIN_SUPPORT, SCAN, MANAGE_GATE,
    }),
    STAFF: frozenset({MEMBER, VIEW_ATTENDEES, CHECKIN_SUPPORT, SCAN}),
    SECURITY: frozenset({MEMBER, SCAN}),
}


def normalize_role(role: str | None) -> str | None:
    if role is None:
        return None
    role = role.strip().lower()
    return LEGACY_ROLES.get(role, role) if (role in LEGACY_ROLES or role in ROLES) else None


def permissions_for(roles: set[str] | list[str]) -> set[str]:
    """Union of what the given roles allow. Unknown roles grant nothing."""
    granted: set[str] = set()
    for role in roles:
        granted |= ROLE_PERMISSIONS.get(normalize_role(role) or "", frozenset())
    return granted


def roles_allowing(permission: str) -> list[str]:
    return [r for r in ROLES if permission in ROLE_PERMISSIONS[r]]


def get_org_roles(user_id: str, org_group_id: str) -> set[str]:
    """The user's normalised roles in this organization (usually one)."""
    result = (
        get_supabase()
        .table("org_member_roles")
        .select("role")
        .eq("org_group_id", org_group_id)
        .eq("user_id", user_id)
        .execute()
    )
    return {r for r in (normalize_role(row.get("role")) for row in result.data) if r}


def highest_role(roles: set[str]) -> str | None:
    for role in ROLES:  # ordered most to least privileged
        if role in roles:
            return role
    return None


def require_org_permission(user_id: str, org_group_id: str | None, permission: str) -> set[str]:
    """Raise 403 unless the user's role in the org grants ``permission``.

    Returns the role set so a caller that needs to shape its response by
    role does not have to look it up a second time.
    """
    if not org_group_id:
        raise HTTPException(status_code=403, detail="This resource has no organizer attached")

    roles = get_org_roles(user_id, org_group_id)
    if permission not in permissions_for(roles):
        needed = " or ".join(roles_allowing(permission))
        if not roles:
            raise HTTPException(status_code=403, detail="You are not a member of this organizer")
        raise HTTPException(
            status_code=403,
            detail=f"Your role ({highest_role(roles)}) cannot do this. Requires: {needed}.",
        )
    return roles


def org_permission(permission: str):
    """Dependency factory for routes shaped ``/org-groups/{org_group_id}/...``."""

    def dependency(org_group_id: str, current_user: dict = Depends(get_current_user)) -> dict:
        require_org_permission(current_user["id"], org_group_id, permission)
        return current_user

    return dependency


def event_for_permission(user: dict, event_id: str, permission: str) -> dict:
    """Load an event and require ``permission`` in its organizer.

    404 for a missing event is returned before the role check, which does
    reveal that an id exists to a non-member. That is acceptable: event ids
    are public (they are in every event URL), and the alternative -- a 403
    for ids that do not exist -- would make probing no harder.
    """
    rows = get_supabase().table("events").select("*").eq("id", event_id).execute().data
    if not rows:
        raise HTTPException(status_code=404, detail="Event not found")
    event = rows[0]
    require_org_permission(user["id"], event.get("org_group_id"), permission)
    return event


def memberships_with_permissions(user_id: str) -> list[dict]:
    """Every org the user belongs to, with role and the permission list the
    dashboard uses to decide what to render."""
    rows = (
        get_supabase()
        .table("org_member_roles")
        .select("org_group_id, role")
        .eq("user_id", user_id)
        .execute()
        .data
    )
    out = []
    for row in rows:
        role = normalize_role(row.get("role"))
        if role:
            out.append({
                "org_id": row["org_group_id"],
                "role": role,
                "permissions": sorted(ROLE_PERMISSIONS[role]),
            })
    return out
