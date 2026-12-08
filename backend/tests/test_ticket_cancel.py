"""A buyer cancelling their own ticket, refunded through Razorpay."""
from datetime import datetime, timedelta, timezone
from types import SimpleNamespace

import pytest
import razorpay.errors
import requests

from app.services import ticket_refunds
from app.services.refund_policy import PRESETS
from tests.conftest import auth

STANDARD = {"preset": "standard", "tiers": PRESETS["standard"]}


def _iso(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


class FakeRefunds:
    """payment.refund stand-in: records calls, or raises what it is told."""

    def __init__(self):
        self.calls = []
        self.raise_ = None
        self.status = "pending"
        self.on_refund = None    # runs inside the call, to stage a race
        self.listed = []         # what fetch_multiple_refund returns

    def refund(self, payment_id, data, **kwargs):
        self.calls.append({"payment_id": payment_id, **data, "timeout": kwargs.get("timeout")})
        if self.on_refund:
            self.on_refund()
        if self.raise_:
            raise self.raise_
        return {"id": f"rfnd_{len(self.calls)}", "status": self.status, "amount": data["amount"]}

    def fetch_multiple_refund(self, payment_id, data, **kwargs):
        return {"items": self.listed}


@pytest.fixture
def rzp(monkeypatch):
    fake = FakeRefunds()
    monkeypatch.setattr(ticket_refunds, "get_razorpay", lambda: SimpleNamespace(payment=fake))
    return fake


@pytest.fixture
def sale(db):
    db.unique["refunds"] = [("ticket_id",), ("razorpay_refund_id",)]
    org = db.add("org_groups", name="Org")
    buyer = db.add("users", email="b@test.dev")
    event = db.add("events", org_group_id=org["id"], title="Gig", status="on_sale",
                   starts_at=_iso(days=10), refund_policy=STANDARD)
    tier = db.add("ticket_tiers", event_id=event["id"], name="GA", price=500, pool_capacity=10)
    order = db.add("orders", buyer_id=buyer["id"], event_id=event["id"], quantity=2, total_amount=1000,
                   status="paid", razorpay_order_id="order_1", razorpay_payment_id="pay_1")
    t1 = db.add("tickets", event_id=event["id"], ticket_tier_id=tier["id"], order_id=order["id"],
                owner_id=buyer["id"], status="issued", price_paid=500, verify_code="a" * 32)
    t2 = db.add("tickets", event_id=event["id"], ticket_tier_id=tier["id"], order_id=order["id"],
                owner_id=buyer["id"], status="issued", price_paid=500, verify_code="b" * 32)
    return SimpleNamespace(org=org, buyer=buyer, event=event, order=order, t1=t1, t2=t2)


def _row(db, table, row_id):
    return next(r for r in db.tables[table] if r["id"] == row_id)


def _set_event(db, sale, **fields):
    _row(db, "events", sale.event["id"]).update(fields)


def _cancel(app_client, sale, ticket):
    return app_client.post(f"/tickets/{ticket['id']}/cancel", headers=auth(sale.buyer["id"]))


def test_full_refund_far_ahead(app_client, db, sale, rzp):
    q = app_client.get(f"/tickets/{sale.t1['id']}/cancel-quote", headers=auth(sale.buyer["id"])).json()
    assert q == {"can_cancel": True, "reason": None, "percent": 100, "amount": 500.0, "price_paid": 500.0,
                 "zero_reason": None}

    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 200, r.text
    assert r.json()["refund"] == {"amount": 500.0, "percent": 100, "status": "pending"}
    assert rzp.calls == [{"payment_id": "pay_1", "amount": 50000, "speed": "normal",
                          "notes": {"festify_refund_id": db.tables["refunds"][0]["id"], "ticket_id": sale.t1["id"]},
                          "timeout": 15}]
    assert _row(db, "tickets", sale.t1["id"])["status"] == "cancelled"
    assert _row(db, "tickets", sale.t2["id"])["status"] == "issued"
    # Order stays paid: the payment is only partly refunded.
    assert _row(db, "orders", sale.order["id"])["status"] == "paid"
    refund = db.tables["refunds"][0]
    assert refund["razorpay_refund_id"] == "rfnd_1" and refund["status"] == "pending"
    # The organizer's payout is reversed by what went back.
    assert db.tables["org_payouts"][-1]["net_amount"] == -500.0


def test_partial_refund_inside_a_window(app_client, db, sale, rzp):
    _set_event(db, sale, starts_at=_iso(hours=48))  # standard: 1-3 days -> 50%
    r = _cancel(app_client, sale, sale.t1)
    assert r.json()["refund"]["amount"] == 250.0
    assert rzp.calls[0]["amount"] == 25000


def test_no_refund_window_still_cancels_without_razorpay(app_client, db, sale, rzp):
    _set_event(db, sale, starts_at=_iso(hours=5))
    q = app_client.get(f"/tickets/{sale.t1['id']}/cancel-quote", headers=auth(sale.buyer["id"])).json()
    assert q["can_cancel"] is True and q["amount"] == 0
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 200
    assert r.json()["refund"] == {"amount": 0.0, "percent": 0, "status": "not_due"}
    assert rzp.calls == []
    assert _row(db, "tickets", sale.t1["id"])["status"] == "cancelled"
    assert "org_payouts" not in db.tables or not db.tables["org_payouts"]


def test_second_cancel_is_refused_and_refunds_once(app_client, db, sale, rzp):
    assert _cancel(app_client, sale, sale.t1).status_code == 200
    again = _cancel(app_client, sale, sale.t1)
    assert again.status_code == 409
    assert len(rzp.calls) == 1


def test_razorpay_refusal_keeps_the_ticket(app_client, db, sale, rzp):
    rzp.raise_ = razorpay.errors.BadRequestError("The refund amount is greater than the refundable amount")
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 502
    assert "still valid" in r.json()["detail"]
    assert _row(db, "tickets", sale.t1["id"])["status"] == "issued"
    assert db.tables["refunds"] == []
    # And it can be tried again.
    rzp.raise_ = None
    assert _cancel(app_client, sale, sale.t1).status_code == 200


def test_unclear_answer_found_on_lookup_is_recorded(app_client, db, sale, rzp):
    rzp.raise_ = requests.ReadTimeout("read timed out")
    rzp.on_refund = lambda: rzp.listed.append(
        {"id": "rfnd_x", "status": "pending", "notes": {"festify_refund_id": db.tables["refunds"][0]["id"]}})
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 200 and r.json()["refund"]["status"] == "pending"
    refund = db.tables["refunds"][0]
    assert refund["razorpay_refund_id"] == "rfnd_x" and refund["status"] == "pending"
    assert db.tables["org_payouts"][-1]["net_amount"] == -500.0


def test_unclear_answer_not_found_goes_to_a_person(app_client, db, sale, rzp):
    rzp.raise_ = razorpay.errors.ServerError("upstream 503")
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 200 and r.json()["refund"]["status"] == "failed"
    assert _row(db, "tickets", sale.t1["id"])["status"] == "cancelled"
    refund = db.tables["refunds"][0]
    assert refund["status"] == "failed"
    assert db.tables["support_tickets"][-1]["related_id"] == sale.order["id"]
    assert not db.tables.get("org_payouts")  # nothing reversed while unknown

    # It went through after all: the webhook finds it by the note.
    ticket_refunds.settle_from_webhook(db, "refund.processed",
                                       {"id": "rfnd_late", "notes": {"festify_refund_id": refund["id"]}})
    assert refund["status"] == "processed" and refund["razorpay_refund_id"] == "rfnd_late"
    assert db.tables["org_payouts"][-1]["net_amount"] == -500.0


def test_connection_never_opened_keeps_the_ticket(app_client, db, sale, rzp):
    rzp.raise_ = requests.ConnectTimeout("connect timed out")
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 502
    assert _row(db, "tickets", sale.t1["id"])["status"] == "issued"
    assert db.tables["refunds"] == []


def test_failed_refund_webhook_opens_support_ticket(app_client, db, sale, rzp):
    _cancel(app_client, sale, sale.t1)
    ticket_refunds.settle_from_webhook(db, "refund.failed", {"id": "rfnd_1", "error_description": "Bank rejected"})
    refund = db.tables["refunds"][0]
    assert refund["status"] == "failed" and refund["failure_reason"] == "Bank rejected"
    assert db.tables["support_tickets"][-1]["related_id"] == sale.order["id"]
    # The organizer keeps the money after all: the reversal is compensated.
    assert sum(p["net_amount"] for p in db.tables["org_payouts"]) == 0
    # A replay changes nothing.
    ticket_refunds.settle_from_webhook(db, "refund.processed", {"id": "rfnd_1"})
    ticket_refunds.settle_from_webhook(db, "refund.failed", {"id": "rfnd_1"})
    assert refund["status"] == "failed"
    assert sum(p["net_amount"] for p in db.tables["org_payouts"]) == 0


def test_theft_report_racing_the_refund_cannot_revive_the_ticket(app_client, db, sale, rzp):
    # The buyer files a theft report from a second tab while Razorpay works.
    reports = []
    rzp.on_refund = lambda: reports.append(
        app_client.post("/theft-reports", json={"ticket_id": sale.t1["id"]}, headers=auth(sale.buyer["id"])))
    assert _cancel(app_client, sale, sale.t1).status_code == 200
    assert reports[0].status_code == 409
    assert _row(db, "tickets", sale.t1["id"])["status"] == "cancelled"
    assert not db.tables.get("ticket_theft_reports")


def test_theft_frozen_first_means_no_cancel_and_no_refund(app_client, db, redis, sale, rzp, monkeypatch):
    _row(db, "tickets", sale.t1["id"])["status"] = "theft_reported"
    report = db.add("ticket_theft_reports", ticket_id=sale.t1["id"], status="pending",
                    routed_to="super_admin", reported_by=sale.buyer["id"])
    assert _cancel(app_client, sale, sale.t1).status_code == 409
    # A reviewer rejecting a stale report never revives a cancelled ticket.
    _row(db, "tickets", sale.t1["id"])["status"] = "cancelled"
    from app.core.config import settings
    monkeypatch.setattr(settings, "super_admin_emails", "")
    admin = db.add("users", email="admin@test.dev")
    db.add("super_admins", email="admin@test.dev", user_id=admin["id"], is_active=True)
    redis.command("SET", f"sa_session:{admin['id']}", "sid", "EX", 3600)
    r = app_client.post(f"/theft-reports/{report['id']}/reject", json={}, headers=auth(admin["id"], sa="sid"))
    assert r.status_code == 200, r.text
    assert _row(db, "tickets", sale.t1["id"])["status"] == "cancelled"
    assert rzp.calls == []


def test_gift_accepted_during_refund_is_refused(app_client, db, sale, rzp):
    friend = db.add("users", email="f@test.dev")
    offer = db.add("ticket_assignments", ticket_id=sale.t1["id"], recipient_id=friend["id"], status="pending")
    answers = []
    rzp.on_refund = lambda: answers.append(app_client.post(
        f"/tickets/assignments/{offer['id']}/respond", json={"accept": True}, headers=auth(friend["id"])))
    assert _cancel(app_client, sale, sale.t1).status_code == 200
    assert answers[0].status_code == 409
    assert _row(db, "tickets", sale.t1["id"])["owner_id"] == sale.buyer["id"]
    assert _row(db, "ticket_assignments", offer["id"])["status"] == "revoked"


def test_confirmed_amount_must_still_hold(app_client, db, sale, rzp):
    r = app_client.post(f"/tickets/{sale.t1['id']}/cancel", json={"expected_amount": 1000},
                        headers=auth(sale.buyer["id"]))
    assert r.status_code == 409 and "now ₹500.00" in r.json()["detail"]
    assert rzp.calls == []
    ok = app_client.post(f"/tickets/{sale.t1['id']}/cancel", json={"expected_amount": 500},
                         headers=auth(sale.buyer["id"]))
    assert ok.status_code == 200


def test_zero_reasons(app_client, db, sale, rzp):
    quote = lambda: app_client.get(f"/tickets/{sale.t1['id']}/cancel-quote", headers=auth(sale.buyer["id"])).json()
    _set_event(db, sale, starts_at=_iso(hours=5))
    assert quote()["zero_reason"] == "too_late"
    _set_event(db, sale, starts_at=_iso(days=10), refund_policy={"preset": "none", "tiers": []})
    assert quote()["zero_reason"] == "no_refunds"


def test_single_ticket_getter_hides_code_once_cancelled(app_client, db, sale, rzp):
    _cancel(app_client, sale, sale.t1)
    _set_event(db, sale, qr_revealed_at=_iso(hours=-1))
    body = app_client.get(f"/tickets/{sale.t1['id']}", headers=auth(sale.buyer["id"])).json()
    assert body["verify_code"] is None


def test_group_leader_cancel_frees_a_seat(app_client, db, sale, rzp):
    group = db.add("user_groups", owner_id=sale.buyer["id"], event_id=sale.event["id"], size=2)
    assert _cancel(app_client, sale, sale.t2).status_code == 200
    assert _row(db, "user_groups", group["id"])["size"] == 1


def test_cancelled_buyer_cannot_review(app_client, db, sale, rzp):
    _cancel(app_client, sale, sale.t1)
    _cancel(app_client, sale, sale.t2)
    r = app_client.post(f"/events/{sale.event['id']}/reviews", json={"rating": 5, "comment": "x"},
                        headers=auth(sale.buyer["id"]))
    assert r.status_code == 403


def test_refunds_never_exceed_what_the_order_paid(app_client, db, sale, rzp):
    # Something else already refunded 800 of the 1000 paid.
    db.add("refunds", order_id=sale.order["id"], event_id=sale.event["id"], amount=800,
           percent=100, status="processed")
    r = _cancel(app_client, sale, sale.t1)
    assert r.json()["refund"]["amount"] == 200.0


@pytest.mark.parametrize("change, detail", [
    (lambda db, s: _set_event(db, s, starts_at=_iso(hours=-1)), "already started"),
    (lambda db, s: _set_event(db, s, qr_revealed_at=_iso(hours=-1)), "Entry codes"),
    (lambda db, s: _set_event(db, s, gate_opened_at=_iso(hours=-1)), "Entry codes"),
    (lambda db, s: _set_event(db, s, status="cancelled"), "organizer cancelled"),
    (lambda db, s: _row(db, "tickets", s.t1["id"]).update(status="theft_reported"), "theft report"),
    (lambda db, s: db.add("ticket_scans", ticket_id=s.t1["id"], day_number=1), "already been used"),
    (lambda db, s: db.add("ticket_assignments", ticket_id=s.t1["id"], status="accepted"), "group"),
    (lambda db, s: _row(db, "orders", s.order["id"]).update(razorpay_payment_id=None), "contact support"),
])
def test_cases_that_cannot_be_cancelled(app_client, db, sale, rzp, change, detail):
    change(db, sale)
    q = app_client.get(f"/tickets/{sale.t1['id']}/cancel-quote", headers=auth(sale.buyer["id"])).json()
    assert q["can_cancel"] is False and detail in q["reason"]
    r = _cancel(app_client, sale, sale.t1)
    assert r.status_code == 409 and detail in r.json()["detail"]
    assert rzp.calls == []


def test_gifted_ticket_cannot_be_cancelled_by_its_new_holder(app_client, db, sale, rzp):
    friend = db.add("users", email="f@test.dev")
    _row(db, "tickets", sale.t1["id"])["owner_id"] = friend["id"]
    r = app_client.post(f"/tickets/{sale.t1['id']}/cancel", headers=auth(friend["id"]))
    assert r.status_code == 409 and "passed on to you" in r.json()["detail"]
    # Nor by the buyer, who no longer holds it.
    assert _cancel(app_client, sale, sale.t1).status_code == 403


def test_pending_gift_offer_is_withdrawn(app_client, db, sale, rzp):
    offer = db.add("ticket_assignments", ticket_id=sale.t1["id"], status="pending")
    assert _cancel(app_client, sale, sale.t1).status_code == 200
    assert _row(db, "ticket_assignments", offer["id"])["status"] == "revoked"


def test_wallet_shows_refund_and_hides_code(app_client, db, sale, rzp):
    _set_event(db, sale, qr_revealed_at=None)
    _cancel(app_client, sale, sale.t1)
    _set_event(db, sale, qr_revealed_at=_iso(hours=-1))
    wallet = {t["id"]: t for t in app_client.get("/users/me/tickets", headers=auth(sale.buyer["id"])).json()}
    cancelled = wallet[sale.t1["id"]]
    assert cancelled["status"] == "cancelled" and cancelled["verify_code"] is None
    assert cancelled["refund"] == {"amount": 500.0, "percent": 100, "status": "pending"}
    assert cancelled["event"]["refund_policy"] == STANDARD
    assert wallet[sale.t2["id"]]["refund"] is None


def test_org_sales_drop_the_cancelled_ticket(app_client, db, sale, rzp):
    from app import authz
    db.add("org_member_roles", org_group_id=sale.org["id"], user_id=sale.buyer["id"], role=authz.STORAGE_ROLE["owner"])
    _set_event(db, sale, starts_at=_iso(hours=48))  # 50% back
    _cancel(app_client, sale, sale.t1)
    r = app_client.get(f"/org-groups/{sale.org['id']}/sales", headers=auth(sale.buyer["id"]))
    assert r.status_code == 200, r.text
    assert r.json()["totals"] == {"tickets": 1, "revenue": 750.0}
