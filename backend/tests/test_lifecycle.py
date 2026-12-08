"""Expiry and retention purge: transitions, aggregate, holds, dry run."""
from copy import deepcopy
from datetime import datetime, timedelta, timezone

import pytest

from app.core import cache
from app.core.config import settings
from app.services import lifecycle
from tests.conftest import auth

NOW = datetime(2030, 6, 1, 12, 0, tzinfo=timezone.utc)


def _snapshot(db):
    """Table contents, ignoring tables a read merely touched."""
    return {k: v for k, v in deepcopy(db.tables).items() if v}


def _iso(**delta):
    return (NOW + timedelta(**delta)).isoformat()


# ── expiry ────────────────────────────────────────────────────────

def test_finished_events_and_their_unused_tickets_expire(db, redis):
    over = db.add("events", title="Over", status="on_sale", starts_at=_iso(days=-2), ends_at=_iso(hours=-1))
    no_end = db.add("events", title="No end", status="live", starts_at=_iso(days=-2), ends_at=None)
    running = db.add("events", title="Running", status="ongoing", starts_at=_iso(hours=-3), ends_at=_iso(hours=2))
    draft = db.add("events", title="Draft", status="draft", starts_at=_iso(days=-9), ends_at=_iso(days=-8))
    cancelled = db.add("events", title="Off", status="cancelled", starts_at=_iso(days=-9), ends_at=_iso(days=-8))
    unused = db.add("tickets", event_id=over["id"], status="issued")
    used = db.add("tickets", event_id=over["id"], status="scanned")
    other = db.add("tickets", event_id=running["id"], status="issued")
    version = cache.key_for(cache.EVENTS, {})

    result = lifecycle.expire_events(db, now=NOW)

    assert set(result["event_ids"]) == {over["id"], no_end["id"]}
    assert over["status"] == no_end["status"] == "expired"
    assert over["expired_at"] == NOW.isoformat()
    assert running["status"] == "ongoing"
    assert draft["status"] == "draft" and cancelled["status"] == "cancelled"
    assert unused["status"] == "expired"
    assert used["status"] == "scanned"  # the attendance record stays
    assert other["status"] == "issued"
    assert result["expired_tickets"] == 1
    assert cache.key_for(cache.EVENTS, {}) != version
    assert db.tables["audit_log"][-1]["action_type"] == "events.expired"


def test_expiry_is_idempotent(db, redis):
    db.add("events", title="Over", status="on_sale", starts_at=_iso(days=-2), ends_at=_iso(hours=-1))
    assert lifecycle.expire_events(db, now=NOW)["expired_events"] == 1
    assert lifecycle.expire_events(db, now=NOW)["expired_events"] == 0


# ── who may run the jobs ──────────────────────────────────────────

@pytest.fixture
def secret(monkeypatch):
    monkeypatch.setattr(settings, "cron_secret", "s3cret-for-tests")
    return "s3cret-for-tests"


def test_scheduler_needs_the_secret(app_client, secret):
    assert app_client.post("/internal/jobs/expire").status_code == 401
    assert app_client.post("/internal/jobs/expire", headers={"X-Cron-Secret": "wrong"}).status_code == 403
    assert app_client.post("/internal/jobs/expire", headers={"X-Cron-Secret": secret}).status_code == 200


def test_unset_secret_never_matches(app_client, monkeypatch):
    monkeypatch.setattr(settings, "cron_secret", "")
    assert app_client.post("/internal/jobs/expire", headers={"X-Cron-Secret": ""}).status_code == 403


def test_secret_guessing_is_rate_limited(app_client, secret):
    codes = [app_client.post("/internal/jobs/expire", headers={"X-Cron-Secret": f"g{i}"}).status_code for i in range(31)]
    assert codes[-1] == 429


def test_super_admin_needs_step_up(app_client, db, redis, monkeypatch):
    monkeypatch.setattr(settings, "super_admin_emails", "")
    boss = db.add("users", email="boss@test.dev")
    db.add("super_admins", email="boss@test.dev", user_id=boss["id"], is_active=True)
    assert app_client.post("/internal/jobs/purge", headers=auth(boss["id"])).status_code == 403
    redis.command("SET", f"sa_session:{boss['id']}", "sid", "EX", 3600)
    assert app_client.post("/internal/jobs/purge", headers=auth(boss["id"], sa="sid")).status_code == 200


