"""The Razorpay webhook only acts on payloads signed with a configured secret."""
import hashlib
import hmac
import json

import pytest


def _captured(order_id: str) -> bytes:
    return json.dumps({
        "event": "payment.captured",
        "payload": {"payment": {"entity": {"order_id": order_id, "id": "pay_forged"}}},
    }).encode()


def _sign(body: bytes, secret: str) -> str:
    return hmac.new(secret.encode(), body, hashlib.sha256).hexdigest()


@pytest.fixture
def pending_order(db):
    user = db.add("users", email="buyer@test.dev")
    return db.add("orders", user_id=user["id"], razorpay_order_id="order_x", status="pending")


def test_unconfigured_secret_refuses_even_a_matching_signature(app_client, db, pending_order, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "razorpay_webhook_secret", "")
    body = _captured("order_x")
    r = app_client.post("/webhooks/razorpay", content=body,
                        headers={"X-Razorpay-Signature": _sign(body, ""), "Content-Type": "application/json"})
    assert r.status_code == 503
    assert db.tables["orders"][0]["status"] == "pending"


def test_bad_signature_is_refused(app_client, db, pending_order, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "razorpay_webhook_secret", "whsec_test")
    body = _captured("order_x")
    r = app_client.post("/webhooks/razorpay", content=body,
                        headers={"X-Razorpay-Signature": _sign(body, "wrong"), "Content-Type": "application/json"})
    assert r.status_code == 400
    assert db.tables["orders"][0]["status"] == "pending"


def test_signed_event_for_unknown_order_is_acknowledged(app_client, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "razorpay_webhook_secret", "whsec_test")
    body = _captured("order_nobody")
    r = app_client.post("/webhooks/razorpay", content=body,
                        headers={"X-Razorpay-Signature": _sign(body, "whsec_test"), "Content-Type": "application/json"})
    assert r.status_code == 200
