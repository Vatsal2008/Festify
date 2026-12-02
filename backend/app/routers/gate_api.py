"""The gate device API: sign-in-free, scoped to one event.

Everything under /gate-api/{event_id} is authenticated by a per-event
scanner token (header ``X-Gate-Token``) and by nothing else -- not a user
JWT. The token authorises these routes only; it is checked against the
event in the URL, so a token for one event is refused for every other, and
no other part of the API accepts it.

Devices are expected to be offline for stretches. The flow:

  auth      exchange the token (or a PIN) for a session; learn the event
            and the public key
  manifest  download the ticket list once, into IndexedDB
  scan      verify a QR locally, queue the scan
  sync      push queued scans in batches; safe to repeat
"""
import logging

from fastapi import APIRouter, Body, Depends, Header, HTTPException, Query, Request
from fastapi.responses import JSONResponse

from app.core import qr_signing, ratelimit
from app.core.dbutil import fetch_all, fetch_in
from app.core.supabase_client import get_supabase
from app.services import gate as gate_service

router = APIRouter(prefix="/gate-api/{event_id}", tags=["gate-device"])
logger = logging.getLogger(__name__)

MANIFEST_PAGE = 500
AUTH_ATTEMPTS_PER_MINUTE = 10
REQUESTS_PER_MINUTE = 600
SCAN_BATCHES_PER_MINUTE = 60


def _event_or_404(supabase, event_id: str) -> dict:
    rows = supabase.table("events").select("*").eq("id", event_id).execute().data
    if not rows:
        raise HTTPException(status_code=404, detail="Event not found")
    return rows[0]


def _fail(exc: gate_service.GateAuthError) -> HTTPException:
    return HTTPException(status_code=exc.status, detail={"code": exc.code, "message": exc.message})


class GateSession:
    def __init__(self, event: dict, gate: dict):
        self.event, self.gate = event, gate


def gate_session(event_id: str, x_gate_token: str | None = Header(default=None)) -> GateSession:
    if not x_gate_token:
        raise HTTPException(status_code=401, detail={"code": "missing", "message": "No gate token supplied."})
    supabase = get_supabase()
    event = _event_or_404(supabase, event_id)
    try:
        gate = gate_service.authenticate_token(supabase, event, x_gate_token)
    except gate_service.GateAuthError as exc:
        raise _fail(exc)
    # Per credential, not per IP: a whole gate team shares a venue's wifi.
    ratelimit.hit(f"gate:{event_id}:{gate['id']}", REQUESTS_PER_MINUTE, 60)
    return GateSession(event, gate)


def _event_summary(event: dict) -> dict:
    return {
        "id": event["id"],
        "title": event.get("title"),
        "venue": event.get("venue"),
        "starts_at": event.get("starts_at"),
        "ends_at": event.get("ends_at"),
        "gate_open": bool(event.get("gate_opened_at")),
    }


@router.post("/auth")
def gate_auth(event_id: str, request: Request, body: dict = Body(...)):
    """Sign a device in with a scanner token or a PIN."""
    supabase = get_supabase()
    event = _event_or_404(supabase, event_id)

    # Throttle by caller before touching credentials. A PIN is only 8 digits,
    # so for PIN attempts a dead limiter means REFUSE rather than go
    # unmetered. A link token carries 256 bits and cannot be guessed, so a
    # Redis outage must not stop a guard signing in with their link on the
    # night of an event.
    is_pin_attempt = bool(body.get("pin")) and not body.get("token")
    ratelimit.hit(
        f"gate-auth:{event_id}:{ratelimit.client_ip(request)}",
        AUTH_ATTEMPTS_PER_MINUTE, 60, fail_closed=is_pin_attempt,
    )

    try:
        if body.get("token"):
            gate = gate_service.authenticate_token(supabase, event, str(body["token"]).strip())
            session_token = str(body["token"]).strip()
        elif body.get("pin"):
            gate = gate_service.authenticate_pin(supabase, event, str(body["pin"]))
            session_token = gate["token"]
        else:
            raise HTTPException(status_code=422, detail="Provide a token or a PIN")
    except gate_service.GateAuthError as exc:
        raise _fail(exc)

    return {
        "session_token": session_token,
        "gate": {"id": gate["id"], "label": gate.get("label"), "expires_at": gate["expires_at"]},
        "event": _event_summary(event),
        "public_key": qr_signing.public_key_b64(),
        "key_id": qr_signing.key_id(),
        "server_time": gate_service.utcnow().isoformat(),
    }


@router.get("/status")
def gate_status(session: GateSession = Depends(gate_session)):
    """A light reachability + state check; the scanner polls this to learn
    it is back online and whether the organizer has opened the gate."""
    supabase = get_supabase()
    event = _event_or_404(supabase, session.event["id"])
    return {
        "event": _event_summary(event),
        "server_time": gate_service.utcnow().isoformat(),
        "blocked_ticket_ids": gate_service.blocked_ticket_ids(supabase, event["id"]),
    }


