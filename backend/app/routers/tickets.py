from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, HTTPException

from app.authz import require_capability
from app.core import qr_signing
from app.core.supabase_client import get_supabase
from app.deps import get_current_user
from app.schemas import TicketAssignCreate, TicketAssignmentRespond, TicketScanRequest
from app.services import ticket_refunds
from app.services.gate_scans import BLOCKED, QR_REASONS

router = APIRouter(prefix="/tickets", tags=["tickets"])

# Separate router so the wallet can live at /users/me/tickets rather than
# under the /tickets prefix.
wallet_router = APIRouter(tags=["tickets"])


@wallet_router.get("/users/me/tickets")
def my_tickets(current_user: dict = Depends(get_current_user)):
    """Every ticket the user currently holds, with the event and tier
    inlined so the wallet renders in a single request."""
    supabase = get_supabase()
    tickets = (
        supabase.table("tickets")
        .select("*")
        .eq("owner_id", current_user["id"])
        .order("created_at", desc=True)
        .execute()
    )
    if not tickets.data:
        return []

    event_ids = list({t["event_id"] for t in tickets.data if t.get("event_id")})
    tier_ids = list({t["ticket_tier_id"] for t in tickets.data if t.get("ticket_tier_id")})

    events_by_id = {}
    if event_ids:
        evs = supabase.table("events").select("*").in_("id", event_ids).execute()
        events_by_id = {e["id"]: e for e in evs.data}

    tiers_by_id = {}
    if tier_ids:
        ts = supabase.table("ticket_tiers").select("*").in_("id", tier_ids).execute()
        tiers_by_id = {t["id"]: t for t in ts.data}

    # Which days have already been scanned, so the wallet can show a
    # ticket as used without a second round trip per ticket.
    scans = (
        supabase.table("ticket_scans")
        .select("ticket_id")
        .in_("ticket_id", [t["id"] for t in tickets.data])
        .execute()
    )
    scanned = {s["ticket_id"] for s in scans.data}

    # What a cancelled ticket got back.
    refunds = (
        supabase.table("refunds")
        .select("ticket_id, amount, percent, status")
        .in_("ticket_id", [t["id"] for t in tickets.data])
        .execute()
    )
    refund_by_ticket = {r["ticket_id"]: r for r in refunds.data}

    # Ticket background art, per event, chosen by the organiser. Fetched
    # for the whole wallet in one query rather than per ticket.
    from app.routers.media import BUCKET as MEDIA_BUCKET
    ticket_bg_by_event: dict[str, str] = {}
    if event_ids:
        bgs = (
            supabase.table("event_media")
            .select("event_id, storage_path, placement")
            .in_("event_id", event_ids)
            .eq("status", "active")
            .in_("placement", ["ticket_bg", "cover"])
            .execute()
        )
        for m in bgs.data:
            # An explicit ticket_bg wins; the cover stands in otherwise,
            # so a ticket is never a blank rectangle.
            if m["placement"] == "ticket_bg" or m["event_id"] not in ticket_bg_by_event:
                url = supabase.storage.from_(MEDIA_BUCKET).get_public_url(m["storage_path"])
                if m["placement"] == "ticket_bg":
                    ticket_bg_by_event[m["event_id"]] = url
                else:
                    ticket_bg_by_event.setdefault(m["event_id"], url)

    out = []
    for t in tickets.data:
        ev = events_by_id.get(t.get("event_id")) or {}
        tier = tiers_by_id.get(t.get("ticket_tier_id")) or {}
        # The organizer decides when codes go live. Withholding the scan
        # secret until then is the whole point: released at purchase, a
        # ticket can be screenshotted and forwarded for days; released at
        # the door, that window is the length of the queue. The booking
        # code stays visible throughout so people can still identify
        # their own ticket.
        revealed = bool(ev.get("qr_revealed_at"))
        refund = refund_by_ticket.get(t["id"])
        out.append({
            "id": t["id"],
            # A cancelled ticket shows no scannable code.
            "verify_code": t.get("verify_code") if revealed and t.get("status") != "cancelled" else None,
            # Signed when shown, so every ticket -- including ones bought
            # before signing existed -- gets a code a gate can verify
            # offline. None when signing is not configured: the QR then
            # falls back to verify_code, checked online.
            "qr_payload": (
                qr_signing.sign_ticket(t, ev, tier.get("valid_days") or 1)
                if revealed and t.get("status") in ("issued", "scanned") else None
            ),
            "qr_revealed": revealed,
            "booking_code": (t.get("verify_code") or "")[:8].upper(),
            "status": "used" if t["id"] in scanned else t.get("status"),
            "price_paid": float(t.get("price_paid") or 0),
            "created_at": t.get("created_at"),
            "order_id": t.get("order_id"),
            "refund": (
                {"amount": float(refund.get("amount") or 0), "percent": refund.get("percent"), "status": refund.get("status")}
                if refund else None
            ),
            "event": {
                "id": ev.get("id"),
                "title": ev.get("title"),
                "category": ev.get("category"),
                "venue": ev.get("venue"),
                "start_date": ev.get("starts_at"),
                "state": ev.get("status"),
                "cover_image": None,
                "qr_revealed_at": ev.get("qr_revealed_at"),
                "gate_opened_at": ev.get("gate_opened_at"),
                "ticket_bg": ticket_bg_by_event.get(ev.get("id")),
                "refund_policy": ev.get("refund_policy"),
            },
            "tier": {
                "id": tier.get("id"),
                "name": tier.get("name"),
                "price": float(tier.get("price") or 0),
            },
        })
    return out


