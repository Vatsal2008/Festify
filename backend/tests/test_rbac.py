"""Org capabilities by role, cross-org isolation, role management."""
import pytest

from app import authz
from tests.conftest import auth

EXPECTED = {
    "owner": set(authz.CAPABILITIES),
    "manager": {"events.edit", "sales.view", "attendees.view", "checkin.assist", "scanner.use"},
    "staff": {"attendees.view", "checkin.assist", "scanner.use"},
    "security": {"scanner.use"},
}


@pytest.mark.parametrize("role", list(EXPECTED))
@pytest.mark.parametrize("cap", authz.CAPABILITIES)
def test_capability_matrix(db, role, cap):
    user = db.add("users", email=f"{role}@test.dev")
    org = db.add("org_groups", name="Org")
    db.add("org_member_roles", org_group_id=org["id"], user_id=user["id"], role=authz.STORAGE_ROLE[role])
    assert authz.has_capability(user, org["id"], cap) is (cap in EXPECTED[role])


@pytest.mark.parametrize("legacy,new", [("leader", "owner"), ("ticket_checker", "security"), ("manager", "manager")])
def test_legacy_roles_map(db, legacy, new):
    user = db.add("users", email="x@test.dev")
    org = db.add("org_groups", name="Org")
    db.add("org_member_roles", org_group_id=org["id"], user_id=user["id"], role=legacy)
    assert authz.org_roles(user["id"], org["id"]) == {new}
    assert authz.org_capabilities(user["id"], org["id"]) == EXPECTED[new]


@pytest.mark.parametrize("cap", authz.CAPABILITIES)
def test_owner_of_one_org_has_nothing_in_another(db, cap):
    user = db.add("users", email="o@test.dev")
    mine = db.add("org_groups", name="Mine")
    theirs = db.add("org_groups", name="Theirs")
    db.add("org_member_roles", org_group_id=mine["id"], user_id=user["id"], role="leader")
    assert authz.has_capability(user, mine["id"], cap)
    assert not authz.has_capability(user, theirs["id"], cap)


def _org_with(db, role):
    user = db.add("users", email=f"{role}-{len(db.tables.get('users', []))}@test.dev")
    org = db.add("org_groups", name="Org")
    db.add("org_member_roles", org_group_id=org["id"], user_id=user["id"], role=authz.STORAGE_ROLE[role])
    return user, org


@pytest.mark.parametrize("role,status", [("owner", 200), ("manager", 403), ("staff", 403), ("security", 403)])
def test_payouts_owner_only(app_client, db, role, status):
    user, org = _org_with(db, role)
    r = app_client.get(f"/org-groups/{org['id']}/payouts", headers=auth(user["id"]))
    assert r.status_code == status


@pytest.mark.parametrize("role,status", [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403)])
def test_sales_view(app_client, db, role, status):
    user, org = _org_with(db, role)
    r = app_client.get(f"/org-groups/{org['id']}/sales", headers=auth(user["id"]))
    assert r.status_code == status


@pytest.mark.parametrize("role,status", [("owner", 200), ("manager", 200), ("staff", 200), ("security", 403)])
def test_attendees_view(app_client, db, role, status):
    user, org = _org_with(db, role)
    event = db.add("events", org_group_id=org["id"], title="E", starts_at="2030-01-01T10:00:00+00:00", status="on_sale")
    r = app_client.get(f"/org-groups/{org['id']}/events/{event['id']}/attendees", headers=auth(user["id"]))
    assert r.status_code == status


def test_attendees_cross_org_event_is_404(app_client, db):
    user, org = _org_with(db, "owner")
    other = db.add("org_groups", name="Other")
    event = db.add("events", org_group_id=other["id"], title="E", starts_at="2030-01-01T10:00:00+00:00")
    r = app_client.get(f"/org-groups/{org['id']}/events/{event['id']}/attendees", headers=auth(user["id"]))
    assert r.status_code == 404


@pytest.mark.parametrize("role,status", [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403)])
def test_gate_open_needs_events_edit(app_client, db, role, status):
    user, org = _org_with(db, role)
    event = db.add("events", org_group_id=org["id"], title="E", starts_at="2030-01-01T10:00:00+00:00")
    r = app_client.post(f"/events/{event['id']}/gate/open", headers=auth(user["id"]))
    assert r.status_code == status