def test_ordinary_user_cannot_run_jobs(app_client, db):
    user = db.add("users", email="u@test.dev")
    assert app_client.post("/internal/jobs/purge", headers=auth(user["id"])).status_code == 403


# ── purge ─────────────────────────────────────────────────────────

@pytest.fixture
def expired_event(db, redis):
    """An event expired 40 days ago with a bit of everything attached."""
    e = db.add("events", title="Old fest", category="Music", org_group_id="org-1", status="expired",
               starts_at=_iso(days=-41), ends_at=_iso(days=-41, hours=6), expired_at=_iso(days=-40))
    tier = db.add("ticket_tiers", event_id=e["id"], name="GA", price=200)
    order = db.add("orders", event_id=e["id"], status="paid", total_amount=400)
    db.add("orders", event_id=e["id"], status="failed", total_amount=200)
    t1 = db.add("tickets", event_id=e["id"], ticket_tier_id=tier["id"], order_id=order["id"], status="scanned")
    t2 = db.add("tickets", event_id=e["id"], ticket_tier_id=tier["id"], order_id=order["id"], status="expired")
    db.add("tickets", event_id=e["id"], ticket_tier_id=tier["id"], status="revoked")
    db.add("ticket_scans", ticket_id=t1["id"], day_number=1)
    group = db.add("user_groups", event_id=e["id"], owner_id="u1")
    db.add("user_group_members", group_id=group["id"], user_id="u2")
    db.add("ticket_assignments", ticket_id=t2["id"], group_id=group["id"], recipient_id="u2")
    db.add("ticket_theft_reports", ticket_id=t2["id"], status="rejected")
    db.add("event_hypes", event_id=e["id"], user_id="u1")
    db.add("event_hypes", event_id=e["id"], user_id="u2")
    db.add("event_wishlist", event_id=e["id"], user_id="u3")
    db.add("event_waitlist", event_id=e["id"], user_id="u4")
    db.add("event_reviews", event_id=e["id"], ticket_id=t1["id"], rating=4)
    poll = db.add("event_polls", event_id=e["id"], question="Encore?")
    db.add("event_poll_votes", poll_id=poll["id"], user_id="u1")
    db.add("event_media", event_id=e["id"], storage_path="old-fest/cover.jpg", status="active")
    db.add("notifications", event_id=e["id"], user_id="u1", type="reminder")
    db.add("org_payouts", org_group_id="org-1", event_id=e["id"], amount=380)
    redis.command("SET", f"ev:{e['id']}:gate:count", "1")
    redis.command("SET", "ev:someone-else:gate:count", "1")
    return e


PERSONAL = ["tickets", "ticket_scans", "user_groups", "user_group_members", "ticket_assignments",
            "ticket_theft_reports", "event_hypes", "event_wishlist", "event_waitlist", "event_reviews",
            "event_poll_votes", "event_media", "notifications"]


def test_dry_run_deletes_nothing(db, expired_event):
    before = _snapshot(db)
    report = lifecycle.purge_expired(db, retention_days=30, now=NOW)
    assert report["dry_run"] is True
    assert [w["event_id"] for w in report["would_purge"]] == [expired_event["id"]]
    assert report["would_purge"][0]["rows"]["tickets.event_id"] == 3
    assert report["would_purge"][0]["storage_objects"] == 1
    assert _snapshot(db) == before
    assert not db.removed_objects
    assert "event_archives" not in db.tables


