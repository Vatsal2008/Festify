"""One-time codes: hashed at rest, constant-time, attempt-limited."""
from app.core import otp


def test_code_is_not_stored_in_clear(redis):
    otp.store("k", "123456", 600)
    assert "123456" not in redis.store["k"]


def test_correct_code_succeeds_once(redis):
    otp.store("k", "123456", 600, payload={"x": 1})
    r = otp.verify("k", "123456", 600)
    assert r.ok and r.payload == {"x": 1}
    assert otp.verify("k", "123456", 600).reason == "expired"


def test_wrong_code_counts_down_then_locks(redis):
    otp.store("k", "123456", 600)
    left = [otp.verify("k", "000000", 600).attempts_left for _ in range(4)]
    assert left == [4, 3, 2, 1]
    assert otp.verify("k", "000000", 600).reason == "locked"
    # Locked means burned: even the right code no longer works.
    assert otp.verify("k", "123456", 600).reason == "expired"


def test_legacy_plaintext_value_is_treated_as_expired(redis):
    redis.command("SET", "k", "123456:0", "EX", 600)
    assert otp.verify("k", "123456", 600).reason == "expired"


def test_super_login_wrong_code_reports_attempts(app_client, db, redis):
    from app.core import otp as otp_mod

    otp_mod.store("sa_login:boss@test.dev", "111111", 600)
    r = app_client.post("/auth/super/verify-code", json={"email": "boss@test.dev", "code": "222222"})
    assert r.status_code == 400
    assert r.json()["detail"]["code"] == "otp_wrong"
    assert r.json()["detail"]["attempts_left"] == 4


def test_college_confirm_is_attempt_limited(app_client, db, redis):
    from tests.conftest import auth

    user = db.add("users", email="s@test.dev")
    otp.store(f"college_otp:{user['id']}", "123456", 600, payload={"college_id": "c1"})
    for _ in range(4):
        r = app_client.post("/auth/verify-college-email/confirm", json={"otp": "999999"}, headers=auth(user["id"]))
        assert r.status_code == 400
    r = app_client.post("/auth/verify-college-email/confirm", json={"otp": "999999"}, headers=auth(user["id"]))
    assert r.status_code == 429
    r = app_client.post("/auth/verify-college-email/confirm", json={"otp": "123456"}, headers=auth(user["id"]))
    assert r.json()["detail"]["code"] == "otp_expired"
