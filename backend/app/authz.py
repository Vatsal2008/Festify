"""Authorization: org capabilities, college admins, super admins.

Organizer access is expressed as named capabilities. Endpoints ask for a
capability ("events.edit"), never for a role name, so changing what a
role may do is a one-line edit to ROLE_CAPABILITIES below and nothing
else.

    Owner     everything, including payouts and role management
    Manager   create/edit events, view sales and attendees, scan
    Staff     view attendees, check-in support, scan
    Security  ticket scanner only

Roles stored before this module existed are mapped, not migrated:
`leader` reads as Owner and `ticket_checker` as Security. New grants are
written with those legacy names too (see STORAGE_ROLE), so nothing here
depends on migration 0010 having run except granting the new Staff role.

FastAPI is the gate. The service-role key the API uses bypasses
Postgres RLS entirely; the RLS policies in migration 0010 are defence in
depth for any future direct client access, not a substitute for these
checks.
"""
import hmac

from fastapi import Depends, HTTPException

from app.core import redis_client
from app.core.config import settings
from app.core.supabase_client import get_supabase
from app.deps import get_current_user

# ── org capabilities ──────────────────────────────────────────────

CAPABILITIES = (
    "events.edit",
    "sales.view",
    "attendees.view",
    "checkin.assist",
    "scanner.use",
    "payouts.view",
    "roles.manage",
)

ROLE_CAPABILITIES: dict[str, frozenset[str]] = {
    "owner": frozenset(CAPABILITIES),
    "manager": frozenset({"events.edit", "sales.view", "attendees.view", "checkin.assist", "scanner.use"}),
    "staff": frozenset({"attendees.view", "checkin.assist", "scanner.use"}),
    "security": frozenset({"scanner.use"}),
}

ROLES = tuple(ROLE_CAPABILITIES)

# What a stored role value means today.
LEGACY_ROLE = {"leader": "owner", "ticket_checker": "security"}
# What to write for a role, so grants work before and after migration 0010.
STORAGE_ROLE = {"owner": "leader", "manager": "manager", "staff": "staff", "security": "ticket_checker"}


def normalize_role(stored: str | None) -> str | None:
    if not stored:
        return None
    role = LEGACY_ROLE.get(stored, stored)
    return role if role in ROLE_CAPABILITIES else None


def capabilities_for(roles) -> set[str]:
    caps: set[str] = set()
    for role in roles:
        caps |= ROLE_CAPABILITIES.get(normalize_role(role) or "", frozenset())
    return caps


def org_roles(user_id: str, org_group_id: str) -> set[str]:
    """Normalized roles this user holds in this org (a user may hold several rows)."""
    if not user_id or not org_group_id:
        return set()
    result = (
        get_supabase()
        .table("org_member_roles")
        .select("role")
        .eq("org_group_id", org_group_id)
        .eq("user_id", user_id)
        .execute()
    )
    return {r for r in (normalize_role(row.get("role")) for row in result.data or []) if r}


def org_capabilities(user_id: str, org_group_id: str) -> set[str]:
    return capabilities_for(org_roles(user_id, org_group_id))


def has_capability(user: dict | None, org_group_id: str | None, *caps: str,
                   allow_super_admin: bool = False) -> bool:
    """True if the user holds any one of `caps` in this org."""
    if not user or not org_group_id:
        return False
    if allow_super_admin and is_super_admin(user):
        return True
    return bool(org_capabilities(user["id"], org_group_id) & set(caps))


def require_capability(user: dict, org_group_id: str | None, *caps: str,
                       allow_super_admin: bool = False) -> None:
    if not has_capability(user, org_group_id, *caps, allow_super_admin=allow_super_admin):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "capability_required",
                "message": "Your role in this organization does not allow this.",
                "capability": caps[0] if len(caps) == 1 else list(caps),
            },
        )


def require_membership(user: dict, org_group_id: str | None) -> None:
    """Any role at all in this org."""
    if not user or not org_group_id or not org_roles(user["id"], org_group_id):
        raise HTTPException(status_code=403, detail="You are not a member of this organization.")


def org_capability(*caps: str, allow_super_admin: bool = False):
    """Dependency for routes with an `org_group_id` path parameter."""

    def dependency(org_group_id: str, current_user: dict = Depends(get_current_user)) -> dict:
        require_capability(current_user, org_group_id, *caps, allow_super_admin=allow_super_admin)
        return current_user

    return dependency


