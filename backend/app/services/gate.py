"""Gate scanner service: device credentials, and reconciling scans.

Two halves, deliberately separated:

* Credentials -- create, hash, check and revoke the per-event tokens a gate
  device uses instead of a login.
* Scan reconciliation -- ``plan_scans`` decides, with no I/O at all, what a
  batch of scans means; ``process_batch`` gathers the data it needs, asks
  the planner, and writes the result. The planner is pure so the rules for
  "same ticket at two gates" can be tested exhaustively and cannot be
  affected by database behaviour.
"""
import hashlib
import hmac
import logging
import re
import secrets
import threading
import uuid
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone

from app.core import qr_signing, redis_client
from app.core.config import settings
from app.core.dbutil import fetch_in

logger = logging.getLogger(__name__)

# A ticket in one of these states must never admit its holder.
BLOCKED_STATUSES = {"revoked", "cancelled", "theft_reported"}
# Sold, and therefore expected at the door.
EXPECTED_STATUSES = ["issued", "scanned", "used", "theft_reported", "expired"]

MAX_BATCH = 500
# Device clocks are phones' clocks. A scan claiming to be from the future is
# clamped to "now"; one from before the event can't have been a real entry.
FUTURE_SKEW = timedelta(minutes=5)
EARLY_ALLOWANCE = timedelta(hours=24)


def utcnow() -> datetime:
    return datetime.now(timezone.utc)


def parse_ts(value) -> datetime | None:
    if isinstance(value, datetime):
        return value if value.tzinfo else value.replace(tzinfo=timezone.utc)
    if not value:
        return None
    try:
        parsed = datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    except ValueError:
        return None
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def event_end(event: dict) -> datetime | None:
    return parse_ts(event.get("effective_end")) or parse_ts(event.get("ends_at")) or (
        (parse_ts(event.get("starts_at")) + timedelta(hours=12)) if parse_ts(event.get("starts_at")) else None
    )


# ===========================================================================
# Credentials
# ===========================================================================
class GateAuthError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status, self.code, self.message = status, code, message


def hash_token(token: str) -> str:
    """Only this ever reaches the database; the token itself is shown once."""
    return hashlib.sha256(token.encode("utf-8")).hexdigest()


def _pin_key() -> bytes:
    return hashlib.sha256(f"{settings.jwt_secret}|festify-gate-pin-v1".encode()).digest()


def hash_pin(event_id: str, pin: str) -> str:
    """Keyed hash. An 8-digit PIN has only 10^8 values, so an unkeyed hash
    in a leaked table would be reversed in seconds; the server-side key makes
    a leaked row useless on its own."""
    return hmac.new(_pin_key(), f"{event_id}:{pin}".encode(), hashlib.sha256).hexdigest()


def new_token() -> str:
    return secrets.token_urlsafe(32)


def new_pin() -> str:
    return f"{secrets.randbelow(10**8):08d}"


def gate_expiry(event: dict) -> datetime:
    """Gate credentials die shortly after the event does."""
    end = event_end(event) or utcnow()
    return end + timedelta(hours=settings.gate_token_grace_hours)


def create_gate_link(supabase, event: dict, *, label: str | None, created_by: str, with_pin: bool) -> dict:
    expires = gate_expiry(event)
    if expires <= utcnow():
        raise GateAuthError(409, "event_over", "This event has already ended.")

    token = new_token()
    pin = new_pin() if with_pin else None
    row = (
        supabase.table("gate_tokens")
        .insert({
            "event_id": event["id"],
            "label": (label or "").strip()[:60] or None,
            "token_hash": hash_token(token),
            "pin_hash": hash_pin(event["id"], pin) if pin else None,
            "created_by": created_by,
            "expires_at": expires.isoformat(),
        })
        .execute()
        .data[0]
    )
    return {
        "id": row["id"],
        "label": row.get("label"),
        "expires_at": row["expires_at"],
        # The only time these exist in the clear.
        "token": token,
        "pin": pin,
        "path": f"/gate/{event['id']}",
    }


QR_VALIDITY_MARGIN = timedelta(hours=12)


