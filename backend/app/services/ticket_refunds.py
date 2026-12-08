"""A buyer cancelling their own ticket, with an automatic Razorpay refund.

The refund is the event's refund policy at the moment of cancelling
(refund_policy.percent_at) applied to what this ticket cost. The money goes
back to the payment it was bought with, so only the person who paid, and
still holds the ticket, may cancel; a gifted ticket cannot be cancelled by
its new holder.

Order of work, so that no race or failure can refund twice, refund a
ticket that stays valid, or lose a refund without a person hearing of it:
  1. A refunds row is inserted. Its UNIQUE ticket_id is the lock.
  2. The ticket is cancelled, only if it is still 'issued' and still the
     buyer's. A theft report or an accepted gift that got there first wins,
     and nothing is refunded. Those flows are conditional on 'issued' too,
     so once cancelled they leave the ticket alone.
  3. Razorpay is asked for the refund (skipped when nothing is due).
     - Refused (BadRequestError, or the connection never opened): nothing
       was refunded, so the ticket is restored and the row removed.
     - Accepted: the row records the refund; the refund.* webhook settles
       it later.
     - No clear answer: Razorpay is asked once which refunds exist on the
       payment. Found by our note, it is recorded as accepted. Otherwise the
       row is marked failed and a support ticket opened for a person to
       check the dashboard.
  4. Everything after that is bookkeeping that must not undo a cancel that
     already happened: pending gift offers are withdrawn, a group the buyer
     leads loses the seat, the organizer's simulated payout is reversed.

Payout reversal invariant: the organizer's org_payouts carry a reversal for
a refund exactly while it is 'pending' or 'processed'; settle_from_webhook
adds or compensates one when a refund moves into or out of those.

orders.status is left 'paid': a payment refunded in part is still a
captured payment, and sync_order would re-issue tickets for any order that
is not 'paid'.
"""
import logging
from datetime import datetime, timezone
from decimal import ROUND_HALF_UP, Decimal

import razorpay.errors
import requests
from fastapi import HTTPException
from postgrest.exceptions import APIError

from app.core import cache
from app.core.razorpay_client import get_razorpay
from app.services import refund_policy
from app.services.notifications import notify

logger = logging.getLogger(__name__)

# Event states a ticket can still be cancelled in. A cancelled event is
# refunded in full by the organizer flow, not here.
CANCELLABLE_EVENT_STATUSES = {"live", "early_access", "on_sale", "sold_out", "postponed"}
# Refunds that count against what the order paid, and that carry a payout
# reversal.
COUNTED_REFUND_STATUSES = ["pending", "processed"]
# The SDK sets no timeout of its own.
RAZORPAY_TIMEOUT_SECONDS = 15


def _parse(ts) -> datetime | None:
    if not ts:
        return None
    try:
        dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
    except ValueError:
        return None
    return dt if dt.tzinfo else dt.replace(tzinfo=timezone.utc)


def _refuse(detail: str):
    raise HTTPException(status_code=409, detail=detail)


def _rupees(amount) -> str:
    return f"₹{Decimal(str(amount)):,.2f}"


def _one(supabase, table: str, row_id) -> dict | None:
    if not row_id:
        return None
    rows = supabase.table(table).select("*").eq("id", row_id).execute().data
    return rows[0] if rows else None


def _quietly(what: str, fn) -> None:
    """Bookkeeping after the cancel happened: log a failure, never raise it."""
    try:
        fn()
    except Exception:
        logger.exception("ticket cancel: %s failed", what)


