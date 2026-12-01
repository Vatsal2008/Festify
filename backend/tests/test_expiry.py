"""Event expiry and retention.

The two SQL functions (expire_finished_events, archive_event_history) are
emulated in Python here, mirroring migration 0012, so these tests cover the
orchestration -- what the job calls, in what order, what it cleans up, and
what it refuses to delete. The SQL itself is exercised against a real
Postgres by scripts/check_migrations.py.
"""
from datetime import datetime, timedelta, timezone

import pytest

from app.core import redis_client
from app.core.config import settings
from app.services import expiry


def _now():
    return datetime.now(timezone.utc)


def _iso(**delta):
    return (_now() + timedelta(**delta)).isoformat()


@pytest.fixture()
def sql(db):
    """Python versions of migration 0012's functions, writing to the fake."""
    log = []

    def expire_finished_events(p_now):
        now = datetime.fromisoformat(p_now)
        flipped = []
        for e in db.rows("events"):
            if e.get("status") != "expired" and datetime.fromisoformat(e["effective_end"]) < now:
                e.update(status="expired", expired_at=p_now)
                flipped.append({"event_id": e["id"]})
        ids = {f["event_id"] for f in flipped}
        for t in db.rows("tickets"):
            if t["event_id"] in ids and t["status"] in ("issued", "theft_reported"):
                t["status"] = "expired"
        log.append(("expire", sorted(ids)))
        return flipped

    def archive_event_history(p_event_id):
        e = next(x for x in db.rows("events") if x["id"] == p_event_id)
        tickets = [t for t in db.rows("tickets") if t["event_id"] == p_event_id]
        orders = [o for o in db.rows("orders") if o["event_id"] == p_event_id]
        row = {
            "event_id": p_event_id, "org_group_id": e["org_group_id"], "title": e["title"],
            "tickets_sold": sum(1 for t in tickets if t["status"] in ("issued", "scanned", "used", "expired", "theft_reported")),
            "tickets_checked_in": len({s["ticket_id"] for s in db.rows("ticket_scans") if s.get("event_id") == p_event_id}),
            "orders_paid": sum(1 for o in orders if o["status"] == "paid"),
            "gross_revenue": sum(o["total_amount"] for o in orders if o["status"] == "paid"),
            "refunded_amount": sum(o["total_amount"] for o in orders if o["status"] == "refunded"),
        }
        db.tables["event_history"] = [h for h in db.rows("event_history") if h["event_id"] != p_event_id] + [row]
        log.append(("archive", p_event_id))
        return None

    db.rpcs["expire_finished_events"] = expire_finished_events
    db.rpcs["archive_event_history"] = archive_event_history
    return log


def _event(db, world, title, *, ended_ago=None, status="live", expired_days_ago=None):
    end = _now() + timedelta(hours=3) if ended_ago is None else _now() - ended_ago
    row = {
        "org_group_id": world.org["id"], "title": title, "status": status, "visibility": "public",
        "category": "Music", "starts_at": (end - timedelta(hours=4)).isoformat(),
        "ends_at": end.isoformat(), "effective_end": end.isoformat(), "hype_count": 0,
        "min_price": 0, "max_price": 0,
    }
    if expired_days_ago is not None:
        row.update(status="expired", expired_at=(_now() - timedelta(days=expired_days_ago)).isoformat())
    return db.seed("events", row)[0]


# --------------------------------------------------------------------------
# Stage 1: expire
# --------------------------------------------------------------------------
def test_finished_events_expire_and_current_ones_do_not(db, world, sql):
    done = _event(db, world, "Yesterday", ended_ago=timedelta(hours=5))
    future = _event(db, world, "Tomorrow")
    result = expiry.run_expiry()

    status = {e["title"]: e["status"] for e in db.rows("events")}
    assert status["Yesterday"] == "expired" and status["Tomorrow"] == "live"
    assert result["expired"] >= 1 and done["id"] in result["event_ids"] and future["id"] not in result["event_ids"]


def test_their_tickets_expire_but_scanned_tickets_keep_their_history(db, world, sql):
    ev = _event(db, world, "Done", ended_ago=timedelta(hours=2))
    unused = db.seed("tickets", {"event_id": ev["id"], "status": "issued"})[0]
    used = db.seed("tickets", {"event_id": ev["id"], "status": "scanned"})[0]
    other = db.seed("tickets", {"event_id": world.event["id"], "status": "issued"})[0]

    expiry.run_expiry()
    by_id = {t["id"]: t["status"] for t in db.rows("tickets")}
    assert by_id[unused["id"]] == "expired"
    assert by_id[used["id"]] == "scanned"
    assert by_id[other["id"]] == "issued", "tickets of a live event must be untouched"


