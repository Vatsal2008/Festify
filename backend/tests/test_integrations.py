"""GET /health/integrations: super admin only, status and latency only."""
import json

import pytest

from app.core import email_client
from app.core.config import settings
from app.routers import health
from tests.conftest import auth

SECRETS = {
    "supabase_url": "https://db.test", "supabase_service_role_key": "svc-key-SECRET",
    "upstash_redis_rest_url": "https://redis.test", "upstash_redis_rest_token": "redis-SECRET",
    "razorpay_key_id": "rzp_test_ID", "razorpay_key_secret": "rzp-SECRET",
    "firebase_service_account_path": "C:/nowhere/fcm-SECRET.json",
}


@pytest.fixture
def boss(db, redis, monkeypatch):
    monkeypatch.setattr(settings, "super_admin_emails", "")
    user = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=user["id"], is_active=True)
    redis.command("SET", f"sa_session:{user['id']}", "sid", "EX", 3600)
    return auth(user["id"], sa="sid")


@pytest.fixture
def configured(monkeypatch):
    for k, v in SECRETS.items():
        monkeypatch.setattr(settings, k, v)


class _Ok:
    def raise_for_status(self):
        pass


def test_requires_stepped_up_super_admin(app_client, db, redis, monkeypatch):
    monkeypatch.setattr(settings, "super_admin_emails", "")
    user = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=user["id"], is_active=True)
    assert app_client.get("/health/integrations").status_code in (401, 403)
    assert app_client.get("/health/integrations", headers=auth(user["id"])).status_code == 403


def test_all_green(app_client, boss, configured, monkeypatch):
    monkeypatch.setattr(health.httpx, "get", lambda *a, **k: _Ok())
    monkeypatch.setattr(email_client, "check_reachability", lambda timeout: {"resend": {"configured": True, "reachable": True}})
    monkeypatch.setitem(health.INTEGRATION_CHECKS, "fcm", lambda: None)
    body = app_client.get("/health/integrations", headers=boss).json()
    assert body["status"] == "ok"
    assert set(body["checks"]) == {"supabase", "redis", "storage", "razorpay", "email", "fcm"}
    for check in body["checks"].values():
        assert set(check) == {"status", "latency_ms"}
        assert check["status"] == "ok" and isinstance(check["latency_ms"], int)


def test_failures_report_status_only(app_client, boss, configured, monkeypatch):
    def boom(*a, **k):
        raise RuntimeError("401 Unauthorized for key rzp-SECRET")

    monkeypatch.setattr(health.httpx, "get", boom)
    monkeypatch.setattr(email_client, "check_reachability", lambda timeout: {"smtp": {"configured": True, "reachable": False}})
    body = app_client.get("/health/integrations", headers=boss).json()
    assert body["status"] == "degraded"
    assert body["checks"]["razorpay"]["status"] == "fail"
    assert body["checks"]["email"]["status"] == "fail"
    assert body["checks"]["fcm"]["status"] == "fail"  # the key file does not exist
    assert body["checks"]["supabase"]["status"] == "ok"
    text = json.dumps(body)
    for value in SECRETS.values():
        assert value not in text
    assert "Unauthorized" not in text


def test_unconfigured_is_not_a_failure(app_client, boss, monkeypatch):
    for k in ("razorpay_key_id", "firebase_service_account_path"):
        monkeypatch.setattr(settings, k, "")
    monkeypatch.setattr(email_client, "check_reachability", lambda timeout: {"smtp": {"configured": False}})
    body = app_client.get("/health/integrations", headers=boss).json()
    for name in ("razorpay", "fcm", "email"):
        assert body["checks"][name] == {"status": "not_configured", "latency_ms": None}


def test_redis_down(app_client, boss, configured, monkeypatch):
    from app.core import redis_client

    monkeypatch.setattr(redis_client, "ping", lambda: False)
    body = app_client.get("/health/integrations", headers=boss).json()
    assert body["checks"]["redis"]["status"] == "fail"
