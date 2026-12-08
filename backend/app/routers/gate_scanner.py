"""Offline gate scanner.

Organizers (events.edit: Owner, Manager) create a gate link per event:
/gate/{event_id}#t=<token>. The token travels in the URL fragment, which
browsers never send to a server, and the scanner sends it back only as an
X-Gate-Token header. It is 192 random bits, stored as a SHA-256 hash,
shown once, scoped to one event and to the /gate-scanner endpoints, and
dies at the event's end plus GATE_TOKEN_GRACE_HOURS or when revoked.
Signed-in staff with scanner.use can use the same endpoints without one.
"""
import asyncio
import json
import secrets
import time
from datetime import datetime, timedelta, timezone
from uuid import UUID

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, Field

from app.authz import event_capability, load_event, require_capability
from app.core import qr_signing, ratelimit
from app.core.config import settings
from app.core.supabase_client import get_supabase
from app.deps import get_current_user, get_current_user_optional
from app.routers.gate import _counts
from app.services import gate_scans

tokens_router = APIRouter(prefix="/events/{event_id}/gate-tokens", tags=["gate-scanner"])
router = APIRouter(prefix="/gate-scanner", tags=["gate-scanner"])

EVENT_COLUMNS = "id, org_group_id, title, starts_at, ends_at, status, gate_opened_at"
MAX_BATCH = 500
# Requests per minute per network and per gate link; failed links per
# network per 10 minutes.
RATE_PER_MINUTE = 600
BAD_TOKEN_LIMIT = 20
LIVE_INTERVAL = 3          # seconds between snapshots
LIVE_HEARTBEAT = 15        # keep proxies from closing an idle stream
LIVE_MAX_SECONDS = 15 * 60  # client reconnects; frees the worker


# ── token management (Owner / Manager) ────────────────────────────

class TokenCreate(BaseModel):
    label: str | None = Field(default=None, max_length=60)


def _token_expiry(event: dict) -> datetime:
    end = event.get("ends_at") or event.get("starts_at")
    end_at = datetime.fromisoformat(str(end).replace("Z", "+00:00"))
    if not event.get("ends_at"):
        end_at += timedelta(days=1)
    return end_at + timedelta(hours=settings.gate_token_grace_hours)


def _public_token(row: dict) -> dict:
    return {k: row.get(k) for k in ("id", "label", "created_at", "expires_at", "revoked_at", "last_used_at")}


@tokens_router.post("")
def create_gate_token(
    body: TokenCreate = Body(default=TokenCreate()),
    event: dict = Depends(event_capability("events.edit")),
    current_user: dict = Depends(get_current_user),
):
    expires_at = _token_expiry(event)
    if expires_at <= datetime.now(timezone.utc):
        raise HTTPException(status_code=409, detail="This event has ended.")
    token = secrets.token_urlsafe(24)  # 192 bits
    row = get_supabase().table("gate_tokens").insert({
        "event_id": event["id"],
        "token_hash": gate_scans.hash_token(token),
        "label": body.label,
        "created_by": current_user["id"],
        "expires_at": expires_at.isoformat(),
    }).execute().data[0]
    get_supabase().table("audit_log").insert({
        "actor_id": current_user["id"], "action_type": "gate_token.created",
        "target_type": "event", "target_id": event["id"], "metadata": {"token_id": row["id"], "label": body.label},
    }).execute()
    return {
        **_public_token(row),
        # Shown once. Never stored, never logged.
        "token": token,
        "path": f"/gate/{event['id']}#t={token}",
    }


@tokens_router.get("")
def list_gate_tokens(event: dict = Depends(event_capability("events.edit"))):
    rows = (
        get_supabase().table("gate_tokens").select("id, label, created_at, expires_at, revoked_at, last_used_at")
        .eq("event_id", event["id"]).order("created_at", desc=True).execute().data
    ) or []
    return [_public_token(r) for r in rows]


@tokens_router.delete("/{token_id}")
def revoke_gate_token(
    token_id: str,
    event: dict = Depends(event_capability("events.edit")),
    current_user: dict = Depends(get_current_user),
):
    updated = (
        get_supabase().table("gate_tokens").update({"revoked_at": datetime.now(timezone.utc).isoformat()})
        .eq("id", token_id).eq("event_id", event["id"]).is_("revoked_at", "null").execute().data
    )
    if not updated:
        raise HTTPException(status_code=404, detail="No active gate link with that id.")
    get_supabase().table("audit_log").insert({
        "actor_id": current_user["id"], "action_type": "gate_token.revoked",
        "target_type": "event", "target_id": event["id"], "metadata": {"token_id": token_id},
    }).execute()
    return _public_token(updated[0])


# ── scanner authentication ────────────────────────────────────────