def ticket_qr(ticket: dict, event: dict, tier: dict | None) -> str:
    """The signed QR payload for one ticket (see app/core/qr_signing.py).

    Valid from 12h before the event starts to 12h after it ends, which is
    wide enough for early entry and late scans but means a screenshot from
    last month is not a ticket.
    """
    start = parse_ts(event.get("starts_at")) or utcnow()
    end = event_end(event) or start + timedelta(hours=12)
    return qr_signing.sign_ticket(
        ticket_id=ticket["id"],
        event_id=event["id"],
        tier_name=(tier or {}).get("name"),
        valid_days=(tier or {}).get("valid_days") or 1,
        not_before=int((start - QR_VALIDITY_MARGIN).timestamp()),
        not_after=int((end + QR_VALIDITY_MARGIN).timestamp()),
    )


def check_gate_row(row: dict, parent: dict | None, event: dict, now: datetime) -> None:
    """Raise GateAuthError unless this credential may be used right now."""
    if row.get("revoked_at") or (parent and parent.get("revoked_at")):
        raise GateAuthError(401, "revoked", "This gate link was revoked.")
    expires = parse_ts(row.get("expires_at"))
    if not expires or expires <= now:
        raise GateAuthError(401, "expired", "This gate link has expired.")
    # Deliberately NOT refused because the event's status is 'expired'. The
    # hourly job flips an event the moment it ends, but a phone that was
    # offline all night still holds scans to upload, and the grace period on
    # the link (GATE_TOKEN_GRACE_HOURS) exists precisely to let it. Refusing
    # here would make that grace period a lie and discard those scans for
    # good. The link's own expiry is the bound.


def authenticate_token(supabase, event: dict, token: str) -> dict:
    """The gate row for a presented token, or GateAuthError.

    The row must belong to THIS event: a token for one event is worthless
    against another, which is the whole point of scoping it.
    """
    rows = supabase.table("gate_tokens").select("*").eq("token_hash", hash_token(token)).execute().data
    if not rows or rows[0]["event_id"] != event["id"]:
        raise GateAuthError(401, "invalid", "That gate link is not valid for this event.")
    row = rows[0]

    parent = None
    if row.get("parent_id"):
        parents = supabase.table("gate_tokens").select("*").eq("id", row["parent_id"]).execute().data
        parent = parents[0] if parents else None
    check_gate_row(row, parent, event, utcnow())

    _touch(supabase, row)
    # A PIN session is a child of the gate link. Its use is the LINK's use:
    # the dashboard's "gates online" and last-used read the link, so a gate
    # whose guards all signed in by PIN would otherwise look permanently idle.
    if parent:
        _touch(supabase, parent)
    return row


def _touch(supabase, row: dict) -> None:
    """Record use, but not on every request -- a scanner calls this per scan."""
    last = parse_ts(row.get("last_used_at"))
    if not last or utcnow() - last > timedelta(seconds=60):
        supabase.table("gate_tokens").update({
            "last_used_at": utcnow().isoformat(),
            "use_count": (row.get("use_count") or 0) + 1,
        }).eq("id", row["id"]).execute()


def authenticate_pin(supabase, event: dict, pin: str) -> dict:
    """Exchange a PIN for a fresh session token of its own.

    A session is a child row of the gate the PIN belongs to, so revoking
    that gate also ends every device that signed in with its PIN.
    """
    wanted = hash_pin(event["id"], pin.strip())
    candidates = (
        supabase.table("gate_tokens")
        .select("*")
        .eq("event_id", event["id"])
        .is_("parent_id", "null")
        .is_("revoked_at", "null")
        .execute()
        .data
    )
    match = next(
        (c for c in candidates if c.get("pin_hash") and hmac.compare_digest(c["pin_hash"], wanted)),
        None,
    )
    if not match:
        raise GateAuthError(401, "invalid", "That PIN is not valid for this event.")
    check_gate_row(match, None, event, utcnow())
    _touch(supabase, match)

    token = new_token()
    child = (
        supabase.table("gate_tokens")
        .insert({
            "event_id": event["id"],
            "parent_id": match["id"],
            "label": match.get("label"),
            "token_hash": hash_token(token),
            "created_by": match.get("created_by"),
            "expires_at": match["expires_at"],
        })
        .execute()
        .data[0]
    )
    return {**child, "token": token}


