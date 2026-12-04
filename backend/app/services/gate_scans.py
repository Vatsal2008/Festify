"""Gate scanning shared by the online scanner and offline sync.

Offline devices verify QR signatures locally and queue what they saw.
On sync each scan is recorded once (its client_scan_id is unique), and
one admission per ticket per day is a database rule (ticket_scans
UNIQUE (ticket_id, day_number)). When two devices admitted the same
ticket while offline, the earliest scan wins; the later one is recorded
as a duplicate -- an alert, since two people got in on one ticket.
"""
import hashlib
from datetime import datetime, timezone

from postgrest.exceptions import APIError

from app.core import qr_signing

BLOCKED = {
    "expired": "This ticket has expired.",
    "cancelled": "This ticket was cancelled.",
    "revoked": "This ticket was revoked and replaced after a theft report. Ask for the current ticket.",
    "theft_reported": "This ticket is frozen while a theft report is reviewed.",
}
QR_REASONS = {
    "malformed": "Not a Festify ticket code.",
    "unknown_key": "Signed with a key this gate does not know.",
    "bad_signature": "The code has been altered.",
    "not_yet_valid": "This ticket is not valid yet.",
    "expired": "This ticket's validity window has passed.",
}
PAGE = 1000  # PostgREST's default max rows per response


def hash_token(token: str) -> str:
    return hashlib.sha256(token.encode()).hexdigest()


def legacy_hash(code: str) -> str:
    """What the manifest stores for a plain (unsigned) QR code: 128 bits
    of SHA-256, so a leaked manifest does not reveal admissible codes."""
    return qr_signing.b64e(hashlib.sha256(code.strip().encode()).digest()[:16])


def _ts(value) -> float:
    return datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp()


def _all(query_factory) -> list[dict]:
    """Every row, a page at a time: a large event has more tickets than
    one PostgREST response returns."""
    rows, start = [], 0
    while True:
        page = query_factory().range(start, start + PAGE - 1).execute().data or []
        rows += page
        if len(page) < PAGE:
            return rows
        start += PAGE


def resolve(supabase, event_id: str, code: str, at: float | None = None) -> tuple[dict | None, str | None]:
    """(ticket, None) or (None, reason)."""
    code = (code or "").strip()
    if not code:
        return None, "No ticket code."
    if qr_signing.is_signed(code):
        try:
            payload = qr_signing.verify(code, at)
        except qr_signing.QrError as e:
            return None, QR_REASONS[e.reason]
        if payload.event_id != event_id:
            return None, "This ticket is for a different event."
        rows = supabase.table("tickets").select("*").eq("id", payload.ticket_id).execute().data
    else:
        rows = supabase.table("tickets").select("*").eq("verify_code", code).execute().data
    if not rows:
        return None, "Unknown ticket."
    if rows[0].get("event_id") != event_id:
        return None, "This ticket is for a different event."
    return rows[0], None


def _valid_days(supabase, ticket: dict) -> int:
    rows = supabase.table("ticket_tiers").select("valid_days").eq("id", ticket.get("ticket_tier_id")).execute().data
    return (rows[0].get("valid_days") or 1) if rows else 1


def _admit(supabase, ticket: dict, scan: dict, valid_days: int) -> tuple[str, str | None, str | None]:
    """(outcome, reason, duplicate_of) after trying to take the ticket's
    one admission for that day."""
    row = {
        "ticket_id": ticket["id"],
        "day_number": scan["day_number"],
        "scanned_at": scan["scanned_at"],
        "device_id": scan.get("device_id"),
        "gate_id": scan.get("gate_id"),
        "client_scan_id": scan["client_scan_id"],
    }
    try:
        supabase.table("ticket_scans").insert(row).execute()
    except APIError as e:
        if getattr(e, "code", None) != "23505":
            raise
        existing = (
            supabase.table("ticket_scans").select("scanned_at, client_scan_id")
            .eq("ticket_id", ticket["id"]).eq("day_number", scan["day_number"]).execute().data
        )
        holder = existing[0] if existing else {}
        if holder.get("client_scan_id") == scan["client_scan_id"]:
            pass  # our own earlier attempt (a retried batch): already admitted
        else:
            # Earliest wins. A single conditional UPDATE, so two late
            # syncs cannot both claim the slot.
            won = (
                supabase.table("ticket_scans")
                .update({k: row[k] for k in ("scanned_at", "device_id", "gate_id", "client_scan_id")})
                .eq("ticket_id", ticket["id"]).eq("day_number", scan["day_number"])
                .gt("scanned_at", scan["scanned_at"])
                .execute().data
            )
            if not won:
                return "duplicate", "Already admitted on this ticket today.", holder.get("client_scan_id")
            if holder.get("client_scan_id"):
                supabase.table("gate_scan_log").update({
                    "outcome": "duplicate",
                    "reason": "Admitted again earlier on another device.",
                    "duplicate_of": scan["client_scan_id"],
                }).eq("client_scan_id", holder["client_scan_id"]).execute()

    if scan["day_number"] >= valid_days and ticket.get("status") != "scanned":
        supabase.table("tickets").update({"status": "scanned"}).eq("id", ticket["id"]).execute()
    return "admitted", None, None