def assess(supabase, ticket_id: str, user: dict) -> dict:
    """Everything a cancel needs, after every check. Raises 404/403, or
    409 with a sentence the buyer can read, when it cannot be cancelled."""
    ticket = _one(supabase, "tickets", ticket_id)
    if not ticket:
        raise HTTPException(status_code=404, detail="Ticket not found")
    if ticket.get("owner_id") != user["id"]:
        raise HTTPException(status_code=403, detail="That is not your ticket.")

    order = _one(supabase, "orders", ticket.get("order_id"))
    if not order or order.get("buyer_id") != user["id"]:
        _refuse("This ticket was passed on to you, so it can't be cancelled here: "
                "a refund always goes back to whoever paid for it.")

    status = ticket.get("status")
    if status in ("scanned", "used"):
        _refuse("This ticket has already been used.")
    if status == "cancelled":
        _refuse("This ticket is already cancelled.")
    if status == "theft_reported":
        _refuse("This ticket is under a theft report, so it can't be cancelled until that is settled.")
    if status != "issued":
        _refuse(f"This ticket is {status}, so it can't be cancelled.")
    scans = supabase.table("ticket_scans").select("ticket_id").eq("ticket_id", ticket_id).execute().data
    if scans:
        _refuse("This ticket has already been used.")

    event = _one(supabase, "events", ticket.get("event_id")) or {}
    if event.get("status") == "cancelled":
        _refuse("The organizer cancelled this event. Its full refund is handled separately.")
    if event.get("status") not in CANCELLABLE_EVENT_STATUSES:
        _refuse("Tickets for this event can no longer be cancelled.")
    starts = _parse(event.get("starts_at"))
    now = datetime.now(timezone.utc)
    if not starts or starts <= now:
        _refuse("This event has already started.")
    # Once codes are out a ticket can be screenshotted, and an offline gate
    # would still admit it after a cancel.
    if event.get("qr_revealed_at") or event.get("gate_opened_at"):
        _refuse("Entry codes for this event are already out, so tickets can no longer be cancelled.")

    held = (
        supabase.table("ticket_assignments").select("status")
        .eq("ticket_id", ticket_id).eq("status", "accepted").execute().data
    )
    if held:
        _refuse("Someone in your group is using this ticket, so it can't be cancelled.")

    policy = event.get("refund_policy")
    percent = refund_policy.percent_at(policy, (starts - now).total_seconds() / 3600)
    price = max(Decimal(str(ticket.get("price_paid") or 0)), Decimal(0))
    amount = (price * percent / 100).quantize(Decimal("0.01"), rounding=ROUND_HALF_UP)

    # Why nothing comes back, so the buyer is told the right thing.
    zero_reason = None
    if price == 0:
        zero_reason = "free"
    elif percent == 0:
        zero_reason = "no_refunds" if not (policy or refund_policy.default_policy()).get("tiers") else "too_late"

    if amount > 0:
        if order.get("status") != "paid" or not order.get("razorpay_payment_id"):
            _refuse("This ticket's payment can't be refunded automatically. Please contact support.")
        # Never more than the order paid, whatever else was refunded on it.
        earlier = (
            supabase.table("refunds").select("amount")
            .eq("order_id", order["id"]).in_("status", COUNTED_REFUND_STATUSES).execute().data
        ) or []
        refunded = sum(Decimal(str(r.get("amount") or 0)) for r in earlier)
        paid = Decimal(str(order.get("total_amount") or 0))
        amount = max(min(amount, paid - refunded), Decimal(0))
        if amount == 0:
            zero_reason = "already_refunded"

    return {
        "ticket": ticket, "order": order, "event": event,
        "percent": percent, "amount": amount, "price": price, "zero_reason": zero_reason,
    }


def quote(supabase, ticket_id: str, user: dict) -> dict:
    """What cancelling now would give back, or why it can't be done."""
    try:
        ctx = assess(supabase, ticket_id, user)
    except HTTPException as e:
        if e.status_code != 409:
            raise
        return {"can_cancel": False, "reason": e.detail, "percent": 0, "amount": 0}
    return {
        "can_cancel": True,
        "reason": None,
        "percent": ctx["percent"],
        "amount": float(ctx["amount"]),
        "price_paid": float(ctx["price"]),
        "zero_reason": ctx["zero_reason"],
    }


class _Refused(Exception):
    """Razorpay certainly created no refund."""


def _ask_razorpay(order: dict, row: dict, amount: Decimal) -> dict | None:
    """The Razorpay refund, or None when the answer was unclear."""
    try:
        return get_razorpay().payment.refund(
            order["razorpay_payment_id"],
            {
                "amount": int(amount * 100),  # paise; amount already has 2 decimals
                "speed": "normal",
                "notes": {"festify_refund_id": row["id"], "ticket_id": row["ticket_id"]},
            },
            timeout=RAZORPAY_TIMEOUT_SECONDS,
        )
    except (razorpay.errors.BadRequestError, requests.ConnectTimeout) as e:
        logger.warning("refund refused for refund row %s: %s", row["id"], e)
        raise _Refused() from e
    except (razorpay.errors.GatewayError, razorpay.errors.ServerError, requests.RequestException):
        logger.exception("refund outcome unknown for refund row %s; looking it up", row["id"])
        return None


def _find_refund(order: dict, row: dict) -> dict | None:
    """Our refund on the payment, by its note, if Razorpay has one."""
    try:
        found = get_razorpay().payment.fetch_multiple_refund(
            order["razorpay_payment_id"], {"count": 100}, timeout=RAZORPAY_TIMEOUT_SECONDS,
        )
    except Exception:
        logger.exception("could not list refunds for refund row %s", row["id"])
        return None
    for item in (found or {}).get("items", []):
        if (item.get("notes") or {}).get("festify_refund_id") == row["id"]:
            return item
    return None