# ===========================================================================
# Scan reconciliation
# ===========================================================================
@dataclass
class IncomingScan:
    client_scan_id: str
    scanned_at: datetime
    day_number: int = 1
    ticket_id: str | None = None      # set once the QR/code has been resolved
    gate_token_id: str | None = None
    gate_label: str | None = None
    device_id: str | None = None
    source: str = "offline_sync"
    # A typed booking code is resolved by the server, so the device cannot
    # know how many days the ticket is valid for. It sends its best guess of
    # the day and the planner clamps it into the ticket's range instead of
    # rejecting it.
    clamp_day: bool = False
    # Set by the caller when the code could not even be resolved to a ticket.
    problem: str | None = None        # forged | invalid | wrong_event
    problem_detail: str = ""


@dataclass
class Outcome:
    client_scan_id: str
    result: str                        # accepted | duplicate | blocked | forged | invalid | wrong_event
    ticket_id: str | None = None
    detail: str = ""
    kept_scanned_at: str | None = None


@dataclass
class Plan:
    outcomes: list[Outcome] = field(default_factory=list)
    new_scans: list[dict] = field(default_factory=list)
    swaps: list[dict] = field(default_factory=list)       # {"id", "patch"}
    conflicts: list[dict] = field(default_factory=list)
    fully_scanned_ticket_ids: set[str] = field(default_factory=set)


def _clock(moment: datetime) -> str:
    """A time a person at a gate can read at a glance."""
    return moment.astimezone(timezone.utc).strftime("%H:%M:%S UTC")


def _order_key(scanned_at: datetime, client_scan_id: str | None) -> tuple:
    # Earliest timestamp wins. The id is only a tiebreak so that two gates
    # syncing the same instant in either order reach the same verdict.
    return (scanned_at, client_scan_id or "")


