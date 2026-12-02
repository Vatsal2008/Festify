"""Organizer team management: who is on the team and what they may do.

Owner-only. Reading the roster is open to managers (see org_groups.py);
changing it is not, because handing out roles is handing out access to
money and to the gate.

The invariant every route here protects: an organization always has at
least one owner. Without it nobody could ever manage roles again, and the
only way back would be a manual database edit.
"""
from fastapi import APIRouter, Body, Depends, HTTPException

from app import rbac
from app.core.dbutil import escape_like
from app.core.supabase_client import get_supabase
from app.deps import get_current_user
from app.services.notifications import notify

router = APIRouter(prefix="/org-groups/{org_group_id}/team", tags=["org-team"])


def _owner_count(supabase, org_group_id: str) -> int:
    rows = (
        supabase.table("org_member_roles")
        .select("id, role")
        .eq("org_group_id", org_group_id)
        .execute()
        .data
    )
    return sum(1 for r in rows if rbac.normalize_role(r.get("role")) == rbac.OWNER)


def _member_or_404(supabase, org_group_id: str, member_id: str) -> dict:
    rows = (
        supabase.table("org_member_roles")
        .select("*")
        .eq("id", member_id)
        .eq("org_group_id", org_group_id)
        .execute()
        .data
    )
    if not rows:
        raise HTTPException(status_code=404, detail="That person is not on this team")
    return rows[0]


def _valid_role(role: str | None) -> str:
    role = (role or "").strip().lower()
    if role not in rbac.ROLES:
        raise HTTPException(
            status_code=422,
            detail=f"role must be one of: {', '.join(rbac.ROLES)}",
        )
    return role


@router.post("")
def add_member(
    org_group_id: str,
    body: dict = Body(...),
    current_user: dict = Depends(get_current_user),
):
    rbac.require_org_permission(current_user["id"], org_group_id, rbac.MANAGE_ROLES)
    supabase = get_supabase()

    role = _valid_role(body.get("role"))

    user = None
    if body.get("user_id"):
        rows = supabase.table("users").select("id, email, full_name").eq("id", body["user_id"]).execute().data
        user = rows[0] if rows else None
    elif body.get("email"):
        email = str(body["email"]).strip().lower()
        # ilike is only for case-insensitivity: escaped so "%" and "_" cannot
        # act as wildcards, and re-checked for exact equality so a team role
        # can never be granted to somebody the owner did not type.
        rows = supabase.table("users").select("id, email, full_name").ilike("email", escape_like(email)).execute().data
        user = next((r for r in rows if (r.get("email") or "").strip().lower() == email), None)
    else:
        raise HTTPException(status_code=422, detail="Provide an email or user_id")

    if not user:
        raise HTTPException(
            status_code=404,
            detail="No Festify account matches that. They need to sign in once before they can be added.",
        )

    existing = (
        supabase.table("org_member_roles")
        .select("id")
        .eq("org_group_id", org_group_id)
        .eq("user_id", user["id"])
        .execute()
        .data
    )
    if existing:
        raise HTTPException(status_code=409, detail="That person is already on the team. Change their role instead.")

    inserted = (
        supabase.table("org_member_roles")
        .insert({
            "org_group_id": org_group_id,
            "user_id": user["id"],
            "role": role,
            "granted_by": current_user["id"],
        })
        .execute()
        .data[0]
    )

    notify(
        user_id=user["id"],
        type_key="organizer_team",
        title="You were added to an organizer team",
        body=f"You now have the {role} role.",
        link=f"/org/{org_group_id}/dashboard",
    )
    return {"id": inserted["id"], "role": role, "user": user}


@router.patch("/{member_id}")
def change_role(
    org_group_id: str,
    member_id: str,
    body: dict = Body(...),
    current_user: dict = Depends(get_current_user),
):
    rbac.require_org_permission(current_user["id"], org_group_id, rbac.MANAGE_ROLES)
    supabase = get_supabase()

    member = _member_or_404(supabase, org_group_id, member_id)
    role = _valid_role(body.get("role"))

    was_owner = rbac.normalize_role(member.get("role")) == rbac.OWNER
    if was_owner and role != rbac.OWNER and _owner_count(supabase, org_group_id) <= 1:
        raise HTTPException(
            status_code=409,
            detail="This is the only owner. Make someone else an owner first.",
        )

    updated = (
        supabase.table("org_member_roles").update({"role": role}).eq("id", member_id).execute().data
    )
    return {"id": member_id, "role": role, "updated": bool(updated)}


@router.delete("/{member_id}")
def remove_member(
    org_group_id: str,
    member_id: str,
    current_user: dict = Depends(get_current_user),
):
    rbac.require_org_permission(current_user["id"], org_group_id, rbac.MANAGE_ROLES)
    supabase = get_supabase()

    member = _member_or_404(supabase, org_group_id, member_id)
    if rbac.normalize_role(member.get("role")) == rbac.OWNER and _owner_count(supabase, org_group_id) <= 1:
        raise HTTPException(
            status_code=409,
            detail="This is the only owner. Make someone else an owner before removing them.",
        )

    supabase.table("org_member_roles").delete().eq("id", member_id).execute()
    return {"removed": member_id}