def record(supabase, event: dict, scan: dict, actor: dict) -> dict:
    """Record one scan a device reports. Idempotent on client_scan_id."""
    done = supabase.table("gate_scan_log").select("*").eq("client_scan_id", scan["client_scan_id"]).execute().data
    if done:
        return {**_result(done[0]), "replayed": True}

    ticket, reason = resolve(supabase, event["id"], scan.get("code"), _ts(scan["scanned_at"]))
    outcome, duplicate_of = "invalid", None
    if ticket:
        valid_days = _valid_days(supabase, ticket)
        if ticket.get("status") in BLOCKED:
            outcome, reason = "blocked", BLOCKED[ticket["status"]]
        elif not 1 <= scan["day_number"] <= valid_days:
            outcome, reason = "invalid", f"This ticket is not valid on day {scan['day_number']}."
        else:
            outcome, reason, duplicate_of = _admit(supabase, ticket, scan, valid_days)

    log = {
        "event_id": event["id"],
        "client_scan_id": scan["client_scan_id"],
        "ticket_id": ticket["id"] if ticket else None,
        "day_number": scan["day_number"],
        "scanned_at": scan["scanned_at"],
        "device_id": scan.get("device_id"),
        "gate_id": scan.get("gate_id"),
        "gate_token_id": actor.get("token_id"),
        "user_id": actor.get("user_id"),
        "outcome": outcome,
        "reason": reason,
        "duplicate_of": duplicate_of,
    }
    try:
        stored = supabase.table("gate_scan_log").insert(log).execute().data[0]
    except APIError as e:
        if getattr(e, "code", None) != "23505":
            raise
        # The same batch arrived twice at once; the other request won.
        stored = supabase.table("gate_scan_log").select("*").eq("client_scan_id", scan["client_scan_id"]).execute().data[0]
        return {**_result(stored), "replayed": True}
    return _result(stored)


def _result(row: dict) -> dict:
    return {
        "client_scan_id": row["client_scan_id"],
        "outcome": row["outcome"],
        "reason": row.get("reason"),
        "ticket_id": row.get("ticket_id"),
        "duplicate_of": row.get("duplicate_of"),
    }


def manifest(supabase, event: dict, include_legacy: bool = True) -> dict:
    """What a device caches to verify offline. No names, no emails."""
    tiers = supabase.table("ticket_tiers").select("id, name, valid_days").eq("event_id", event["id"]).execute().data or []
    tickets = _all(lambda: (
        supabase.table("tickets").select("id, ticket_tier_id, status, verify_code")
        .eq("event_id", event["id"]).order("id")
    ))
    ids = [t["id"] for t in tickets]
    scanned = []
    for i in range(0, len(ids), 200):
        scanned += supabase.table("ticket_scans").select("ticket_id, day_number").in_("ticket_id", ids[i:i + 200]).execute().data or []

    out = {
        "event": {
            "id": event["id"],
            "title": event.get("title"),
            "starts_at": event.get("starts_at"),
            "ends_at": event.get("ends_at"),
            "gate_open": bool(event.get("gate_opened_at")),
        },
        "tiers": {t["id"]: {"name": t.get("name"), "valid_days": t.get("valid_days") or 1} for t in tiers},
        "blocked": {t["id"]: BLOCKED[t["status"]] for t in tickets if t.get("status") in BLOCKED},
        "scanned": [[s["ticket_id"], s["day_number"]] for s in scanned],
        "keys": [{"kid": k, "alg": "Ed25519", "public_key": qr_signing.b64e(v)} for k, v in qr_signing.public_keys().items()],
        "ticket_count": len(tickets),
        "generated_at": datetime.now(timezone.utc).isoformat(),
    }
    if include_legacy:
        out["legacy"] = {
            legacy_hash(t["verify_code"]): [t["id"], t.get("ticket_tier_id")]
            for t in tickets if t.get("verify_code")
        }
    return out


def alerts(supabase, event_id: str, since: str | None = None, limit: int = 50) -> list[dict]:
    query = (
        supabase.table("gate_scan_log")
        .select("client_scan_id, ticket_id, day_number, scanned_at, received_at, device_id, gate_id, outcome, reason, duplicate_of")
        .eq("event_id", event_id)
        .in_("outcome", ["duplicate", "invalid", "blocked"])
    )
    if since:
        query = query.gt("received_at", since)
    return query.order("received_at", desc=True).limit(limit).execute().data or []
