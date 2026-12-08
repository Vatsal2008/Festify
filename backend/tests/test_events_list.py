"""Public event list: what it hides, its cache, its cursor, its counts."""
from datetime import datetime, timedelta, timezone

import pytest

from app.core import cache
from app.routers import gate
from tests.conftest import auth


def _iso(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


def _event(db, title, **over):
    row = {"title": title, "status": "on_sale", "visibility": "public",
           "starts_at": _iso(days=10), "ends_at": _iso(days=10, hours=6), **over}
    return db.add("events", **row)


# Fakes of the migration 0011 functions, computed from the fake tables.
def _event_stats(db, params):
    out = []
    for eid in params["event_ids"]:
        reviews = [r for r in db.tables.get("event_reviews", []) if r["event_id"] == eid]
        out.append({
            "event_id": eid,
            "hype_count": sum(1 for h in db.tables.get("event_hypes", []) if h["event_id"] == eid),
            "review_count": len(reviews),
            "rating_sum": sum(r["rating"] for r in reviews),
        })
    return out


def _tier_sold(db, params):
    sold = {}
    for t in db.tables.get("tickets", []):
        if t.get("ticket_tier_id") in params["tier_ids"] and t.get("status") in ("issued", "scanned"):
            sold[t["ticket_tier_id"]] = sold.get(t["ticket_tier_id"], 0) + 1
    return [{"tier_id": k, "sold": v} for k, v in sold.items()]


def _gate_counts(db, params):
    tickets = [t for t in db.tables.get("tickets", []) if t["event_id"] == params["p_event"]]
    ids = {t["id"] for t in tickets}
    return [{
        "tickets_issued": sum(1 for t in tickets if t["status"] in ("issued", "scanned")),
        "checked_in": sum(1 for s in db.tables.get("ticket_scans", []) if s["ticket_id"] in ids),
    }]


@pytest.fixture
def with_rpcs(db):
    db.rpcs.update({
        "festify_event_stats": _event_stats,
        "festify_tier_sold": _tier_sold,
        "festify_gate_counts": _gate_counts,
    })


def _titles(r):
    return {e["title"] for e in r.json()}


def test_hides_drafts_ended_and_expired(app_client, db):
    _event(db, "Upcoming")
    _event(db, "Running now", starts_at=_iso(hours=-2), ends_at=_iso(hours=3))
    _event(db, "Draft", status="draft")
    _event(db, "Expired", status="expired")
    _event(db, "Ended an hour ago", starts_at=_iso(hours=-8), ends_at=_iso(hours=-1))
    _event(db, "No end, started 2 days ago", starts_at=_iso(days=-2), ends_at=None)
    _event(db, "No end, started 2 hours ago", starts_at=_iso(hours=-2), ends_at=None)
    assert _titles(app_client.get("/events")) == {"Upcoming", "Running now", "No end, started 2 hours ago"}


def test_ended_event_drops_out_before_any_job_runs(app_client, db):
    """Query-level exclusion: the row is still 'on_sale', nothing expired it."""
    _event(db, "Just ended", starts_at=_iso(hours=-5), ends_at=_iso(minutes=-1))
    assert app_client.get("/events").json() == []


def test_second_read_is_served_from_cache(app_client, db):
    _event(db, "A")
    first = app_client.get("/events")
    assert first.headers["X-Cache"] == "MISS"
    db.calls.clear()
    second = app_client.get("/events")
    assert second.headers["X-Cache"] == "HIT"
    assert second.json() == first.json()
    assert ("events", "select") not in db.calls


def test_write_invalidates_the_cache(app_client, db):
    owner = db.add("users", email="o@test.dev")
    org = db.add("org_groups", name="Org", college_id=None)
    db.add("org_member_roles", org_group_id=org["id"], user_id=owner["id"], role="leader")
    assert app_client.get("/events").json() == []
    r = app_client.post("/events", headers=auth(owner["id"]), json={
        "org_group_id": org["id"], "title": "Fresh", "category": "Music", "venue": "Hall",
        "starts_at": _iso(days=3), "ends_at": _iso(days=3, hours=4), "capacity": 100,
        "visibility": "public", "status": "on_sale",
    })
    assert r.status_code == 200
    after = app_client.get("/events")
    assert after.headers["X-Cache"] == "MISS"
    assert _titles(after) == {"Fresh"}


def test_invalidate_bumps_the_key_version(redis):
    before = cache.key_for(cache.EVENTS, {"q": ""})
    cache.invalidate()
    assert cache.key_for(cache.EVENTS, {"q": ""}) != before


def test_cache_outage_still_answers(app_client, db, monkeypatch):
    from app.core import redis_client

    def down(*a, **k):
        raise RuntimeError("redis down")

    monkeypatch.setattr(redis_client, "command", down)
    _event(db, "A")
    r = app_client.get("/events")
    assert r.status_code == 200
    assert _titles(r) == {"A"}


def test_viewer_flags_are_not_cached_across_users(app_client, db):
    e = _event(db, "A")
    fan = db.add("users", email="fan@test.dev")
    other = db.add("users", email="other@test.dev")
    db.add("event_hypes", event_id=e["id"], user_id=fan["id"])
    assert app_client.get("/events", headers=auth(fan["id"])).json()[0]["is_hyped"] is True
    r = app_client.get("/events", headers=auth(other["id"]))
    assert r.headers["X-Cache"] == "HIT"
    assert r.json()[0]["is_hyped"] is False


def test_cursor_pages_without_repeats(app_client, db):
    same_start = _iso(days=5)
    for i in range(5):
        _event(db, f"E{i}", starts_at=same_start, ends_at=_iso(days=6))
    seen, cursor = [], None
    for _ in range(5):
        params = {"paged": "true", "limit": 2, "sort": "soonest"}
        if cursor:
            params["cursor"] = cursor
        body = app_client.get("/events", params=params).json()
        seen += [e["title"] for e in body["items"]]
        cursor = body["next_cursor"]
        if not cursor:
            break
    assert sorted(seen) == [f"E{i}" for i in range(5)]


def test_bad_cursor_is_422(app_client):
    assert app_client.get("/events", params={"cursor": "not-a-cursor"}).status_code == 422


def test_filters(app_client, db):
    _event(db, "Cheap", college_id="c1")
    _event(db, "Elsewhere", college_id="c2")
    pricey = _event(db, "Pricey", college_id="c1")
    db.add("ticket_tiers", event_id=pricey["id"], name="VIP", price=5000, pool_capacity=10)
    assert _titles(app_client.get("/events", params={"college_id": "c1"})) == {"Cheap", "Pricey"}
    assert _titles(app_client.get("/events", params={"college_id": "c1", "price_max": 100})) == {"Cheap"}
    assert _titles(app_client.get("/events", params={"q": "pric"})) == {"Pricey"}


@pytest.mark.parametrize("rpcs", [True, False])
def test_counts_match_with_and_without_aggregate_functions(app_client, db, request, rpcs):
    if rpcs:
        request.getfixturevalue("with_rpcs")
    e = _event(db, "A")
    tier = db.add("ticket_tiers", event_id=e["id"], name="GA", price=100, pool_capacity=10)
    for status in ("issued", "scanned", "revoked"):
        db.add("tickets", event_id=e["id"], ticket_tier_id=tier["id"], status=status)
    for i in range(3):
        db.add("event_hypes", event_id=e["id"], user_id=f"u{i}")
    db.add("event_reviews", event_id=e["id"], rating=4)
    db.add("event_reviews", event_id=e["id"], rating=5)
    db.calls.clear()
    body = app_client.get("/events").json()[0]
    assert body["hype_count"] == 3
    assert body["review_count"] == 2 and body["avg_rating"] == 4.5
    assert body["tiers"][0]["sold_count"] == 2  # issued + scanned, not revoked
    if rpcs:
        # Counts came from Postgres, not from fetching the rows.
        assert ("event_hypes", "select") not in db.calls
        assert ("event_reviews", "select") not in db.calls


@pytest.mark.parametrize("rpcs", [True, False])
def test_gate_counts(db, request, monkeypatch, rpcs):
    if rpcs:
        request.getfixturevalue("with_rpcs")
    monkeypatch.setattr(gate, "CHUNK", 2)  # force several IN (...) batches
    e = _event(db, "A")
    tickets = [db.add("tickets", event_id=e["id"], status="issued") for _ in range(5)]
    for t in tickets[:3]:
        db.add("ticket_scans", ticket_id=t["id"], day_number=1)
    assert gate._counts(db, e["id"]) == {"tickets_issued": 5, "checked_in": 3, "remaining": 2}