def _first_name_initial(name: str | None) -> str:
    parts = (name or "").split()
    if not parts:
        return "Guest"
    return parts[0] if len(parts) == 1 else f"{parts[0]} {parts[-1][0]}."


@router.get("/manifest")
def manifest(
    cursor: str | None = None,
    limit: int = Query(MANIFEST_PAGE, ge=1, le=MANIFEST_PAGE),
    session: GateSession = Depends(gate_session),
):
    """The ticket list a device keeps for offline checking, a page at a time.

    Holder names are first name + last initial: enough for the person at
    the door to confirm identity, not a data dump of everyone attending.
    The first page also carries the scans already recorded, so a device
    that joins mid-event does not re-admit people.
    """
    supabase = get_supabase()
    event = _event_or_404(supabase, session.event["id"])

    query = (
        supabase.table("tickets")
        .select("id, ticket_tier_id, owner_id, status")
        .eq("event_id", event["id"])
        .in_("status", gate_service.EXPECTED_STATUSES + ["revoked", "cancelled"])
        .order("id")
        .limit(limit + 1)
    )
    if cursor:
        query = query.gt("id", cursor)
    rows = query.execute().data
    has_more = len(rows) > limit
    rows = rows[:limit]

    tiers = {
        t["id"]: t
        for t in supabase.table("ticket_tiers").select("id, name, valid_days").eq("event_id", event["id"]).execute().data
    }
    names = {
        u["id"]: u.get("full_name")
        for u in fetch_in(
            lambda c: supabase.table("users").select("id, full_name").in_("id", c).execute().data,
            [r["owner_id"] for r in rows if r.get("owner_id")],
        )
    }

    body = {
        "tickets": [
            {
                "id": r["id"],
                "tier": (tiers.get(r["ticket_tier_id"]) or {}).get("name"),
                "days": (tiers.get(r["ticket_tier_id"]) or {}).get("valid_days") or 1,
                "status": r["status"],
                "name": _first_name_initial(names.get(r.get("owner_id"))),
            }
            for r in rows
        ],
        "next_cursor": rows[-1]["id"] if has_more and rows else None,
        "server_time": gate_service.utcnow().isoformat(),
    }

    if not cursor:
        # Paged: a response is capped at PostgREST's "Max rows" (1,000), and a
        # truncated list here means a device that joins mid-event would not
        # know about the other gates' admissions and would admit them again.
        scans = fetch_all(
            lambda: supabase.table("ticket_scans")
            .select("ticket_id, day_number, scanned_at, gate_label")
            .eq("event_id", event["id"])
            .order("id")
        )
        body.update({
            "event": _event_summary(event),
            "public_key": qr_signing.public_key_b64(),
            "key_id": qr_signing.key_id(),
            "scans": scans,
            "blocked_ticket_ids": gate_service.blocked_ticket_ids(supabase, event["id"]),
        })
    return body


def _scan_result_response(results: list[dict], event_id: str) -> dict:
    return {
        "results": results,
        "blocked_ticket_ids": gate_service.blocked_ticket_ids(get_supabase(), event_id),
        "server_time": gate_service.utcnow().isoformat(),
    }


@router.post("/scan")
def live_scan(body: dict = Body(...), session: GateSession = Depends(gate_session)):
    """One scan made while online. Same reconciliation as a sync, so a live
    scan and an offline one can never disagree about the same ticket."""
    supabase = get_supabase()
    event = _event_or_404(supabase, session.event["id"])
    if not event.get("gate_opened_at"):
        # The organizer's gate switch is not decorative: a scanner left
        # running must not admit people hours early and burn their ticket.
        return JSONResponse(
            status_code=409,
            content={"code": "gate_closed", "message": "The gate is closed. Ask the organizer to open it."},
        )
    results = gate_service.process_batch_safely(supabase, event, session.gate, [body], source="online")
    return _scan_result_response(results, event["id"])


@router.post("/scans/sync")
def sync_scans(body: dict = Body(...), session: GateSession = Depends(gate_session)):
    """Push a batch of scans queued while offline.

    Idempotent: every scan carries a device-generated ``client_scan_id``,
    and replaying a batch (a request that timed out but landed) returns the
    stored answers instead of double counting. Where two gates scanned the
    same ticket, the earliest timestamp wins and the other is recorded as a
    duplicate for the organizer.
    """
    scans = body.get("scans")
    if not isinstance(scans, list) or not scans:
        raise HTTPException(status_code=422, detail="scans must be a non-empty list")
    if len(scans) > gate_service.MAX_BATCH:
        raise HTTPException(status_code=413, detail=f"Send at most {gate_service.MAX_BATCH} scans per request")

    ratelimit.hit(f"gate-sync:{session.event['id']}:{session.gate['id']}", SCAN_BATCHES_PER_MINUTE, 60)

    device = str(body.get("device_id") or "")[:64] or None
    for s in scans:
        s.setdefault("device_id", device)

    supabase = get_supabase()
    event = _event_or_404(supabase, session.event["id"])
    results = gate_service.process_batch_safely(supabase, event, session.gate, scans, source="offline_sync")
    return _scan_result_response(results, event["id"])