def test_gate_cross_org_denied(app_client, db):
    user, _ = _org_with(db, "owner")
    other = db.add("org_groups", name="Other")
    event = db.add("events", org_group_id=other["id"], title="E", starts_at="2030-01-01T10:00:00+00:00")
    assert app_client.get(f"/events/{event['id']}/gate", headers=auth(user["id"])).status_code == 403
    assert app_client.post(f"/events/{event['id']}/gate/open", headers=auth(user["id"])).status_code == 403


def test_anyone_creating_an_org_is_refused(app_client, db):
    user = db.add("users", email="u@test.dev")
    r = app_client.post("/org-groups", json={"name": "Mine", "college_id": None}, headers=auth(user["id"]))
    assert r.status_code == 403
    assert not db.tables.get("org_groups")


# ── role management ───────────────────────────────────────────────

def test_only_owner_manages_roles(app_client, db):
    manager, org = _org_with(db, "manager")
    db.add("users", email="new@test.dev")
    r = app_client.post(f"/org-groups/{org['id']}/members", json={"email": "new@test.dev", "role": "staff"},
                        headers=auth(manager["id"]))
    assert r.status_code == 403


def test_owner_adds_staff_written_with_storage_name(app_client, db):
    owner, org = _org_with(db, "owner")
    db.add("users", email="new@test.dev")
    r = app_client.post(f"/org-groups/{org['id']}/members", json={"email": "new@test.dev", "role": "security"},
                        headers=auth(owner["id"]))
    assert r.status_code == 200
    assert any(m["role"] == "ticket_checker" for m in db.tables["org_member_roles"])


def test_cannot_remove_or_demote_the_last_owner(app_client, db):
    owner, org = _org_with(db, "owner")
    row = db.tables["org_member_roles"][0]
    r = app_client.patch(f"/org-groups/{org['id']}/members/{row['id']}", json={"role": "manager"},
                         headers=auth(owner["id"]))
    assert r.status_code == 409
    r = app_client.delete(f"/org-groups/{org['id']}/members/{row['id']}", headers=auth(owner["id"]))
    assert r.status_code == 409
    assert db.tables["org_member_roles"][0]["role"] == "leader"


def test_can_demote_an_owner_when_another_remains(app_client, db):
    owner, org = _org_with(db, "owner")
    second = db.add("users", email="second@test.dev")
    row2 = db.add("org_member_roles", org_group_id=org["id"], user_id=second["id"], role="leader")
    r = app_client.patch(f"/org-groups/{org['id']}/members/{row2['id']}", json={"role": "staff"},
                         headers=auth(owner["id"]))
    assert r.status_code == 200


def test_my_roles_returns_per_org_capabilities(app_client, db):
    user, org = _org_with(db, "staff")
    body = app_client.get("/auth/my-roles", headers=auth(user["id"])).json()
    assert body["orgs"][0]["org_id"] == org["id"]
    assert body["orgs"][0]["role"] == "staff"
    assert set(body["orgs"][0]["capabilities"]) == EXPECTED["staff"]


# ── other exposed routes ──────────────────────────────────────────

def test_draft_event_hidden_from_public(app_client, db):
    org = db.add("org_groups", name="Org")
    event = db.add("events", org_group_id=org["id"], title="Secret", status="draft",
                   visibility="public", starts_at="2030-01-01T10:00:00+00:00")
    assert app_client.get(f"/events/{event['id']}").status_code == 404
    member, _ = _org_with(db, "security")
    db.add("org_member_roles", org_group_id=org["id"], user_id=member["id"], role="ticket_checker")
    assert app_client.get(f"/events/{event['id']}", headers=auth(member["id"])).status_code == 200


def test_cannot_order_for_ended_event(app_client, db):
    buyer = db.add("users", email="b@test.dev")
    event = db.add("events", title="Over", status="on_sale", visibility="public",
                   starts_at="2020-01-01T10:00:00+00:00", ends_at="2020-01-01T20:00:00+00:00")
    tier = db.add("ticket_tiers", event_id=event["id"], name="GA", price=100, pool_capacity=10)
    r = app_client.post("/orders", json={"ticket_tier_id": tier["id"], "quantity": 1}, headers=auth(buyer["id"]))
    assert r.status_code == 409
    assert not db.tables.get("orders")
