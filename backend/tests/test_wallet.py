"""The ticket wallet: bounded, and filterable to what is coming up."""
from datetime import datetime, timedelta, timezone

import pytest


def _now():
    return datetime.now(timezone.utc)


@pytest.fixture()
def wallet(db, world):
    holder = world.users["outsider"]

    def ticket(title, start_hours, status="issued", revealed=True):
        start = _now() + timedelta(hours=start_hours)
        end = start + timedelta(hours=4)
        ev = db.seed("events", {
            "org_group_id": world.org["id"], "title": title, "status": "live", "visibility": "public",
            "starts_at": start.isoformat(), "ends_at": end.isoformat(), "effective_end": end.isoformat(),
            "qr_revealed_at": _now().isoformat() if revealed else None,
        })[0]
        tier = db.seed("ticket_tiers", {"event_id": ev["id"], "name": "General", "price": 100, "valid_days": 1})[0]
        return db.seed("tickets", {
            "event_id": ev["id"], "ticket_tier_id": tier["id"], "owner_id": holder["id"],
            "verify_code": "ab" * 16, "status": status, "price_paid": 100,
        })[0]

    ticket("Next week", 24 * 7)
    ticket("Tomorrow", 24)
    ticket("Yesterday", -30, status="expired")
    ticket("Ended an hour ago", -6)
    return holder


def test_upcoming_returns_only_future_unused_tickets_soonest_first(client, world, wallet):
    r = client.get("/users/me/tickets", params={"upcoming": "true"}, headers=world.h("outsider"))
    assert r.status_code == 200
    assert [t["event"]["title"] for t in r.json()] == ["Tomorrow", "Next week"]


def test_the_full_wallet_still_includes_history(client, world, wallet):
    titles = {t["event"]["title"] for t in client.get("/users/me/tickets", headers=world.h("outsider")).json()}
    assert titles == {"Next week", "Tomorrow", "Yesterday", "Ended an hour ago"}


def test_the_wallet_is_bounded(client, world, wallet):
    assert len(client.get("/users/me/tickets", params={"limit": 2}, headers=world.h("outsider")).json()) == 2
    assert client.get("/users/me/tickets", params={"limit": 0}, headers=world.h("outsider")).status_code == 422
    assert client.get("/users/me/tickets", params={"limit": 5000}, headers=world.h("outsider")).status_code == 422


def test_a_signed_qr_is_issued_only_for_tickets_that_can_admit(client, db, world, wallet):
    by_title = {t["event"]["title"]: t for t in client.get("/users/me/tickets", headers=world.h("outsider")).json()}
    assert by_title["Tomorrow"]["qr_payload"].startswith("FQ1.")
    assert by_title["Yesterday"]["qr_payload"] is None, "an expired ticket gets no code"
