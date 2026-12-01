"""The role-aware organizer dashboard, attendee list and live check-ins."""
import json
import threading
from datetime import datetime, timedelta, timezone

import pytest

from app import rbac
from app.core import redis_client
from app.routers import org_dashboard


def _now():
    return datetime.now(timezone.utc)


@pytest.fixture()
def stocked(db, world):
    """Two paid tickets for the world's event, one already checked in."""
    ev = next(e for e in db.rows("events") if e["id"] == world.event["id"])
    ev.update(starts_at=(_now() - timedelta(hours=1)).isoformat(), effective_end=(_now() + timedelta(hours=3)).isoformat())
    tier = db.seed("ticket_tiers", {"event_id": ev["id"], "name": "General", "price": 250, "pool_capacity": 100})[0]
    tickets = []
    for name, email in [("Aarav Sharma", "aarav@college.edu"), ("Diya Mehta", "diya@college.edu")]:
        owner = db.seed("users", {"email": email, "full_name": name})[0]
        tickets.append(db.seed("tickets", {
            "event_id": ev["id"], "ticket_tier_id": tier["id"], "owner_id": owner["id"],
            "verify_code": ("a1b2c3d4" if name.startswith("A") else "e5f6a7b8") + "0" * 24,
            "price_paid": 250, "status": "issued",
        })[0])
    db.seed("ticket_scans", {"ticket_id": tickets[0]["id"], "event_id": ev["id"], "day_number": 1,
                             "scanned_at": _now().isoformat(), "gate_label": "North"})

    db.rpcs["event_sales_totals"] = lambda p_event_ids: [
        {"event_id": ev["id"], "tickets_sold": 2, "revenue": 500.0}
    ] if ev["id"] in p_event_ids else []
    db.rpcs["tier_sold_counts"] = lambda p_event_ids: [{"ticket_tier_id": tier["id"], "sold": 2}]
    from types import SimpleNamespace
    return SimpleNamespace(event=ev, tier=tier, tickets=tickets)


# --------------------------------------------------------------------------
# What each role is shown
# --------------------------------------------------------------------------
def _dash(client, world, role):
    r = client.get(f"/org-groups/{world.org['id']}/dashboard", headers=world.h(role))
    assert r.status_code == 200, r.text
    return r.json()


def test_owner_sees_everything_including_payouts(client, db, world, stocked):
    db.seed("org_payouts", {"org_group_id": world.org["id"], "net_amount": 450, "status": "simulated"})
    body = _dash(client, world, "owner")
    assert body["role"] == "owner"
    assert body["sales"]["gross_revenue"] == 500 and body["sales"]["tickets_sold"] == 2
    assert body["payouts"]["simulated_pending"] == 450
    assert "pending" in body and "team_size" in body


def test_manager_sees_sales_but_not_payouts(client, world, stocked):
    body = _dash(client, world, "manager")
    assert body["sales"]["gross_revenue"] == 500
    assert "payouts" not in body
    assert rbac.VIEW_PAYOUTS not in body["permissions"]


def test_staff_sees_attendance_but_no_money_at_all(client, world, stocked):
    body = _dash(client, world, "staff")
    assert "sales" not in body and "payouts" not in body and "pending" not in body
    assert body["events"][0]["tickets_sold"] == 2
    assert "revenue" not in json.dumps(body).lower()
    assert "500" not in json.dumps(body["events"])


def test_security_gets_a_dashboard_with_no_numbers_beyond_the_event_list(client, world, stocked):
    body = _dash(client, world, "security")
    assert body["role"] == "security" and body["permissions"] == sorted({rbac.MEMBER, rbac.SCAN})
    text = json.dumps(body).lower()
    for forbidden in ("revenue", "payout", "tickets_sold", "gross", "team_size"):
        assert forbidden not in text, forbidden


def test_outsiders_get_nothing(client, world, stocked):
    r = client.get(f"/org-groups/{world.org['id']}/dashboard", headers=world.h("outsider"))
    assert r.status_code == 403
    assert client.get(f"/org-groups/{world.org['id']}/dashboard").status_code in (401, 403)


def test_other_orgs_members_cannot_read_this_dashboard(client, db, world, stocked):
    other = db.seed("org_groups", {"name": "Rival"})[0]
    db.seed("org_member_roles", {"org_group_id": other["id"], "user_id": world.users["outsider"]["id"], "role": "owner"})
    assert client.get(f"/org-groups/{world.org['id']}/dashboard", headers=world.h("outsider")).status_code == 403


def test_dashboard_degrades_when_the_sales_function_is_missing(client, db, world, stocked):
    del db.rpcs["event_sales_totals"]
    body = _dash(client, world, "owner")
    assert body["sales"] == {"available": False}