def test_execute_archives_first_then_deletes(db, redis, expired_event):
    report = lifecycle.purge_expired(db, retention_days=30, execute=True, actor_id="admin-1", now=NOW)
    assert [p["event_id"] for p in report["purged"]] == [expired_event["id"]]

    archive = db.tables["event_archives"][0]
    assert archive["event_id"] == expired_event["id"]
    assert archive["tickets_sold"] == 2  # revoked does not count
    assert archive["tickets_checked_in"] == 1
    assert archive["orders_paid"] == 1 and archive["gross_revenue"] == 400
    assert archive["tiers"] == [{"name": "GA", "price": 200.0, "sold": 2}]
    assert archive["hype_count"] == 2 and archive["wishlist_count"] == 1 and archive["waitlist_count"] == 1
    assert archive["review_count"] == 1 and archive["avg_rating"] == 4
    # Aggregate written before the first delete.
    first_delete = next(i for i, c in enumerate(db.calls) if c[1] == "delete")
    assert db.calls.index(("event_archives", "insert")) < first_delete

    for table in PERSONAL:
        assert not db.tables.get(table), table
    # Financial records and the tombstone stay.
    assert len(db.tables["orders"]) == 2 and len(db.tables["org_payouts"]) == 1
    assert expired_event["purged_at"]
    assert len(db.tables["event_polls"]) == 1
    # Outside the database.
    assert db.removed_objects == ["old-fest/cover.jpg"]
    assert redis.command("GET", f"ev:{expired_event['id']}:gate:count") is None
    assert redis.command("GET", "ev:someone-else:gate:count") == "1"
    audit = [a for a in db.tables["audit_log"] if a["action_type"] == "retention.purged"]
    assert audit[0]["actor_id"] == "admin-1" and audit[0]["target_id"] == expired_event["id"]


def test_second_run_finds_nothing(db, expired_event):
    lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)
    again = lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)
    assert again["purged"] == [] and again["would_purge"] == []


def test_inside_retention_window_is_untouched(db, expired_event):
    report = lifecycle.purge_expired(db, retention_days=60, execute=True, now=NOW)
    assert report["purged"] == []
    assert len(db.tables["tickets"]) == 3


@pytest.mark.parametrize("hold", ["manual", "theft_pending", "theft_ticket", "support", "refund"])
def test_holds_are_respected(db, expired_event, hold):
    e = expired_event
    if hold == "manual":
        e["retention_hold"], e["retention_hold_reason"] = True, "chargeback"
    elif hold == "theft_pending":
        db.tables["ticket_theft_reports"][0]["status"] = "pending"
    elif hold == "theft_ticket":
        db.tables["tickets"][1]["status"] = "theft_reported"
    elif hold == "support":
        db.add("support_tickets", related_id=db.tables["orders"][0]["id"], status="open")
    elif hold == "refund":
        db.tables["orders"][0]["status"] = "refund_requested"
    before = _snapshot(db)

    report = lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)

    assert report["purged"] == []
    assert report["held"][0]["event_id"] == e["id"] and report["held"][0]["reasons"]
    assert _snapshot(db) == before


def test_resolved_support_ticket_is_not_a_hold(db, expired_event):
    db.add("support_tickets", related_id=expired_event["id"], status="resolved")
    assert lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)["purged"]


def test_failure_is_reported_and_rerun_keeps_the_first_archive(db, expired_event):
    db.fail_tables["event_hypes"] = "delete"
    report = lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)
    assert report["failed"][0]["event_id"] == expired_event["id"]
    assert not expired_event.get("purged_at")
    assert db.tables["event_archives"][0]["tickets_sold"] == 2
    assert any(a["action_type"] == "retention.purge_failed" for a in db.tables["audit_log"])

    # Tickets are gone now; a fresh aggregate would say 0 sold.
    del db.fail_tables["event_hypes"]
    report = lifecycle.purge_expired(db, retention_days=30, execute=True, now=NOW)
    assert report["purged"]
    assert len(db.tables["event_archives"]) == 1
    assert db.tables["event_archives"][0]["tickets_sold"] == 2


def test_purge_endpoint_defaults_to_dry_run(app_client, db, secret, expired_event, monkeypatch):
    monkeypatch.setattr(lifecycle, "datetime", type("D", (), {"now": staticmethod(lambda tz=None: NOW)}))
    r = app_client.post("/internal/jobs/purge", headers={"X-Cron-Secret": secret})
    assert r.status_code == 200 and r.json()["dry_run"] is True
    assert len(db.tables["tickets"]) == 3
    r = app_client.post("/internal/jobs/purge?execute=true", headers={"X-Cron-Secret": secret})
    assert r.json()["purged"]
    assert not db.tables.get("tickets")