def _reverse_payout(supabase, row: dict, org_group_id, sign: int) -> None:
    """sign -1: the organizer does not get money that went back to the buyer.
    sign +1: it does after all (the refund failed)."""
    if not org_group_id:
        return
    amount = float(row.get("amount") or 0) * sign
    supabase.table("org_payouts").insert({
        "org_group_id": org_group_id,
        "order_id": row.get("order_id"),
        "gross_amount": amount,
        "platform_fee": 0,
        "net_amount": amount,
    }).execute()


def _open_support_ticket(supabase, row: dict) -> None:
    """A super admin sees it under Support. While open it also holds the
    event back from the retention purge (it is related to the order)."""
    supabase.table("support_tickets").insert({
        "raised_by": row.get("user_id"),
        "category": "other",
        "related_id": row.get("order_id"),
        "routed_to": "super_admin",
        "status": "open",
    }).execute()


def _release_group_seat(supabase, user_id: str, event_id: str) -> None:
    """A group the buyer leads for this event has one ticket fewer to share."""
    groups = (
        supabase.table("user_groups").select("id, size, deleted_at")
        .eq("owner_id", user_id).eq("event_id", event_id).execute().data
    ) or []
    for g in groups:
        if g.get("deleted_at") or not g.get("size"):
            continue
        supabase.table("user_groups").update({"size": g["size"] - 1}).eq("id", g["id"]).execute()


def cancel(supabase, ticket_id: str, user: dict, expected_amount=None) -> dict:
    ctx = assess(supabase, ticket_id, user)
    ticket, order, event, amount = ctx["ticket"], ctx["order"], ctx["event"], ctx["amount"]
    due = amount > 0

    # The buyer confirmed a figure; never refund a different one silently.
    if expected_amount is not None and abs(Decimal(str(expected_amount)) - amount) >= Decimal("0.01"):
        _refuse(f"Your refund is now {_rupees(amount)}, because a refund window has just closed. "
                "Check the new amount and confirm again.")

    try:
        row = supabase.table("refunds").insert({
            "ticket_id": ticket_id,
            "order_id": order["id"],
            "event_id": ticket.get("event_id"),
            "user_id": user["id"],
            "percent": ctx["percent"],
            "amount": float(amount),
            "status": "pending" if due else "not_due",
            "razorpay_payment_id": order.get("razorpay_payment_id") if due else None,
        }).execute().data[0]
    except APIError as e:
        if e.code == "23505":
            _refuse("This ticket is already being cancelled.")
        raise

    flipped = (
        supabase.table("tickets").update({"status": "cancelled"})
        .eq("id", ticket_id).eq("owner_id", user["id"]).eq("status", "issued").execute().data
    )
    if not flipped:
        supabase.table("refunds").delete().eq("id", row["id"]).execute()
        _refuse("This ticket changed while it was being cancelled. Refresh and try again.")

    refund_status = row["status"]
    if due:
        try:
            rz = _ask_razorpay(order, row, amount)
        except _Refused:
            supabase.table("tickets").update({"status": "issued"}).eq("id", ticket_id).eq("status", "cancelled").execute()
            supabase.table("refunds").delete().eq("id", row["id"]).execute()
            raise HTTPException(
                status_code=502,
                detail="We couldn't start your refund, so your ticket is still valid. Please try again later.",
            )
        if rz is None:
            rz = _find_refund(order, row)
        if rz:
            refund_status = "processed" if rz.get("status") == "processed" else "pending"
            # Conditional: a webhook that already settled the row wins.
            _quietly("recording the refund", lambda: supabase.table("refunds").update(
                {"razorpay_refund_id": rz.get("id"), "status": refund_status}
            ).eq("id", row["id"]).eq("status", "pending").execute())
            _quietly("reversing the payout", lambda: _reverse_payout(supabase, row, event.get("org_group_id"), -1))
        else:
            refund_status = "failed"
            _quietly("marking the refund failed", lambda: supabase.table("refunds").update({
                "status": "failed",
                "failure_reason": "Razorpay gave no clear answer and has no refund on record; check the dashboard.",
                "processed_at": datetime.now(timezone.utc).isoformat(),
            }).eq("id", row["id"]).eq("status", "pending").execute())
            _quietly("opening a support ticket", lambda: _open_support_ticket(supabase, row))

    # A gift offer on a cancelled ticket must not be acceptable later.
    _quietly("withdrawing gift offers", lambda: supabase.table("ticket_assignments").update(
        {"status": "revoked"}).eq("ticket_id", ticket_id).eq("status", "pending").execute())
    _quietly("releasing the group seat", lambda: _release_group_seat(supabase, user["id"], ticket.get("event_id")))
    _quietly("writing the audit log", lambda: supabase.table("audit_log").insert({
        "actor_id": user["id"], "action_type": "ticket.cancelled", "target_type": "ticket",
        "target_id": ticket_id,
        "metadata": {"refund_id": row["id"], "percent": ctx["percent"], "amount": float(amount)},
    }).execute())

    cache.invalidate()  # the freed seat shows on the public list
    _notify_cancelled(user["id"], event, amount, ctx["percent"], refund_status)

    return {
        "ticket_id": ticket_id,
        "status": "cancelled",
        "refund": {"amount": float(amount), "percent": ctx["percent"], "status": refund_status},
    }


