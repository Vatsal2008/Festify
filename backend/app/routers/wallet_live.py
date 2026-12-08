"""Live wallet: tells an open ticket screen when to refresh.

Replaces the client polling GET /users/me/tickets every 5 s (the ticket
held up at the gate) and every 15 s (the wallet). Each of those polls
re-read every ticket, event and tier and re-signed every revealed QR.

The stream instead checks a small fingerprint of what the wallet shows
-- the user's tickets and their statuses, their scans, and each event's
QR-reveal and gate state -- and sends `tickets` only when it changes.
The client then refetches the wallet once.
"""
import asyncio
import hashlib
import json
import logging
import time

from fastapi import APIRouter, Depends, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.responses import StreamingResponse

from app.core import ratelimit
from app.core.supabase_client import get_supabase
from app.deps import get_current_user

logger = logging.getLogger(__name__)

router = APIRouter(tags=["tickets"])

INTERVAL = 3              # seconds between checks
HEARTBEAT = 15            # keeps proxies from closing an idle stream
MAX_SECONDS = 15 * 60     # the client reconnects; frees the worker
CONNECTS_PER_MINUTE = 30


def fingerprint(supabase, user_id: str) -> str:
    """A hash of everything on the wallet that can change from elsewhere."""
    tickets = (
        supabase.table("tickets").select("id, status, event_id").eq("owner_id", user_id).execute().data
    ) or []
    ids = [t["id"] for t in tickets]
    event_ids = list({t["event_id"] for t in tickets if t.get("event_id")})
    scans = (
        supabase.table("ticket_scans").select("ticket_id, day_number").in_("ticket_id", ids).execute().data
        if ids else []
    ) or []
    # A refund settling (Razorpay webhook) changes no ticket status.
    refunds = (
        supabase.table("refunds").select("ticket_id, status").in_("ticket_id", ids).execute().data
        if ids else []
    ) or []
    events = (
        supabase.table("events").select("id, status, qr_revealed_at, gate_opened_at").in_("id", event_ids).execute().data
        if event_ids else []
    ) or []
    state = {
        "tickets": sorted((t["id"], t.get("status")) for t in tickets),
        "scans": sorted((s["ticket_id"], s.get("day_number") or 1) for s in scans),
        "refunds": sorted((r["ticket_id"], r.get("status")) for r in refunds),
        "events": sorted(
            (e["id"], e.get("status"), bool(e.get("qr_revealed_at")), bool(e.get("gate_opened_at"))) for e in events
        ),
    }
    return hashlib.sha256(json.dumps(state, default=str).encode()).hexdigest()


def _sse(event: str, data) -> str:
    return f"event: {event}\ndata: {json.dumps(data)}\n\n"


@router.get("/users/me/tickets/live")
async def wallet_live(request: Request, current_user: dict = Depends(get_current_user)):
    user_id = current_user["id"]
    await run_in_threadpool(
        ratelimit.enforce, f"wallet-live:{user_id}", CONNECTS_PER_MINUTE, 60, "Too many live connections. Retrying shortly.",
    )
    supabase = get_supabase()

    async def stream():
        started = last_beat = time.monotonic()
        last = await run_in_threadpool(fingerprint, supabase, user_id)
        yield "retry: 5000\n\n"
        yield _sse("ready", {})
        while time.monotonic() - started < MAX_SECONDS:
            await asyncio.sleep(INTERVAL)
            if await request.is_disconnected():
                return
            try:
                now = await run_in_threadpool(fingerprint, supabase, user_id)
            except Exception:
                # A blip reading the database is not a reason to drop
                # the stream; the next check tries again.
                logger.info("wallet fingerprint failed; retrying next tick")
                continue
            if now != last:
                last = now
                yield _sse("tickets", {"changed": True})
            if time.monotonic() - last_beat > HEARTBEAT:
                last_beat = time.monotonic()
                yield ": ping\n\n"

    return StreamingResponse(
        stream(),
        media_type="text/event-stream",
        headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"},
    )