def test_expiring_writes_an_aggregate_record(db, world, sql):
    ev = _event(db, world, "Done", ended_ago=timedelta(hours=2))
    t = db.seed("tickets", {"event_id": ev["id"], "status": "scanned"})[0]
    db.seed("tickets", {"event_id": ev["id"], "status": "issued"})
    db.seed("ticket_scans", {"ticket_id": t["id"], "event_id": ev["id"], "day_number": 1})
    db.seed("orders", {"event_id": ev["id"], "status": "paid", "total_amount": 500})
    db.seed("orders", {"event_id": ev["id"], "status": "refunded", "total_amount": 100})

    expiry.run_expiry()
    (h,) = [x for x in db.rows("event_history") if x["event_id"] == ev["id"]]
    assert (h["tickets_sold"], h["tickets_checked_in"], h["orders_paid"]) == (2, 1, 1)
    assert (h["gross_revenue"], h["refunded_amount"]) == (500, 100)


def test_expiry_is_idempotent(db, world, sql):
    _event(db, world, "Done", ended_ago=timedelta(hours=2))
    assert expiry.run_expiry()["expired"] == 1
    assert expiry.run_expiry()["expired"] == 0


def test_expired_event_leaves_every_public_surface(client, db, world, sql):
    from app.core import cache

    ev = _event(db, world, "Finished", ended_ago=timedelta(minutes=30))
    # Public queries filter on the end time, so it is already invisible:
    assert "Finished" not in [i["title"] for i in client.get("/events/feed").json()["items"]]
    expiry.run_expiry()
    cache.reset_for_tests()
    assert "Finished" not in [i["title"] for i in client.get("/events/feed").json()["items"]]
    assert client.get(f"/events/{ev['id']}").status_code == 404
    assert client.get("/events/suggest?q=Fin").json()["items"] == []


def test_expiry_invalidates_the_event_cache(db, world, sql):
    from app.core import cache

    _event(db, world, "Done", ended_ago=timedelta(hours=2))
    before = cache.version(cache.EVENTS)
    expiry.run_expiry()
    cache._version_memo.clear()  # forget the in-process memo; read what Redis holds
    assert cache.version(cache.EVENTS) != before


# --------------------------------------------------------------------------
# Stage 2: purge
# --------------------------------------------------------------------------
def _stock(db, ev_id, files=("cover.jpg", "g1.jpg")):
    for name in files:
        db.seed("event_media", {"event_id": ev_id, "storage_path": f"{ev_id}/{name}", "status": "active"})
        db.files.setdefault("event-media", {})[f"{ev_id}/{name}"] = b"img"
    db.files["event-media"][f"{ev_id}/orphan.png"] = b"not in the table"


def test_only_events_past_retention_are_purged(db, world, sql):
    old = _event(db, world, "Old", expired_days_ago=31)
    recent = _event(db, world, "Recent", expired_days_ago=10)
    live = _event(db, world, "Live")

    result = expiry.run_purge()
    remaining = {e["id"] for e in db.rows("events")}
    assert old["id"] not in remaining
    assert recent["id"] in remaining and live["id"] in remaining
    assert result["purged"] == 1


def test_retention_window_is_configurable(db, world, sql, monkeypatch):
    ev = _event(db, world, "Eight days", expired_days_ago=8)
    assert expiry.run_purge()["purged"] == 0
    monkeypatch.setattr(settings, "event_retention_days", 7)
    assert expiry.run_purge()["purged"] == 1
    assert ev["id"] not in {e["id"] for e in db.rows("events")}