def _get_ticket_or_404(supabase, ticket_id: str) -> dict:
    result = supabase.table("tickets").select("*").eq("id", ticket_id).execute()
    if not result.data:
        raise HTTPException(status_code=404, detail="Ticket not found")
    return result.data[0]


@router.get("/{ticket_id}")
def get_ticket(ticket_id: str, current_user: dict = Depends(get_current_user)):
    supabase = get_supabase()
    ticket = _get_ticket_or_404(supabase, ticket_id)
    event = (
        supabase.table("events").select("org_group_id, qr_revealed_at").eq("id", ticket["event_id"]).execute()
    )
    ev = event.data[0] if event.data else {}

    is_holder = ticket["owner_id"] == current_user["id"]
    if not is_holder:
        org_group_id = ev.get("org_group_id")
        if not org_group_id:
            raise HTTPException(status_code=403, detail="Not your ticket")
        require_capability(current_user, org_group_id, "attendees.view", "scanner.use", "checkin.assist")

    # The scan secret follows the wallet's rule: the holder gets it once
    # the organizer reveals codes, and nobody else gets it at all.
    code = ticket.get("verify_code") or ""
    return {
        **ticket,
        "verify_code": code if is_holder and ev.get("qr_revealed_at") and ticket.get("status") != "cancelled" else None,
        "booking_code": code[:8].upper(),
    }


@router.get("/{ticket_id}/cancel-quote")
def cancel_quote(ticket_id: str, current_user: dict = Depends(get_current_user)):
    """What cancelling this ticket now would refund, or why it can't be cancelled."""
    return ticket_refunds.quote(get_supabase(), ticket_id, current_user)


@router.post("/{ticket_id}/cancel")
def cancel_ticket(ticket_id: str, body: dict = Body(default={}), current_user: dict = Depends(get_current_user)):
    """Cancel the buyer's own ticket and refund it under the event's policy.
    expected_amount, when sent, is the refund the buyer saw and confirmed."""
    return ticket_refunds.cancel(get_supabase(), ticket_id, current_user, (body or {}).get("expected_amount"))


@router.post("/scan")
def scan_ticket(body: TicketScanRequest, current_user: dict = Depends(get_current_user)):
    supabase = get_supabase()

    code = (body.verify_code or "").strip()
    if not code:
        raise HTTPException(status_code=422, detail="No ticket code supplied")

    # A QR carries the full 32-character verify_code, but the wallet
    # *shows* the holder a booking code -- its first 8 characters,
    # uppercased. Gate staff read that off the screen and type it, so an
    # exact match alone made manual entry impossible while scanning
    # worked perfectly.
    if qr_signing.is_signed(code):
        # Signed QR (F1.…): the signature proves the ticket id.
        try:
            payload = qr_signing.verify(code)
        except qr_signing.QrError as e:
            status = 409 if e.reason in ("not_yet_valid", "expired") else 404
            raise HTTPException(status_code=status, detail=QR_REASONS[e.reason])
        ticket_result = supabase.table("tickets").select("*").eq("id", payload.ticket_id).execute()
    else:
        ticket_result = supabase.table("tickets").select("*").eq("verify_code", code).execute()

    if not ticket_result.data and len(code) >= 6 and not qr_signing.is_signed(code):
        prefix = code.lower()
        ticket_result = (
            supabase.table("tickets").select("*").ilike("verify_code", f"{prefix}%").execute()
        )
        # A prefix is not guaranteed unique. Admitting the first of
        # several matches would be admitting an arbitrary person, so
        # ambiguity is an error rather than a guess.
        if len(ticket_result.data) > 1:
            raise HTTPException(
                status_code=409,
                detail="That code matches more than one ticket. Scan the QR code instead.",
            )

    if not ticket_result.data:
        raise HTTPException(status_code=404, detail="Invalid ticket code")
    ticket = ticket_result.data[0]

    event_result = (
        supabase.table("events")
        .select("org_group_id, gate_opened_at, title")
        .eq("id", ticket["event_id"])
        .execute()
    )
    if not event_result.data:
        raise HTTPException(status_code=404, detail="Event not found")
    event = event_result.data[0]
    org_group_id = event["org_group_id"]

    require_capability(current_user, org_group_id, "scanner.use")

    # Refuse scans before the organizer opens the gate. Without this the
    # gate switch is decorative: a scanner left running would admit
    # people hours early and burn their single-use ticket.
    if not event.get("gate_opened_at"):
        raise HTTPException(
            status_code=409,
            detail="The gate is closed. Open it from the event's gate controls before scanning.",
        )

    # Every state that must not open the gate, with the reason the
    # person at the door needs. Checking only "expired" meant a ticket
    # revoked after a theft report still admitted whoever held the old
    # QR -- which defeats the entire point of reissuing it.
    if ticket["status"] in BLOCKED:
        raise HTTPException(status_code=409, detail=BLOCKED[ticket["status"]])

    already_scanned_today = (
        supabase.table("ticket_scans")
        .select("id")
        .eq("ticket_id", ticket["id"])
        .eq("day_number", body.day_number)
        .execute()
    )
    if already_scanned_today.data:
        raise HTTPException(status_code=409, detail="Ticket already scanned for this day")

    tier_result = (
        supabase.table("ticket_tiers")
        .select("valid_days")
        .eq("id", ticket["ticket_tier_id"])
        .execute()
    )
    valid_days = tier_result.data[0]["valid_days"] if tier_result.data else 1

    if body.day_number < 1 or body.day_number > valid_days:
        raise HTTPException(status_code=400, detail=f"This ticket is not valid on day {body.day_number}")

    scan_inserted = (
        supabase.table("ticket_scans")
        .insert(
            {
                "ticket_id": ticket["id"],
                "day_number": body.day_number,
                "scanned_at": datetime.now(timezone.utc).isoformat(),
            }
        )
        .execute()
    )

    if body.day_number >= valid_days:
        update_result = (
            supabase.table("tickets")
            .update({"status": "scanned"})
            .eq("id", ticket["id"])
            .execute()
        )
        ticket = update_result.data[0]

    return {"ticket": ticket, "scan": scan_inserted.data[0]}


