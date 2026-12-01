"""Organizer-side management of gate links.

An organizer (owner or manager) generates a link per gate -- "North gate",
"VIP entrance" -- and hands it to whoever is on security. Each link is a
random token shown ONCE at creation; only its hash is stored. Revoking a
link ends it immediately, and any PIN sessions minted from it with it.
"""
from fastapi import APIRouter, Body, Depends, HTTPException

from app import rbac
from app.core.supabase_client import get_supabase
from app.deps import get_current_user
from app.services import gate as gate_service

router = APIRouter(prefix="/events/{event_id}/gate-links", tags=["gate-links"])


def _public(row: dict, now) -> dict:
    expires = gate_service.parse_ts(row.get("expires_at"))
    if row.get("revoked_at"):
        state = "revoked"
    elif expires and expires <= now:
        state = "expired"
    else:
        state = "active"
    return {
        "id": row["id"],
        "label": row.get("label"),
        "state": state,
        "has_pin": bool(row.get("pin_hash")),
        "created_at": row.get("created_at"),
        "expires_at": row.get("expires_at"),
        "revoked_at": row.get("revoked_at"),
        "last_used_at": row.get("last_used_at"),
        "use_count": row.get("use_count") or 0,
    }


@router.post("")
def create_link(
    event_id: str,
    body: dict = Body(default={}),
    current_user: dict = Depends(get_current_user),
):
    event = rbac.event_for_permission(current_user, event_id, rbac.MANAGE_GATE)

    active = [
        r for r in get_supabase().table("gate_tokens").select("id, revoked_at, expires_at")
        .eq("event_id", event_id).is_("parent_id", "null").is_("revoked_at", "null").execute().data
    ]
    if len(active) >= 25:
        raise HTTPException(status_code=409, detail="Revoke an unused gate link before creating more (limit 25).")

    try:
        return gate_service.create_gate_link(
            get_supabase(), event,
            label=body.get("label"), created_by=current_user["id"],
            with_pin=bool(body.get("with_pin", True)),
        )
    except gate_service.GateAuthError as exc:
        raise HTTPException(status_code=exc.status, detail=exc.message)


@router.get("")
def list_links(event_id: str, current_user: dict = Depends(get_current_user)):
    rbac.event_for_permission(current_user, event_id, rbac.MANAGE_GATE)
    rows = (
        get_supabase().table("gate_tokens").select("*")
        .eq("event_id", event_id).is_("parent_id", "null")
        .order("created_at", desc=True).execute().data
    )
    now = gate_service.utcnow()
    return [_public(r, now) for r in rows]


@router.delete("/{link_id}")
def revoke_link(event_id: str, link_id: str, current_user: dict = Depends(get_current_user)):
    rbac.event_for_permission(current_user, event_id, rbac.MANAGE_GATE)
    supabase = get_supabase()
    rows = (
        supabase.table("gate_tokens").select("id").eq("id", link_id).eq("event_id", event_id).execute().data
    )
    if not rows:
        raise HTTPException(status_code=404, detail="Gate link not found")
    now = gate_service.utcnow().isoformat()
    # Revoke the link and every PIN session minted from it.
    supabase.table("gate_tokens").update({"revoked_at": now}).eq("id", link_id).execute()
    supabase.table("gate_tokens").update({"revoked_at": now}).eq("parent_id", link_id).execute()
    gate_service.bump_live(event_id)
    return {"revoked": link_id}