def test_purge_keeps_the_aggregate_and_deletes_the_files_and_keys(db, world, sql):
    ev = _event(db, world, "Old", expired_days_ago=40)
    db.seed("tickets", {"event_id": ev["id"], "status": "expired"})
    db.seed("orders", {"event_id": ev["id"], "status": "paid", "total_amount": 900})
    _stock(db, ev["id"])
    keep = f"{world.event['id']}/cover.jpg"
    db.files["event-media"][keep] = b"someone else's"
    redis_client.set_with_ttl(f"live:{ev['id']}:ver", "7", 600)
    redis_client.set_with_ttl(f"rl:gate:{ev['id']}:g1", "3", 600)
    redis_client.set_with_ttl(f"live:{world.event['id']}:ver", "1", 600)

    result = expiry.run_purge()

    assert result["purged"] == 1 and result["files_deleted"] == 3
    assert not [k for k in db.files["event-media"] if k.startswith(ev["id"])], "including the orphan"
    assert keep in db.files["event-media"], "another event's files must be untouched"
    assert redis_client.get(f"live:{ev['id']}:ver") is None and redis_client.get(f"rl:gate:{ev['id']}:g1") is None
    assert redis_client.get(f"live:{world.event['id']}:ver") == "1"
    assert ev["id"] not in {e["id"] for e in db.rows("events")}
    (h,) = [x for x in db.rows("event_history") if x["event_id"] == ev["id"]]
    assert h["gross_revenue"] == 900 and h["tickets_sold"] == 1


def test_the_aggregate_is_written_before_anything_is_deleted(db, world, sql):
    ev = _event(db, world, "Old", expired_days_ago=40)
    _stock(db, ev["id"])
    order = []
    real_remove = db.storage.from_("event-media").__class__.remove
    db.storage.from_("event-media").__class__.remove = lambda self, paths: (order.append("files"), real_remove(self, paths))[1]
    try:
        expiry.run_purge()
    finally:
        db.storage.from_("event-media").__class__.remove = real_remove
    log = [entry[0] for entry in sql]
    assert "archive" in log
    assert order == ["files"], "files are deleted after the aggregate call, not before"
    assert log.index("archive") == 0


def test_a_failed_aggregate_stops_the_delete(db, world, sql):
    ev = _event(db, world, "Old", expired_days_ago=40)
    _stock(db, ev["id"])
    db.rpcs["archive_event_history"] = lambda p_event_id: (_ for _ in ()).throw(RuntimeError("db down"))

    result = expiry.run_purge()
    assert result["purged"] == 0 and result["failed"] == [ev["id"]]
    assert ev["id"] in {e["id"] for e in db.rows("events")}
    assert db.files["event-media"], "no file may be deleted without an aggregate on record"


def test_a_failed_file_delete_keeps_the_event_for_retry(db, world, sql, monkeypatch):
    ev = _event(db, world, "Old", expired_days_ago=40)
    _stock(db, ev["id"])
    cls = db.storage.from_("event-media").__class__
    monkeypatch.setattr(cls, "remove", lambda self, paths: (_ for _ in ()).throw(RuntimeError("storage 500")))

    result = expiry.run_purge()
    assert result["purged"] == 0 and result["failed"] == [ev["id"]]
    assert ev["id"] in {e["id"] for e in db.rows("events")}


def test_one_bad_event_does_not_block_the_rest(db, world, sql):
    bad = _event(db, world, "Bad", expired_days_ago=40)
    good = _event(db, world, "Good", expired_days_ago=40)
    real = db.rpcs["archive_event_history"]
    db.rpcs["archive_event_history"] = lambda p_event_id: (_ for _ in ()).throw(RuntimeError("x")) if p_event_id == bad["id"] else real(p_event_id)

    result = expiry.run_purge()
    assert result["purged"] == 1 and result["failed"] == [bad["id"]]
    assert good["id"] not in {e["id"] for e in db.rows("events")}


# --------------------------------------------------------------------------
# Scheduling
# --------------------------------------------------------------------------
def test_cycle_runs_both_stages_then_skips_while_the_lock_is_held(db, world, sql):
    _event(db, world, "Done", ended_ago=timedelta(hours=2))
    first = expiry.run_cycle()
    assert first["expiry"]["expired"] == 1 and "purge" in first
    assert "skipped" in expiry.run_cycle(), "a second instance must not repeat the pass"


def test_cron_endpoint_is_disabled_without_a_secret(client, monkeypatch):
    monkeypatch.setattr(settings, "cron_secret", "")
    assert client.post("/internal/jobs/expiry", headers={"X-Cron-Secret": "anything"}).status_code == 404


def test_cron_endpoint_checks_the_secret(client, db, world, sql, monkeypatch):
    monkeypatch.setattr(settings, "cron_secret", "s3cret")
    assert client.post("/internal/jobs/expiry").status_code == 401
    assert client.post("/internal/jobs/expiry", headers={"X-Cron-Secret": "wrong"}).status_code == 401
    ok = client.post("/internal/jobs/expiry", headers={"X-Cron-Secret": "s3cret"})
    assert ok.status_code == 200 and "expiry" in ok.json()