def scanner_actor(*user_caps: str):
    """A gate token for this event, or a signed-in user with one of
    `user_caps` in the event's org. Rate-limited per IP and per token."""

    def dependency(
        event_id: str,
        request: Request,
        x_gate_token: str | None = Header(default=None),
        user: dict | None = Depends(get_current_user_optional),
    ) -> dict:
        ip = ratelimit.client_ip(request)
        ratelimit.enforce(f"gate:ip:{ip}", RATE_PER_MINUTE, 60, "Too many scanner requests from this network.")
        supabase = get_supabase()

        if x_gate_token:
            rows = supabase.table("gate_tokens").select("*").eq("token_hash", gate_scans.hash_token(x_gate_token)).execute().data
            row = rows[0] if rows else None
            now = datetime.now(timezone.utc)
            if (
                not row or row["event_id"] != event_id or row.get("revoked_at")
                or datetime.fromisoformat(str(row["expires_at"]).replace("Z", "+00:00")) <= now
            ):
                ratelimit.enforce(f"gate:bad:{ip}", BAD_TOKEN_LIMIT, 600, "Too many invalid gate links from this network.")
                raise HTTPException(
                    status_code=401,
                    detail={"code": "gate_token_invalid", "message": "This gate link is no longer valid. Ask the organizer for a new one."},
                )
            ratelimit.enforce(f"gate:tok:{row['id']}", RATE_PER_MINUTE, 60, "Too many requests on this gate link.")
            last = row.get("last_used_at")
            if not last or (now - datetime.fromisoformat(str(last).replace("Z", "+00:00"))).total_seconds() > 60:
                supabase.table("gate_tokens").update({"last_used_at": now.isoformat()}).eq("id", row["id"]).execute()
            return {"token_id": row["id"], "user_id": None, "event": load_event(event_id, EVENT_COLUMNS)}

        if not user:
            raise HTTPException(status_code=401, detail="Not authenticated")
        event = load_event(event_id, EVENT_COLUMNS)
        require_capability(user, event.get("org_group_id"), *user_caps)
        return {"token_id": None, "user_id": user["id"], "event": event}

    return dependency


# ── scanner endpoints ─────────────────────────────────────────────

@router.get("/keys")
def public_keys():
    """Public keys that verify ticket QRs. Public by nature."""
    return {"keys": [{"kid": k, "alg": "Ed25519", "public_key": qr_signing.b64e(v)} for k, v in qr_signing.public_keys().items()]}


@router.get("/{event_id}/manifest")
def get_manifest(legacy: bool = True, actor: dict = Depends(scanner_actor("scanner.use"))):
    event = actor["event"]
    return {**gate_scans.manifest(get_supabase(), event, include_legacy=legacy), **_counts(get_supabase(), event["id"])}


class ScanIn(BaseModel):
    client_scan_id: UUID
    code: str = Field(max_length=2048)
    scanned_at: datetime
    day_number: int = Field(default=1, ge=1, le=60)
    device_id: str | None = Field(default=None, max_length=64)
    gate_id: str | None = Field(default=None, max_length=64)


class SyncIn(BaseModel):
    scans: list[ScanIn] = Field(max_length=MAX_BATCH)


@router.post("/{event_id}/sync")
def sync_scans(body: SyncIn, actor: dict = Depends(scanner_actor("scanner.use"))):
    """Idempotent: re-sending a batch returns the stored outcomes."""
    supabase = get_supabase()
    now = datetime.now(timezone.utc)
    results = []
    # Oldest first, so within a batch the earliest scan takes the slot.
    for scan in sorted(body.scans, key=lambda s: s.scanned_at):
        at = scan.scanned_at if scan.scanned_at.tzinfo else scan.scanned_at.replace(tzinfo=timezone.utc)
        # A device clock in the future would let a scan beat real ones.
        at = min(at, now)
        results.append(gate_scans.record(supabase, actor["event"], {
            **scan.model_dump(), "client_scan_id": str(scan.client_scan_id), "scanned_at": at.isoformat(),
        }, actor))
    return {"results": results, "synced_at": now.isoformat(), **_counts(supabase, actor["event"]["id"])}


@router.get("/{event_id}/alerts")
def get_alerts(actor: dict = Depends(scanner_actor("scanner.use", "checkin.assist", "events.edit"))):
    return gate_scans.alerts(get_supabase(), actor["event"]["id"])


def _sse(event: str, data) -> str:
    return f"event: {event}\ndata: {json.dumps(data, default=str)}\n\n"


@router.get("/{event_id}/live")
async def live(request: Request, actor: dict = Depends(scanner_actor("scanner.use", "checkin.assist", "events.edit"))):
    """Server-sent events: `counts` when they change, `alert` for each new
    duplicate/invalid/blocked scan. Replaces polling the gate status."""
    event_id = actor["event"]["id"]
    supabase = get_supabase()

    async def stream():
        started = last_beat = time.monotonic()
        last_counts = None
        since = datetime.now(timezone.utc).isoformat()
        yield "retry: 3000\n\n"
        while time.monotonic() - started < LIVE_MAX_SECONDS:
            if await request.is_disconnected():
                return
            counts = await run_in_threadpool(_counts, supabase, event_id)
            if counts != last_counts:
                last_counts = counts
                yield _sse("counts", counts)
            new = await run_in_threadpool(gate_scans.alerts, supabase, event_id, since)
            for alert in reversed(new):
                yield _sse("alert", alert)
            if new:
                since = max(str(a["received_at"]) for a in new)
            if time.monotonic() - last_beat > LIVE_HEARTBEAT:
                last_beat = time.monotonic()
                yield ": ping\n\n"
            await asyncio.sleep(LIVE_INTERVAL)

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