def plan_scans(
    incoming: list[IncomingScan],
    *,
    event_id: str,
    event_end_at: datetime | None,
    tickets: dict[str, dict],
    valid_days: dict[str, int],
    existing: dict[tuple[str, int], dict],
) -> Plan:
    """Decide what every scan in a batch means. No I/O.

    ``existing`` maps (ticket_id, day) to the scan row already stored:
    ``{"id", "scanned_at"(datetime), "client_scan_id", "gate_label"}``.
    """
    plan = Plan()
    state: dict[tuple[str, int], dict] = {k: dict(v) for k, v in existing.items()}

    def conflict(s: IncomingScan, kind: str, detail: str, kept_id: str | None = None, *, ts=None, gate=None,
                 client_id=None, ticket_id=None) -> None:
        plan.conflicts.append({
            "event_id": event_id,
            "ticket_id": ticket_id if ticket_id is not None else s.ticket_id,
            "day_number": s.day_number,
            "kind": kind,
            "detail": detail,
            "kept_scan_id": kept_id,
            "client_scan_id": client_id if client_id is not None else s.client_scan_id,
            "scanned_at": (ts or s.scanned_at).isoformat(),
            "gate_token_id": s.gate_token_id if gate is None else None,
            "gate_label": gate if gate is not None else s.gate_label,
            "device_id": s.device_id,
        })

    # Oldest first, so within one batch the earliest scan of a ticket is
    # the one that is kept and later ones become its duplicates.
    for s in sorted(incoming, key=lambda x: _order_key(x.scanned_at, x.client_scan_id)):
        if s.problem:
            conflict(s, s.problem if s.problem in ("forged", "wrong_event") else "invalid", s.problem_detail)
            plan.outcomes.append(Outcome(s.client_scan_id, s.problem, s.ticket_id, s.problem_detail))
            continue

        ticket = tickets.get(s.ticket_id or "")
        if not ticket:
            conflict(s, "invalid", "Ticket not found")
            plan.outcomes.append(Outcome(s.client_scan_id, "invalid", s.ticket_id, "Ticket not found"))
            continue
        if ticket.get("event_id") != event_id:
            conflict(s, "wrong_event", "Ticket belongs to a different event")
            plan.outcomes.append(Outcome(s.client_scan_id, "wrong_event", ticket["id"], "Ticket is for a different event"))
            continue

        status = ticket.get("status")
        # 'expired' is set by the hourly job after the event ends; it only
        # means "blocked" if the scan itself happened after the event did.
        late = status == "expired" and event_end_at is not None and s.scanned_at > event_end_at
        if status in BLOCKED_STATUSES or late:
            reason = {
                "revoked": "Ticket was revoked and replaced after a theft report",
                "cancelled": "Ticket was cancelled",
                "theft_reported": "Ticket is frozen pending a theft report",
            }.get(status, "Ticket had expired")
            conflict(s, "blocked", reason)
            plan.outcomes.append(Outcome(s.client_scan_id, "blocked", ticket["id"], reason))
            continue

        days = valid_days.get(ticket.get("ticket_tier_id"), 1)
        if s.clamp_day:
            s.day_number = min(max(s.day_number, 1), days)
        if not 1 <= s.day_number <= days:
            detail = f"Ticket is not valid on day {s.day_number}"
            conflict(s, "invalid", detail)
            plan.outcomes.append(Outcome(s.client_scan_id, "invalid", ticket["id"], detail))
            continue

        key = (ticket["id"], s.day_number)
        current = state.get(key)

        if current is None:
            row_id = str(uuid.uuid4())
            plan.new_scans.append({
                "id": row_id,
                "ticket_id": ticket["id"],
                "event_id": event_id,
                "day_number": s.day_number,
                "scanned_at": s.scanned_at.isoformat(),
                "device_id": s.device_id,
                "gate_token_id": s.gate_token_id,
                "gate_label": s.gate_label,
                "source": s.source,
                "client_scan_id": s.client_scan_id,
            })
            state[key] = {
                "id": row_id, "scanned_at": s.scanned_at,
                "client_scan_id": s.client_scan_id, "gate_label": s.gate_label,
            }
            if s.day_number >= days:
                plan.fully_scanned_ticket_ids.add(ticket["id"])
            plan.outcomes.append(Outcome(s.client_scan_id, "accepted", ticket["id"]))
            continue

        # Already scanned for this day.
        if current.get("client_scan_id") == s.client_scan_id:
            plan.outcomes.append(Outcome(s.client_scan_id, "accepted", ticket["id"], "already recorded"))
            continue

        if _order_key(s.scanned_at, s.client_scan_id) < _order_key(current["scanned_at"], current.get("client_scan_id")):
            # The incoming scan happened FIRST (it was made offline and is
            # only now arriving). It takes over the stored scan; the scan
            # that had been recorded becomes the duplicate.
            conflict(
                s, "duplicate",
                f"Scanned earlier at {s.gate_label or 'another gate'} ({_clock(s.scanned_at)}); "
                "this later scan was recorded first.",
                kept_id=current["id"], ts=current["scanned_at"], gate=current.get("gate_label") or "another gate",
                client_id=current.get("client_scan_id"),
            )
            plan.swaps.append({"id": current["id"], "patch": {
                "scanned_at": s.scanned_at.isoformat(),
                "device_id": s.device_id,
                "gate_token_id": s.gate_token_id,
                "gate_label": s.gate_label,
                "source": s.source,
                "client_scan_id": s.client_scan_id,
            }})
            state[key] = {
                "id": current["id"], "scanned_at": s.scanned_at,
                "client_scan_id": s.client_scan_id, "gate_label": s.gate_label,
            }
            plan.outcomes.append(Outcome(
                s.client_scan_id, "accepted", ticket["id"], "earliest scan for this ticket",
            ))
        else:
            where = current.get("gate_label") or "another gate"
            detail = f"Already scanned at {where} ({_clock(current['scanned_at'])})"
            conflict(s, "duplicate", detail, kept_id=current["id"])
            plan.outcomes.append(Outcome(
                s.client_scan_id, "duplicate", ticket["id"], detail,
                kept_scanned_at=current["scanned_at"].isoformat(),
            ))

    return plan


# ---------------------------------------------------------------------------
# Applying a batch
# ---------------------------------------------------------------------------
_live_lock = threading.Lock()
_live_local: dict[str, int] = {}


def local_live_version(event_id: str) -> int:
    """Changes made through THIS process, readable for free (no Redis)."""
    return _live_local.get(event_id, 0)


def bump_live(event_id: str) -> None:
    """Tell dashboards watching this event that something changed.

    Two channels, because they cost differently. The in-process counter wakes
    every dashboard stream on this instance immediately and costs nothing.
    The Redis counter reaches streams on OTHER instances, which poll it
    slowly (see org_dashboard.STREAM_REDIS_POLL_SECONDS): a stream that read
    Redis every 2 seconds would burn ~1,800 commands an hour per open
    dashboard, against a free Upstash quota measured in thousands a day.
    """
    with _live_lock:
        _live_local[event_id] = _live_local.get(event_id, 0) + 1
    try:
        redis_client.incr(f"live:{event_id}:ver")
    except Exception as exc:  # noqa: BLE001
        logger.warning("live counter bump failed: %s", exc)


