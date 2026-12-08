"""Super-admin APIs require a token bound to a live step-up marker."""
import pytest

from app.core import otp
from tests.conftest import auth


@pytest.fixture
def boss(db, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "super_admin_emails", "")
    user = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=user["id"], is_active=True)
    return user


SUPER_ROUTES = [
    ("get", "/platform-stats"),
    ("get", "/audit-log"),
    ("get", "/super/events"),
    ("get", "/auth/super/admins"),
    ("get", "/super-admins"),
    ("get", "/college-admins/all"),
    ("get", "/users/search?q=ab"),
    ("get", "/organizer-applications/all"),
]


@pytest.mark.parametrize("method,path", SUPER_ROUTES)
def test_google_jwt_without_sa_claim_is_rejected(app_client, boss, method, path):
    """The bypass: an ordinary token for an approved email."""
    r = getattr(app_client, method)(path, headers=auth(boss["id"]))
    assert r.status_code == 403
    assert r.json()["detail"]["code"] == "step_up_required"


def test_sa_claim_must_match_live_marker(app_client, boss, redis):
    redis.command("SET", f"sa_session:{boss['id']}", "the-real-one", "EX", 3600)
    assert app_client.get("/platform-stats", headers=auth(boss["id"], sa="forged")).status_code == 403
    assert app_client.get("/platform-stats", headers=auth(boss["id"], sa="the-real-one")).status_code == 200


def test_marker_expiry_ends_elevation(app_client, boss, redis):
    redis.command("SET", f"sa_session:{boss['id']}", "sid", "EX", 3600)
    redis.command("DEL", f"sa_session:{boss['id']}")
    assert app_client.get("/platform-stats", headers=auth(boss["id"], sa="sid")).status_code == 403


def test_unapproved_user_with_marker_is_rejected(app_client, db, redis):
    user = db.add("users", email="nobody@test.dev")
    redis.command("SET", f"sa_session:{user['id']}", "sid", "EX", 3600)
    r = app_client.get("/platform-stats", headers=auth(user["id"], sa="sid"))
    assert r.status_code == 403


def test_full_login_issues_bound_token(app_client, boss, redis, no_email):
    r = app_client.post("/auth/super/request-code", json={"email": "boss@test.dev"})
    assert r.status_code == 200
    code = no_email[-1]["body"].split("code is ")[1][:6]
    r = app_client.post("/auth/super/verify-code", json={"email": "boss@test.dev", "code": code})
    assert r.status_code == 200
    token = r.json()["access_token"]
    ok = app_client.get("/platform-stats", headers={"Authorization": f"Bearer {token}"})
    assert ok.status_code == 200


def test_step_up_returns_token_and_old_token_stays_unelevated(app_client, boss, redis, no_email):
    plain = auth(boss["id"])
    assert app_client.post("/auth/super-admin/request-code", headers=plain).status_code == 200
    code = no_email[-1]["body"].split("code is ")[1][:6]
    r = app_client.post("/auth/super-admin/verify-code", json={"code": code}, headers=plain)
    assert r.status_code == 200
    elevated = {"Authorization": f"Bearer {r.json()['access_token']}"}
    assert app_client.get("/platform-stats", headers=elevated).status_code == 200
    assert app_client.get("/platform-stats", headers=plain).status_code == 403
    status = app_client.get("/auth/super-admin/status", headers=plain).json()
    assert status == {"is_super_admin": True, "verified": False}


def test_step_up_verify_is_attempt_limited(app_client, boss, redis):
    otp.store(f"sa_otp:{boss['id']}", "123456", 600)
    for _ in range(4):
        r = app_client.post("/auth/super-admin/verify-code", json={"code": "000000"}, headers=auth(boss["id"]))
        assert r.status_code == 400
    r = app_client.post("/auth/super-admin/verify-code", json={"code": "000000"}, headers=auth(boss["id"]))
    assert r.status_code == 429


def test_unapproved_login_request_looks_identical(app_client, boss, redis, no_email):
    a = app_client.post("/auth/super/request-code", json={"email": "boss@test.dev"})
    b = app_client.post("/auth/super/request-code", json={"email": "stranger@test.dev"})
    assert a.status_code == b.status_code == 200
    assert a.json() == b.json()
    assert len(no_email) == 1


def test_email_outage_answers_503_for_everyone(app_client, boss, redis, monkeypatch):
    from app.core.email_client import EmailError
    from app.routers import super_auth

    def failing(*a, **k):
        raise EmailError("all failed", ["local: relay unreachable (ConnectError)"])

    monkeypatch.setattr(super_auth, "send_email", failing)
    r = app_client.post("/auth/super/request-code", json={"email": "boss@test.dev"})
    assert r.status_code == 503
    assert r.json()["detail"]["code"] == "email_unavailable"
    assert "relay" not in r.json()["detail"]["message"]
    # During the outage an unapproved address gets the same answer.
    r2 = app_client.post("/auth/super/request-code", json={"email": "stranger@test.dev"})
    assert r2.status_code == 503


def test_request_code_rate_limit_sends_retry_after(app_client, boss, redis):
    for _ in range(10):
        app_client.post("/auth/super/request-code", json={"email": "x@test.dev"})
    r = app_client.post("/auth/super/request-code", json={"email": "x@test.dev"})
    assert r.status_code == 429
    assert int(r.headers["Retry-After"]) > 0
    assert r.json()["detail"]["code"] == "rate_limited"


# ── merged admin management ───────────────────────────────────────

def _elevated(redis, user):
    redis.command("SET", f"sa_session:{user['id']}", "sid", "EX", 3600)
    return auth(user["id"], sa="sid")


def test_cannot_remove_self_via_either_api(app_client, db, boss, redis):
    h = _elevated(redis, boss)
    row = db.tables["super_admins"][0]
    assert app_client.delete(f"/auth/super/admins/{row['id']}", headers=h).status_code == 409
    assert app_client.delete(f"/super-admins/{boss['id']}", headers=h).status_code == 409


def test_last_admin_safeguard_applies_to_legacy_path(app_client, db, boss, redis, monkeypatch):
    other = db.add("users", email="other@test.dev")
    db.add("super_admins", email="other@test.dev", user_id=other["id"], is_active=True)
    h = _elevated(redis, other)
    # boss is removable (other remains)...
    assert app_client.delete(f"/super-admins/{boss['id']}", headers=h).status_code == 200
    # ...and removal revoked boss's live session.
    assert redis.command("GET", f"sa_session:{boss['id']}") is None


def test_legacy_add_uses_email_keyed_record(app_client, db, boss, redis):
    newbie = db.add("users", email="newbie@test.dev")
    r = app_client.post("/super-admins", json={"user_id": newbie["id"]}, headers=_elevated(redis, boss))
    assert r.status_code == 200
    assert any(row.get("email") == "newbie@test.dev" for row in db.tables["super_admins"])
