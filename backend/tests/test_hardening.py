"""Fixes from reviewing the upgrade: wildcard-safe email lookups, malformed ids,
and counts that must not shrink when old events are purged."""
import pytest
from postgrest.exceptions import APIError

from app.core.dbutil import escape_like, fetch_all
from tests.fakes import FakeQuery


# --------------------------------------------------------------------------
# LIKE wildcards in a lookup that means "equals"
# --------------------------------------------------------------------------
@pytest.mark.parametrize("raw, escaped", [
    ("plain@x.test", "plain@x.test"),
    ("a_b@x.test", "a\\_b@x.test"),
    ("100%@x.test", "100\\%@x.test"),
    ("back\\slash", "back\\\\slash"),
])
def test_escape_like(raw, escaped):
    assert escape_like(raw) == escaped


def _team(org):
    return f"/org-groups/{org['id']}/team"


def test_adding_a_member_by_email_is_case_insensitive_but_exact(client, world):
    r = client.post(_team(world.org), json={"email": "OUTSIDER@x.test", "role": "staff"}, headers=world.h("owner"))
    assert r.status_code == 200, r.text


@pytest.mark.parametrize("wildcard", ["%@x.test", "_utsider@x.test", "outsid_r@x.test", "%"])
def test_wildcards_in_the_email_cannot_pick_somebody_else(client, db, world, wildcard):
    """"%@x.test" used to match the first user in the table; the owner would
    have granted a role to someone they never named."""
    before = len(db.rows("org_member_roles"))
    r = client.post(_team(world.org), json={"email": wildcard, "role": "manager"}, headers=world.h("owner"))
    assert r.status_code == 404, r.text
    assert len(db.rows("org_member_roles")) == before


def test_an_email_that_really_contains_an_underscore_still_works(client, db, world):
    db.seed("users", {"email": "first_last@x.test", "full_name": "First Last"})
    r = client.post(_team(world.org), json={"email": "first_last@x.test", "role": "staff"}, headers=world.h("owner"))
    assert r.status_code == 200, r.text


def test_a_lookalike_address_is_not_a_super_admin(db):
    """"_" in the signed-in user's own address must not match an admin's."""
    from app.authz import is_super_admin

    db.seed("super_admins", {"email": "admin1@festify.test", "is_active": True})
    assert is_super_admin({"id": "u-1", "email": "admin1@festify.test"}) is True
    assert is_super_admin({"id": "u-2", "email": "admin_@festify.test"}) is False
    assert is_super_admin({"id": "u-3", "email": "%@festify.test"}) is False


def test_the_super_admin_login_gate_matches_the_address_exactly(db):
    """is_approved_email decides who may even be sent a sign-in code."""
    from app.routers.super_auth import is_approved_email

    db.seed("super_admins", {"email": "admin1@festify.test", "is_active": True})
    assert is_approved_email(db, "ADMIN1@festify.test") is True
    assert is_approved_email(db, "admin_@festify.test") is False
    assert is_approved_email(db, "%@festify.test") is False


# --------------------------------------------------------------------------
# A malformed id in a URL is a 404, not a 500
# --------------------------------------------------------------------------
def _fail_with(monkeypatch, code):
    def boom(self):
        raise APIError({"message": 'invalid input syntax for type uuid: "nope"', "code": code, "hint": None, "details": None})
    monkeypatch.setattr(FakeQuery, "execute", boom)


def test_a_malformed_id_is_not_found(client, monkeypatch):
    _fail_with(monkeypatch, "22P02")
    r = client.get("/events/not-a-uuid", headers={"Origin": "http://localhost:5173"})
    assert r.status_code == 404 and r.json() == {"detail": "Not found"}
    assert r.headers.get("access-control-allow-origin") == "http://localhost:5173", "must stay readable from the browser"


def test_other_database_errors_are_still_server_errors(client, monkeypatch):
    _fail_with(monkeypatch, "42P01")
    assert client.get("/events/anything").status_code == 500


# --------------------------------------------------------------------------
# "Events run" must not shrink as old events are purged
# --------------------------------------------------------------------------
def _org(client, org):
    return client.get(f"/org-groups/{org['id']}").json()


def test_events_run_counts_purged_events_through_their_history(client, db, world):
    org = world.org
    db.seed("events", {"org_group_id": org["id"], "title": "Done", "status": "completed",
                       "starts_at": "2026-01-01T10:00:00+00:00"})
    db.seed("events", {"org_group_id": org["id"], "title": "Draft", "status": "draft",
                       "starts_at": "2026-02-01T10:00:00+00:00"})
    assert _org(client, org)["successful_events_count"] == 2  # world's live event + the completed one

    # An event that expired but is not purged yet has BOTH a row and a history record.
    expired = db.seed("events", {"org_group_id": org["id"], "title": "Aged", "status": "expired",
                                 "starts_at": "2026-03-01T10:00:00+00:00"})[0]
    db.seed("event_history", {"event_id": expired["id"], "org_group_id": org["id"], "title": "Aged"})
    assert _org(client, org)["successful_events_count"] == 3, "counted once, not twice"

    # Purged: the row is gone, the history stays.
    db.rows("events").remove(next(e for e in db.rows("events") if e["id"] == expired["id"]))
    assert _org(client, org)["successful_events_count"] == 3, "must not shrink when the event is purged"

    # Another organizer's history is not ours.
    db.seed("event_history", {"event_id": "ffffffff-0000-0000-0000-000000000000", "org_group_id": "other", "title": "X"})
    assert _org(client, org)["successful_events_count"] == 3


def test_events_run_degrades_when_history_is_not_installed_yet(client, db, world, monkeypatch):
    real = FakeQuery.execute

    def execute(self):
        if self.table == "event_history":
            raise RuntimeError('relation "event_history" does not exist')
        return real(self)
    monkeypatch.setattr(FakeQuery, "execute", execute)
    assert _org(client, world.org)["successful_events_count"] == 1


def test_organizer_event_list_includes_ended_events(client, db, world):
    db.seed("events", {"org_group_id": world.org["id"], "title": "Last week", "status": "expired",
                       "starts_at": "2026-01-01T10:00:00+00:00"})
    r = client.get(f"/org-groups/{world.org['id']}/events", headers=world.h("staff"))
    assert r.status_code == 200
    assert {e["title"] for e in r.json()} == {"HackSprint", "Last week"}


# --------------------------------------------------------------------------
# fetch_all pages past PostgREST's response cap
# --------------------------------------------------------------------------
def test_fetch_all_returns_every_row_when_the_server_caps_responses(db):
    db.max_rows = 1000
    for i in range(2500):
        db.seed("things", {"n": i})
    rows = fetch_all(lambda: db.table("things").select("n").order("id"))
    assert len(rows) == 2500 and len({r["n"] for r in rows}) == 2500


def test_a_plain_limit_is_silently_capped(db):
    """Why fetch_all exists: .limit(20000) still returns 1,000."""
    db.max_rows = 1000
    for i in range(2500):
        db.seed("things", {"n": i})
    assert len(db.table("things").select("n").limit(20000).execute().data) == 1000
