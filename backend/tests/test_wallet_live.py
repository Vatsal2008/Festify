"""Live wallet stream: a change-only signal that replaces ticket polling."""
import threading
import time

import pytest

from app.routers import wallet_live
from tests.conftest import auth


@pytest.fixture
def holder(db):
    user = db.add("users", email="fan@test.dev")
    event = db.add("events", title="Fest", status="on_sale")
    ticket = db.add("tickets", event_id=event["id"], owner_id=user["id"], status="issued")
    return {"user": user, "event": event, "ticket": ticket}


def test_fingerprint_is_stable_without_changes(db, holder):
    uid = holder["user"]["id"]
    assert wallet_live.fingerprint(db, uid) == wallet_live.fingerprint(db, uid)


@pytest.mark.parametrize("change", ["scan", "status", "reveal", "new_ticket"])
def test_fingerprint_moves_with_what_the_wallet_shows(db, holder, change):
    uid = holder["user"]["id"]
    before = wallet_live.fingerprint(db, uid)
    if change == "scan":
        db.add("ticket_scans", ticket_id=holder["ticket"]["id"], day_number=1)
    elif change == "status":
        db.tables["tickets"][0]["status"] = "scanned"
    elif change == "reveal":
        db.tables["events"][0]["qr_revealed_at"] = "2026-12-04T10:00:00+00:00"
    else:
        db.add("tickets", event_id=holder["event"]["id"], owner_id=uid, status="issued")
    assert wallet_live.fingerprint(db, uid) != before


def test_fingerprint_ignores_other_peoples_tickets(db, holder):
    uid = holder["user"]["id"]
    before = wallet_live.fingerprint(db, uid)
    db.add("tickets", event_id=holder["event"]["id"], owner_id="someone-else", status="issued")
    assert wallet_live.fingerprint(db, uid) == before


def test_fingerprint_for_an_empty_wallet(db):
    assert wallet_live.fingerprint(db, "nobody")


def test_stream_signals_a_change(app_client, db, holder, monkeypatch):
    monkeypatch.setattr(wallet_live, "INTERVAL", 0.02)
    monkeypatch.setattr(wallet_live, "MAX_SECONDS", 1.0)

    def scan_soon():
        time.sleep(0.15)
        db.add("ticket_scans", ticket_id=holder["ticket"]["id"], day_number=1)

    threading.Thread(target=scan_soon, daemon=True).start()
    with app_client.stream("GET", "/users/me/tickets/live", headers=auth(holder["user"]["id"])) as r:
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/event-stream")
        text = "".join(r.iter_text())
    assert "event: ready" in text
    assert text.count("event: tickets") == 1  # one change, one signal


def test_stream_is_quiet_when_nothing_changes(app_client, holder, monkeypatch):
    monkeypatch.setattr(wallet_live, "INTERVAL", 0.01)
    monkeypatch.setattr(wallet_live, "MAX_SECONDS", 0.1)
    with app_client.stream("GET", "/users/me/tickets/live", headers=auth(holder["user"]["id"])) as r:
        text = "".join(r.iter_text())
    assert "event: ready" in text and "event: tickets" not in text


def test_stream_needs_a_session(app_client):
    assert app_client.get("/users/me/tickets/live").status_code in (401, 403)


def test_stream_connects_are_rate_limited(app_client, holder, monkeypatch):
    monkeypatch.setattr(wallet_live, "MAX_SECONDS", 0)
    monkeypatch.setattr(wallet_live, "CONNECTS_PER_MINUTE", 2)
    headers = auth(holder["user"]["id"])
    for _ in range(2):
        assert app_client.get("/users/me/tickets/live", headers=headers).status_code == 200
    r = app_client.get("/users/me/tickets/live", headers=headers)
    assert r.status_code == 429
    assert r.json()["detail"]["code"] == "rate_limited"
