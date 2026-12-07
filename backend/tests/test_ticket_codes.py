"""The scan secret (verify_code) reaches only the holder, and only after reveal.

The wallet already follows this rule; the single-ticket getter and the
order responses used to return the raw row, secret included.
"""
from datetime import datetime, timezone
from types import SimpleNamespace

import pytest

from app import authz
from tests.conftest import auth

SECRET = "abcdef0123456789abcdef0123456789"


@pytest.fixture
def sale(db):
    org = db.add("org_groups", name="Org")
    event = db.add("events", org_group_id=org["id"], title="Gig", qr_revealed_at=None)
    tier = db.add("ticket_tiers", event_id=event["id"], name="GA", price=100, pool_capacity=50)
    buyer = db.add("users", email="buyer@test.dev")
    order = db.add("orders", buyer_id=buyer["id"], event_id=event["id"], quantity=1,
                   total_amount=100, status="paid", razorpay_order_id="order_1")
    ticket = db.add("tickets", event_id=event["id"], ticket_tier_id=tier["id"], order_id=order["id"],
                    owner_id=buyer["id"], verify_code=SECRET, status="issued", price_paid=100)
    staff = db.add("users", email="staff@test.dev")
    db.add("org_member_roles", org_group_id=org["id"], user_id=staff["id"], role=authz.STORAGE_ROLE["staff"])
    return SimpleNamespace(event=event, tier=tier, buyer=buyer, order=order, ticket=ticket, staff=staff)


def _reveal(db, event):
    row = next(e for e in db.tables["events"] if e["id"] == event["id"])
    row["qr_revealed_at"] = datetime.now(timezone.utc).isoformat()


def test_holder_gets_booking_code_but_no_secret_before_reveal(app_client, sale):
    body = app_client.get(f"/tickets/{sale.ticket['id']}", headers=auth(sale.buyer["id"])).json()
    assert body["verify_code"] is None
    assert body["booking_code"] == SECRET[:8].upper()


def test_holder_gets_secret_after_reveal(app_client, db, sale):
    _reveal(db, sale.event)
    body = app_client.get(f"/tickets/{sale.ticket['id']}", headers=auth(sale.buyer["id"])).json()
    assert body["verify_code"] == SECRET


def test_org_staff_never_get_the_secret(app_client, db, sale):
    _reveal(db, sale.event)
    r = app_client.get(f"/tickets/{sale.ticket['id']}", headers=auth(sale.staff["id"]))
    assert r.status_code == 200
    assert r.json()["verify_code"] is None


def test_order_and_sync_return_booking_codes_only(app_client, sale):
    for r in (
        app_client.get(f"/orders/{sale.order['id']}", headers=auth(sale.buyer["id"])),
        app_client.post(f"/orders/{sale.order['id']}/sync", headers=auth(sale.buyer["id"])),
    ):
        assert r.status_code == 200
        (t,) = r.json()["tickets"]
        assert t["verify_code"] is None
        assert t["booking_code"] == SECRET[:8].upper()


def test_verify_payment_returns_booking_codes_only(app_client, db, sale, monkeypatch):
    from app.routers import orders

    pending = db.add("orders", buyer_id=sale.buyer["id"], event_id=sale.event["id"], quantity=2,
                     total_amount=200, status="pending", razorpay_order_id="order_2")
    fake = SimpleNamespace(
        utility=SimpleNamespace(verify_payment_signature=lambda params: True),
        order=SimpleNamespace(fetch=lambda oid: {"notes": {"ticket_tier_id": sale.tier["id"]}}),
    )
    monkeypatch.setattr(orders, "get_razorpay", lambda: fake)
    r = app_client.post(f"/orders/{pending['id']}/verify-payment",
                        json={"razorpay_payment_id": "pay_1", "razorpay_signature": "sig"},
                        headers=auth(sale.buyer["id"]))
    assert r.status_code == 200
    tickets = r.json()["tickets"]
    assert len(tickets) == 2
    assert all(t["verify_code"] is None and len(t["booking_code"]) == 8 for t in tickets)
    # The secret is still stored; only the response withholds it.
    stored = [t for t in db.tables["tickets"] if t["order_id"] == pending["id"]]
    assert all(len(t["verify_code"]) == 32 for t in stored)