def _notify_cancelled(user_id: str, event: dict, amount: Decimal, percent: int, status: str) -> None:
    title = event.get("title") or "your event"
    if status == "failed":
        body = (f"Your refund of {_rupees(amount)} didn't start automatically. "
                "Our team has been told and will sort it out. You don't need to do anything.")
    elif amount > 0:
        body = (f"{_rupees(amount)} ({percent}%) is on its way back to the payment you used. "
                "Banks usually take 5–7 working days.")
    else:
        body = "No refund was due for this ticket."
    notify(
        user_id=user_id,
        type_key="ticket_cancelled",
        title=f"Ticket cancelled for {title}",
        body=body,
        link="/me/tickets",
        email_subject=f"Your ticket for {title} is cancelled",
        email_body=f"Your ticket for {title} is cancelled.\n\n{body}",
    )


def settle_from_webhook(supabase, event_name: str, entity: dict) -> None:
    """refund.processed / refund.failed from Razorpay: record the outcome.

    Matched by the Razorpay refund id, or by the festify_refund_id note for
    a refund whose creation response never arrived."""
    if event_name not in ("refund.processed", "refund.failed"):
        return
    entity = entity or {}
    rows = []
    if entity.get("id"):
        rows = supabase.table("refunds").select("*").eq("razorpay_refund_id", entity["id"]).execute().data
    if not rows:
        ours = (entity.get("notes") or {}).get("festify_refund_id")
        rows = supabase.table("refunds").select("*").eq("id", ours).execute().data if ours else []
    if not rows:
        return  # not one of ours, e.g. a refund made in the dashboard
    row = rows[0]
    failed = event_name == "refund.failed"
    before = row["status"]
    # processed is final; a failure can only follow 'pending'. A refund we
    # had marked failed for want of an answer can still turn out processed.
    if before in ("processed", "not_due") or (failed and before != "pending"):
        return
    if before == "failed" and row.get("razorpay_refund_id"):
        return  # Razorpay itself failed it; that is final

    now = datetime.now(timezone.utc).isoformat()
    supabase.table("refunds").update({
        "razorpay_refund_id": entity.get("id") or row.get("razorpay_refund_id"),
        "status": "failed" if failed else "processed",
        "failure_reason": (entity.get("error_description") or "Refund failed at Razorpay") if failed else None,
        "processed_at": now,
    }).eq("id", row["id"]).eq("status", before).execute()

    event = _one(supabase, "events", row.get("event_id")) or {}
    org_group_id = event.get("org_group_id")
    if failed:
        logger.error("Razorpay refund %s failed for refund row %s", entity.get("id"), row["id"])
        # The money stayed with the organizer after all.
        _quietly("compensating the payout", lambda: _reverse_payout(supabase, row, org_group_id, +1))
        _quietly("opening a support ticket", lambda: _open_support_ticket(supabase, row))
        if row.get("user_id"):
            notify(
                user_id=row["user_id"],
                type_key="ticket_cancelled",
                title="Your refund didn't go through",
                body="Razorpay couldn't return the money. Our team has been told and will sort it out.",
                link="/me/tickets",
                email_subject="Your Festify refund didn't go through",
                email_body=("Razorpay couldn't return the money for your cancelled ticket. "
                            "Our team has been told and will sort it out. You don't need to do anything."),
            )
    elif before == "failed":
        # Marked failed without an answer, but it went through: reverse now.
        _quietly("reversing the payout", lambda: _reverse_payout(supabase, row, org_group_id, -1))
