"""GET /health/egress stays public but is rate-limited per caller."""
from app.routers import health


def test_egress_check_is_rate_limited(app_client, monkeypatch):
    monkeypatch.setattr(health, "_EGRESS_TARGETS", ())  # no real sockets
    monkeypatch.setattr(health, "EGRESS_CHECKS_PER_MINUTE", 2)
    for _ in range(2):
        assert app_client.get("/health/egress").status_code == 200
    r = app_client.get("/health/egress")
    assert r.status_code == 429
    assert r.json()["detail"]["code"] == "rate_limited"