def test_dashboard_makes_a_constant_number_of_queries(client, db, world, stocked):
    db.reset_calls()
    _dash(client, world, "owner")
    few = db.round_trips
    for i in range(30):
        db.seed("events", {"org_group_id": world.org["id"], "title": f"E{i}", "status": "live",
                           "starts_at": _now().isoformat(), "effective_end": (_now() + timedelta(hours=2)).isoformat()})
    db.reset_calls()
    _dash(client, world, "owner")
    assert db.round_trips == few, "dashboard queries grew with the number of events"


# --------------------------------------------------------------------------
# Attendees
# --------------------------------------------------------------------------
def test_attendees_hide_the_scan_secret_and_mask_email_for_staff(client, world, stocked):
    r = client.get(f"/events/{stocked.event['id']}/attendees", headers=world.h("staff"))
    assert r.status_code == 200
    items = {i["name"]: i for i in r.json()["items"]}
    assert items["Aarav Sharma"]["booking_code"] == "A1B2C3D4"
    assert items["Aarav Sharma"]["email"] == "a****@college.edu"  # first letter + one star per remaining letter
    assert items["Aarav Sharma"]["checked_in"] is True and items["Aarav Sharma"]["gate"] == "North"
    assert items["Diya Mehta"]["checked_in"] is False
    blob = json.dumps(r.json())
    assert "0" * 24 not in blob and "verify_code" not in blob


def test_managers_get_full_email(client, world, stocked):
    items = client.get(f"/events/{stocked.event['id']}/attendees", headers=world.h("manager")).json()["items"]
    assert "aarav@college.edu" in {i["email"] for i in items}


def test_security_cannot_list_attendees(client, world, stocked):
    assert client.get(f"/events/{stocked.event['id']}/attendees", headers=world.h("security")).status_code == 403


def test_attendee_search_by_booking_code_and_by_name(client, world, stocked):
    url = f"/events/{stocked.event['id']}/attendees"
    by_code = client.get(url, params={"q": "e5f6"}, headers=world.h("staff")).json()["items"]
    assert [i["name"] for i in by_code] == ["Diya Mehta"]
    by_name = client.get(url, params={"q": "aarav"}, headers=world.h("staff")).json()["items"]
    assert [i["name"] for i in by_name] == ["Aarav Sharma"]
    assert client.get(url, params={"q": "nobody"}, headers=world.h("staff")).json()["items"] == []


def test_attendees_paginate(client, world, stocked):
    url = f"/events/{stocked.event['id']}/attendees"
    first = client.get(url, params={"limit": 1}, headers=world.h("manager")).json()
    assert len(first["items"]) == 1 and first["next_cursor"]
    second = client.get(url, params={"limit": 1, "cursor": first["next_cursor"]}, headers=world.h("manager")).json()
    assert len(second["items"]) == 1 and second["next_cursor"] is None
    assert first["items"][0]["ticket_id"] != second["items"][0]["ticket_id"]


def test_another_orgs_staff_cannot_read_these_attendees(client, db, world, stocked):
    other = db.seed("org_groups", {"name": "Rival"})[0]
    db.seed("org_member_roles", {"org_group_id": other["id"], "user_id": world.users["outsider"]["id"], "role": "owner"})
    assert client.get(f"/events/{stocked.event['id']}/attendees", headers=world.h("outsider")).status_code == 403


# --------------------------------------------------------------------------
# Sales
# --------------------------------------------------------------------------
@pytest.mark.parametrize("role, expected", [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403)])
def test_sales_need_view_sales(client, world, stocked, role, expected):
    assert client.get(f"/events/{stocked.event['id']}/sales", headers=world.h(role)).status_code == expected


def test_sales_breakdown(client, db, world, stocked):
    db.seed("orders", {"event_id": stocked.event["id"], "status": "paid", "total_amount": 500})
    db.seed("orders", {"event_id": stocked.event["id"], "status": "refunded", "total_amount": 50})
    body = client.get(f"/events/{stocked.event['id']}/sales", headers=world.h("manager")).json()
    assert body["gross_revenue"] == 500 and body["orders_paid"] == 1 and body["refunded_amount"] == 50
    assert body["tiers"][0] == {"id": stocked.tier["id"], "name": "General", "price": 250.0, "capacity": 100, "sold": 2, "revenue": 500.0}