def _clamp(ts: datetime | None, event: dict, now: datetime) -> datetime:
    start = parse_ts(event.get("starts_at"))
    moment = ts or now
    if moment > now + FUTURE_SKEW:
        moment = now
    if start and moment < start - EARLY_ALLOWANCE:
        moment = start - EARLY_ALLOWANCE
    return moment


def _outcome_from_conflict(row: dict) -> Outcome:
    result = row["kind"] if row["kind"] in ("duplicate", "forged", "blocked", "wrong_event") else "invalid"
    return Outcome(row.get("client_scan_id") or "", result, row.get("ticket_id"), row.get("detail") or "")


_BOOKING_CODE = re.compile(r"[0-9a-fA-F]{6,64}")


def process_batch(supabase, event: dict, gate: dict, raw_scans: list[dict], *, source: str) -> list[dict]:
    """Verify, reconcile and store a batch of scans from one gate device.

    Every scan is re-verified here. The device's own verdict is a courtesy
    to the person at the door; this is the record.
    """
    now = utcnow()
    event_id = event["id"]
    end_at = event_end(event)
    results: dict[str, Outcome] = {}
    order: list[str] = []

    prepared: list[IncomingScan] = []
    for raw in raw_scans[:MAX_BATCH]:
        client_id = str(raw.get("client_scan_id") or "").strip()[:64]
        if not client_id:
            continue
        order.append(client_id)
        scanned_at = _clamp(parse_ts(raw.get("scanned_at")), event, now)
        try:
            day = int(raw.get("day_number") or 1)
        except (TypeError, ValueError):
            day = 1
        prepared.append(IncomingScan(
            client_scan_id=client_id,
            scanned_at=scanned_at,
            day_number=day,
            gate_token_id=gate.get("id"),
            gate_label=gate.get("label"),
            device_id=str(raw.get("device_id") or "")[:64] or None,
            source=source,
        ))
        prepared[-1]._raw = raw  # type: ignore[attr-defined]
        prepared[-1].clamp_day = bool(raw.get("code")) and not raw.get("payload")

    # 1. Replays: a scan this server has already seen gets its stored answer.
    ids = [p.client_scan_id for p in prepared]
    seen_scans = fetch_in(
        lambda c: supabase.table("ticket_scans").select("client_scan_id, ticket_id").in_("client_scan_id", c).execute().data,
        ids,
    )
    for row in seen_scans:
        results[row["client_scan_id"]] = Outcome(row["client_scan_id"], "accepted", row["ticket_id"], "already recorded")
    seen_conflicts = fetch_in(
        lambda c: supabase.table("scan_conflicts").select("*").in_("client_scan_id", c).execute().data,
        ids,
    )
    for row in seen_conflicts:
        results.setdefault(row["client_scan_id"], _outcome_from_conflict(row))

    fresh = [p for p in prepared if p.client_scan_id not in results]

    # 2. Resolve each code to a ticket, or to a reason it cannot be one.
    for p in fresh:
        raw = p._raw  # type: ignore[attr-defined]
        payload, code = raw.get("payload"), (raw.get("code") or "").strip()
        if payload:
            try:
                verified = qr_signing.verify(payload, check_window=False)
            except qr_signing.QRError as exc:
                p.problem = "forged" if exc.reason in ("bad_signature", "unknown_key") else "invalid"
                p.problem_detail = f"QR rejected: {exc.reason}"
                continue
            if verified.event_id != event_id:
                p.problem, p.problem_detail = "wrong_event", "QR was issued for a different event"
                continue
            ts = p.scanned_at.timestamp()
            if ts + qr_signing.CLOCK_SKEW_SECONDS < verified.not_before:
                p.problem, p.problem_detail = "invalid", "Scanned before the ticket became valid"
                continue
            if ts - qr_signing.CLOCK_SKEW_SECONDS > verified.not_after:
                p.problem, p.problem_detail = "invalid", "Scanned after the ticket expired"
                continue
            p.ticket_id = verified.ticket_id
        elif code:
            # A booking code is a hex prefix of the ticket's verify code. Anything
            # else is refused here rather than handed to LIKE, where "%" and "_"
            # are wildcards that would let a short guess match a real ticket.
            matches = (
                supabase.table("tickets").select("id")
                .eq("event_id", event_id).like("verify_code", f"{code.lower()}%").limit(2).execute().data
            ) if _BOOKING_CODE.fullmatch(code) else []
            if len(matches) == 1:
                p.ticket_id = matches[0]["id"]
            else:
                p.problem = "invalid"
                p.problem_detail = "That code matches more than one ticket" if matches else "No ticket with that code"
        else:
            p.problem, p.problem_detail = "invalid", "Nothing was scanned"

    # 3. Gather what the planner needs.
    ticket_ids = [p.ticket_id for p in fresh if p.ticket_id]
    tickets = {
        t["id"]: t for t in fetch_in(
            lambda c: supabase.table("tickets").select("id, event_id, ticket_tier_id, status").in_("id", c).execute().data,
            ticket_ids,
        )
    }
    tier_ids = {t["ticket_tier_id"] for t in tickets.values() if t.get("ticket_tier_id")}
    valid_days = {
        t["id"]: int(t.get("valid_days") or 1) for t in fetch_in(
            lambda c: supabase.table("ticket_tiers").select("id, valid_days").in_("id", c).execute().data,
            tier_ids,
        )
    }
    existing = {}
    for row in fetch_in(
        lambda c: supabase.table("ticket_scans")
        .select("id, ticket_id, day_number, scanned_at, client_scan_id, gate_label").in_("ticket_id", c).execute().data,
        list(tickets),
    ):
        existing[(row["ticket_id"], row["day_number"])] = {
            "id": row["id"], "scanned_at": parse_ts(row["scanned_at"]),
            "client_scan_id": row.get("client_scan_id"), "gate_label": row.get("gate_label"),
        }

    plan = plan_scans(
        fresh, event_id=event_id, event_end_at=end_at,
        tickets=tickets, valid_days=valid_days, existing=existing,
    )

    # 4. Write. Swaps first so a displaced scan's client id is free again
    #    before anything else could collide with it.
    for swap in plan.swaps:
        supabase.table("ticket_scans").update(swap["patch"]).eq("id", swap["id"]).execute()
    if plan.new_scans:
        supabase.table("ticket_scans").insert(plan.new_scans).execute()
    if plan.conflicts:
        supabase.table("scan_conflicts").insert(plan.conflicts).execute()
    if plan.fully_scanned_ticket_ids:
        for chunk in _chunk(list(plan.fully_scanned_ticket_ids)):
            supabase.table("tickets").update({"status": "scanned"}).in_("id", chunk).eq("status", "issued").execute()
    if plan.new_scans or plan.swaps or plan.conflicts:
        bump_live(event_id)

    for o in plan.outcomes:
        results[o.client_scan_id] = o

    return [
        {
            "client_scan_id": cid,
            "result": results[cid].result,
            "ticket_id": results[cid].ticket_id,
            "detail": results[cid].detail,
            "kept_scanned_at": results[cid].kept_scanned_at,
        }
        for cid in dict.fromkeys(order)
        if cid in results
    ]


