from fastapi import HTTPException

from app import rbac
from app.core.config import settings
from app.core.dbutil import escape_like
from app.core.supabase_client import get_supabase


# The two checks every existing route already calls. They now delegate to
# app.rbac, so the whole API picks up the owner/manager/staff/security
# matrix without each call site being rewritten:
#   require_org_manager  -> event.manage  (owner, manager)
#   require_org_scanner  -> gate.scan     (owner, manager, staff, security)
# Routes that need something stricter (payouts, role changes, gate
# control) call rbac.require_org_permission with the specific permission.
def require_org_manager(user_id: str, org_group_id: str) -> None:
    rbac.require_org_permission(user_id, org_group_id, rbac.MANAGE_EVENTS)


def require_org_scanner(user_id: str, org_group_id: str) -> None:
    rbac.require_org_permission(user_id, org_group_id, rbac.SCAN)


def is_college_admin(user_id: str, college_id: str) -> bool:
    if not college_id:
        return False
    supabase = get_supabase()
    result = (
        supabase.table("college_admins")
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


def is_super_admin(user: dict | None) -> bool:
    """True if the user is a super admin, by either route.

    Two sources, deliberately: the SUPER_ADMIN_EMAILS env allowlist is the
    bootstrap (it has to work when the table is empty, or a fresh deploy
    locks everyone out), and the super_admins table holds grants made
    from the admin panel afterwards.
    """
    if not user:
        return False

    email = user.get("email")
    allowlist = {e.strip().lower() for e in settings.super_admin_emails.split(",") if e.strip()}
    if email and email.lower() in allowlist:
        return True

    supabase = get_supabase()

    # Email is the identity in super_admins now, so an admin approved
    # before they ever signed in still resolves. Matching on user_id
    # alone would miss them entirely -- their row has no user_id until
    # their first login links it.
    if email:
        by_email = (
            supabase.table("super_admins")
            .select("id, email, is_active")
            .ilike("email", escape_like(email.strip().lower()))
            .execute()
        )
        # Escaped above, and compared exactly here: "_" and "%" in the signed-in
        # user's own address must not be able to match an admin's.
        wanted = email.strip().lower()
        if any(r.get("is_active", True) and (r.get("email") or "").strip().lower() == wanted for r in by_email.data):
            return True

    if not user.get("id"):
        return False
    by_id = (
        supabase.table("super_admins")
        .select("id, is_active")
        .eq("user_id", user["id"])
        .execute()
    )
    return any(r.get("is_active", True) for r in by_id.data)


def require_super_admin(current_user: dict) -> None:
    if not is_super_admin(current_user):
        raise HTTPException(status_code=403, detail="Super admin access required")
