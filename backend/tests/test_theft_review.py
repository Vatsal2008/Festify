"""A super admin reviews stolen-ticket reports from the support queue.

The queue (GET /support-tickets) mixes support tickets with theft
reports. Theft reports are decided through /theft-reports; the support
resolve endpoint does not know them, which is why the admin page has to
branch on `source`.
"""
from types import SimpleNamespace

import pytest

from tests.conftest import auth


@pytest.fixture
def case(db, redis, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "super_admin_emails", "")
    boss = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=boss["id"], is_active=True)
    redis.command("SET", f"sa_session:{boss['id']}", "sid", "EX", 3600)

    fan = db.add("users", email="fan@test.dev", full_name="Asha")
    event = db.add("events", title="Gig")
    tier = db.add("ticket_tiers", event_id=event["id"], name="GA", price=100)
    tickets = [
        db.add("tickets", event_id=event["id"], ticket_tier_id=tier["id"], owner_id=fan["id"],
               verify_code=f"{n}" * 32, status="issued", price_paid=100)
        for n in (1, 2)
    ]
    return SimpleNamespace(boss=auth(boss["id"], sa="sid"), fan=auth(fan["id"]), tickets=tickets)


def _file(app_client, case, ticket):
    r = app_client.post("/theft-reports", json={"ticket_id": ticket["id"]}, headers=case.fan)
    assert r.status_code == 200
    return r.json()["id"]


def _ticket(db, ticket_id):
    return next(t for t in db.tables["tickets"] if t["id"] == ticket_id)


def test_queue_lists_theft_reports_with_their_source(app_client, case):
    report_id = _file(app_client, case, case.tickets[0])
    items = app_client.get("/support-tickets", headers=case.boss).json()
    (item,) = [i for i in items if i["id"] == report_id]
    assert item["source"] == "theft_report"
    assert item["status"] == "pending"
    assert item["raised_by_user"]["full_name"] == "Asha"


def test_support_resolve_does_not_know_theft_reports(app_client, case):
    """The call the admin page used to make for every row."""
    report_id = _file(app_client, case, case.tickets[0])
    r = app_client.post(f"/support-tickets/{report_id}/resolve", headers=case.boss)
    assert r.status_code == 404


def test_super_admin_reissues_a_stolen_ticket(app_client, db, case):
    old = case.tickets[0]
    report_id = _file(app_client, case, old)
    r = app_client.post(f"/theft-reports/{report_id}/approve", json={}, headers=case.boss)
    assert r.status_code == 200
    assert r.json()["status"] == "approved"
    assert _ticket(db, old["id"])["status"] == "revoked"
    new = _ticket(db, r.json()["replacement"]["id"])
    assert new["status"] == "issued" and new["verify_code"] != old["verify_code"]


def test_super_admin_rejects_and_the_ticket_works_again(app_client, db, case):
    ticket = case.tickets[1]
    report_id = _file(app_client, case, ticket)
    assert _ticket(db, ticket["id"])["status"] == "theft_reported"
    r = app_client.post(f"/theft-reports/{report_id}/reject", json={}, headers=case.boss)
    assert r.status_code == 200
    assert r.json()["status"] == "rejected"
    assert _ticket(db, ticket["id"])["status"] == "issued"