def load_event(event_id: str, columns: str = "id, org_group_id, college_id, title, starts_at, ends_at, status") -> dict:
    rows = get_supabase().table("events").select(columns).eq("id", event_id).execute().data
    if not rows:
        raise HTTPException(status_code=404, detail="Event not found")
    return rows[0]


def event_capability(*caps: str, allow_super_admin: bool = False):
    """Dependency for routes with an `event_id` path parameter.

    Resolves the event's org and checks the capability there. Returns
    the event row, so the handler does not look it up a second time.
    """

    def dependency(event_id: str, current_user: dict = Depends(get_current_user)) -> dict:
        event = load_event(event_id)
        require_capability(current_user, event.get("org_group_id"), *caps, allow_super_admin=allow_super_admin)
        return event

    return dependency


# ── college admins ────────────────────────────────────────────────

def is_college_admin(user_id: str, college_id: str) -> bool:
    if not college_id:
        return False
    result = (
        get_supabase()
        .table("college_admins")
        .select("id")
        .eq("user_id", user_id)
        .eq("college_id", college_id)
        .eq("status", "active")
        .execute()
    )
    return bool(result.data)


def require_college_admin(user_id: str, college_id: str) -> None:
    if not is_college_admin(user_id, college_id):
        raise HTTPException(status_code=403, detail="Not authorized as an admin for this college")


# ── super admins ──────────────────────────────────────────────────

def bootstrap_super_admin_emails() -> set[str]:
    return {e.strip().lower() for e in (settings.super_admin_emails or "").split(",") if e.strip()}


def is_approved_super_admin(user: dict | None) -> bool:
    """Whether this account is *allowed* to hold a super-admin session.

    Approval alone grants nothing: privileges also need a stepped-up
    session (has_super_admin_session). Two sources, deliberately: the
    SUPER_ADMIN_EMAILS env allowlist is the bootstrap (it has to work
    when the table is empty, or a fresh deploy locks everyone out), and
    the super_admins table holds grants made from the panel.
    """
    if not user:
        return False

    email = (user.get("email") or "").strip().lower()
    if email and email in bootstrap_super_admin_emails():
        return True

    supabase = get_supabase()
    # Email is the identity in super_admins, so an admin approved before
    # they ever signed in still resolves.
    if email:
        by_email = supabase.table("super_admins").select("id, is_active").ilike("email", email).execute()
        if any(r.get("is_active", True) for r in by_email.data or []):
            return True

    if not user.get("id"):
        return False
    by_id = supabase.table("super_admins").select("id, is_active").eq("user_id", user["id"]).execute()
    return any(r.get("is_active", True) for r in by_id.data or [])


def session_key(user_id: str) -> str:
    return f"sa_session:{user_id}"


def has_super_admin_session(user: dict | None) -> bool:
    """Whether the presented token passed the emailed-code check.

    The token carries an `sa` claim; Redis holds the live value for the
    account. Both must match. A Google-login token has no `sa` claim, so
    it can never act as a super admin however its email is approved --
    which is the step-up bypass this closes. One live super-admin
    session per account: signing in again replaces the marker and ends
    the previous session.
    """
    if not user or not user.get("id"):
        return False
    presented = user.get("_sa")
    if not presented:
        return False
    stored = redis_client.get(session_key(user["id"]))
    return bool(stored) and hmac.compare_digest(str(stored), str(presented))


def is_super_admin(user: dict | None) -> bool:
    """Approved *and* stepped up. Use this for every privilege decision."""
    return has_super_admin_session(user) and is_approved_super_admin(user)


def require_super_admin(user: dict) -> None:
    if not is_approved_super_admin(user):
        raise HTTPException(status_code=403, detail="Super admin access required")
    if not has_super_admin_session(user):
        raise HTTPException(
            status_code=403,
            detail={
                "code": "step_up_required",
                "message": "Confirm it's you with the emailed code to use the Admin Panel.",
            },
        )


def super_admin(current_user: dict = Depends(get_current_user)) -> dict:
    """Dependency: the current user, if they hold a stepped-up super-admin session."""
    require_super_admin(current_user)
    return current_user