def _chunk(items: list, size: int = 100):
    for i in range(0, len(items), size):
        yield items[i:i + size]


def process_batch_safely(supabase, event: dict, gate: dict, raw_scans: list[dict], *, source: str) -> list[dict]:
    """process_batch, tolerant of two devices syncing the same ticket at once.

    Both read "no scan yet" and both try to insert; the loser trips the
    UNIQUE (ticket_id, day_number) constraint. Running the batch again is
    the correct recovery: this time the winner's row exists, and the planner
    turns the loser into a duplicate (or a swap, if it was the earlier scan).
    """
    for attempt in range(3):
        try:
            return process_batch(supabase, event, gate, raw_scans, source=source)
        except Exception as exc:  # noqa: BLE001
            text = f"{exc}"
            if attempt < 2 and ("23505" in text or "duplicate key" in text.lower()):
                logger.info("scan batch raced another device, retrying (%s)", text[:120])
                continue
            raise
    return []


def blocked_ticket_ids(supabase, event_id: str) -> list[str]:
    """Tickets a scanner must refuse. Small, and cheap enough to return on
    every sync so a revocation reaches devices that were already loaded."""
    rows = (
        supabase.table("tickets").select("id").eq("event_id", event_id)
        .in_("status", sorted(BLOCKED_STATUSES)).execute().data
    )
    return [r["id"] for r in rows]