@router.post("/{ticket_id}/assign")
def assign_ticket(ticket_id: str, body: TicketAssignCreate, current_user: dict = Depends(get_current_user)):
    supabase = get_supabase()
    ticket = _get_ticket_or_404(supabase, ticket_id)

    if ticket["owner_id"] != current_user["id"]:
        raise HTTPException(status_code=403, detail="Only the ticket owner can gift/assign it")
    if ticket["status"] != "issued":
        raise HTTPException(status_code=409, detail="Only an unscanned, unexpired ticket can be assigned")

    recipient_membership = (
        supabase.table("user_group_members")
        .select("status")
        .eq("group_id", body.group_id)
        .eq("user_id", body.recipient_id)
        .execute()
    )
    if not recipient_membership.data or recipient_membership.data[0]["status"] != "accepted":
        raise HTTPException(status_code=422, detail="Recipient is not an accepted member of that group")

    inserted = (
        supabase.table("ticket_assignments")
        .insert(
            {
                "ticket_id": ticket_id,
                "group_id": body.group_id,
                "recipient_id": body.recipient_id,
                "status": "pending",
            }
        )
        .execute()
    )
    return inserted.data[0]


@router.post("/assignments/{assignment_id}/respond")
def respond_to_assignment(
    assignment_id: str, body: TicketAssignmentRespond, current_user: dict = Depends(get_current_user)
):
    supabase = get_supabase()
    assignment_result = (
        supabase.table("ticket_assignments").select("*").eq("id", assignment_id).execute()
    )
    if not assignment_result.data:
        raise HTTPException(status_code=404, detail="Assignment not found")
    assignment = assignment_result.data[0]

    if assignment["recipient_id"] != current_user["id"]:
        raise HTTPException(status_code=403, detail="Only the recipient can respond to this assignment")
    if assignment["status"] != "pending":
        raise HTTPException(status_code=409, detail="Assignment already responded to")

    now = datetime.now(timezone.utc).isoformat()

    if body.accept:
        # Only a ticket still valid moves: one cancelled (or frozen by a
        # theft report) while the offer was open stays where it is.
        moved = (
            supabase.table("tickets").update({"owner_id": current_user["id"]})
            .eq("id", assignment["ticket_id"]).eq("status", "issued").execute().data
        )
        if not moved:
            supabase.table("ticket_assignments").update({"status": "revoked", "responded_at": now}).eq(
                "id", assignment_id
            ).execute()
            raise HTTPException(status_code=409, detail="This ticket is no longer available.")
        new_status = "accepted"
    else:
        # The DB's status CHECK constraint (§9/§31) has no literal "declined"
        # value -- 'skipped_ineligible' is the closest fit for "recipient did
        # not take this ticket".
        new_status = "skipped_ineligible"

    updated = (
        supabase.table("ticket_assignments")
        .update({"status": new_status, "responded_at": now})
        .eq("id", assignment_id)
        .execute()
    )
    return updated.data[0]