# --------------------------------------------------------------------------
# Live check-ins
# --------------------------------------------------------------------------
def test_checkins_snapshot_counts_alerts_and_gates(client, db, world, stocked):
    db.seed("scan_conflicts", {"event_id": stocked.event["id"], "kind": "duplicate", "scanned_at": _now().isoformat(),
                               "detail": "Already scanned at North", "gate_label": "South", "created_at": _now().isoformat()})
    db.seed("gate_tokens", {"event_id": stocked.event["id"], "label": "North", "last_used_at": _now().isoformat(),
                            "expires_at": (_now() + timedelta(hours=5)).isoformat()})
    body = client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("staff")).json()
    assert (body["tickets_issued"], body["checked_in"], body["remaining"]) == (2, 1, 1)
    assert body["by_gate"] == [{"gate": "North", "count": 1}]
    assert body["gates_online"] == 1
    assert body["alerts"][0]["kind"] == "duplicate" and body["alert_count"] == 1


def test_security_cannot_see_the_checkin_dashboard(client, world, stocked):
    assert client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("security")).status_code == 403


def test_acknowledging_an_alert_removes_it(client, db, world, stocked):
    alert = db.seed("scan_conflicts", {"event_id": stocked.event["id"], "kind": "duplicate",
                                       "scanned_at": _now().isoformat(), "created_at": _now().isoformat()})[0]
    url = f"/events/{stocked.event['id']}/scan-conflicts/{alert['id']}/ack"
    assert client.post(url, headers=world.h("security")).status_code == 403
    assert client.post(url, headers=world.h("staff")).status_code == 200
    assert client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("staff")).json()["alert_count"] == 0


def test_a_sync_reaches_the_dashboard_counters(client, db, world, stocked):
    """End to end: gate device syncs a scan -> the organizer's counters move."""
    from app.services import gate as gate_service

    link = client.post(f"/events/{stocked.event['id']}/gate-links", json={"label": "West"}, headers=world.h("manager")).json()
    before = client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("manager")).json()["checked_in"]
    qr = gate_service.ticket_qr(stocked.tickets[1], stocked.event, stocked.tier)
    r = client.post(
        f"/gate-api/{stocked.event['id']}/scans/sync",
        json={"scans": [{"client_scan_id": "w1", "payload": qr, "scanned_at": _now().isoformat()}]},
        headers={"X-Gate-Token": link["token"]},
    )
    assert r.json()["results"][0]["result"] == "accepted"
    after = client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("manager")).json()
    assert after["checked_in"] == before + 1
    assert {g["gate"] for g in after["by_gate"]} == {"North", "West"}

    # A repeat of the same ticket from another gate shows up as an alert.
    other = client.post(f"/events/{stocked.event['id']}/gate-links", json={"label": "East"}, headers=world.h("manager")).json()
    client.post(f"/gate-api/{stocked.event['id']}/scans/sync",
                json={"scans": [{"client_scan_id": "e1", "payload": qr, "scanned_at": _now().isoformat()}]},
                headers={"X-Gate-Token": other["token"]})
    alerts = client.get(f"/events/{stocked.event['id']}/checkins", headers=world.h("manager")).json()["alerts"]
    assert [a["kind"] for a in alerts] == ["duplicate"]


def test_stream_pushes_a_new_snapshot_when_something_changes(client, db, world, stocked, monkeypatch):
    """No polling of the database: the version key moves, a snapshot is pushed."""
    monkeypatch.setattr(org_dashboard, "STREAM_POLL_SECONDS", 0.1)
    monkeypatch.setattr(org_dashboard, "STREAM_MAX_SECONDS", 3.0)
    monkeypatch.setattr(org_dashboard, "STREAM_KEEPALIVE_SECONDS", 1)

    def a_scan_happens():
        db.seed("ticket_scans", {"ticket_id": stocked.tickets[1]["id"], "event_id": stocked.event["id"],
                                 "day_number": 1, "scanned_at": _now().isoformat(), "gate_label": "South"})
        redis_client.incr(f"live:{stocked.event['id']}:ver")

    threading.Timer(0.7, a_scan_happens).start()
    with client.stream("GET", f"/events/{stocked.event['id']}/checkins/stream", headers=world.h("manager")) as r:
        assert r.status_code == 200 and r.headers["content-type"].startswith("text/event-stream")
        body = "".join(r.iter_text())

    snapshots = [json.loads(line[6:]) for line in body.splitlines() if line.startswith("data: ")]
    assert len(snapshots) == 2, "one on connect, one when the version key changed"
    assert [s["checked_in"] for s in snapshots] == [1, 2]
    assert ": keepalive" in body


def test_stream_refuses_roles_without_attendee_access(client, world, stocked):
    r = client.get(f"/events/{stocked.event['id']}/checkins/stream", headers=world.h("security"))
    assert r.status_code == 403
