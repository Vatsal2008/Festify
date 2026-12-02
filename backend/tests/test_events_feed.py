"""Discovery feed: query counts, cursor pagination, caching, visibility."""
from datetime import datetime, timedelta, timezone

import pytest

from app.core import cache


def _iso(delta_hours: float) -> str:
    return (datetime.now(timezone.utc) + timedelta(hours=delta_hours)).isoformat()


def _event(org_id, title, *, hours_ahead=48, status="live", visibility="public", hype=0, price=0, **extra):
    start = _iso(hours_ahead)
    end = _iso(hours_ahead + 4)
    return {
        "org_group_id": org_id, "title": title, "status": status, "visibility": visibility,
        "category": "Music", "venue": "Hall", "starts_at": start, "ends_at": end,
        "effective_end": end, "hype_count": hype, "min_price": price, "max_price": price,
        **extra,
    }


@pytest.fixture()
def rpc(db):
    """Python stand-ins for the two aggregate SQL functions (migration 0009)."""
    def tier_sold_counts(p_event_ids):
        sold = {}
        for t in db.rows("tickets"):
            if t["event_id"] in p_event_ids and t["status"] in ("issued", "scanned", "used", "theft_reported"):
                sold[t["ticket_tier_id"]] = sold.get(t["ticket_tier_id"], 0) + 1
        return [{"ticket_tier_id": k, "sold": v} for k, v in sold.items()]

    def event_review_stats(p_event_ids):
        by = {}
        for r in db.rows("event_reviews"):
            if r["event_id"] in p_event_ids:
                by.setdefault(r["event_id"], []).append(r["rating"])
        return [
            {"event_id": k, "review_count": len(v), "avg_rating": round(sum(v) / len(v), 1)}
            for k, v in by.items()
        ]

    db.rpcs["tier_sold_counts"] = tier_sold_counts
    db.rpcs["event_review_stats"] = event_review_stats


# --------------------------------------------------------------------------
# N+1: the number of queries must not grow with the number of events
# --------------------------------------------------------------------------
def _seed_many(db, org_id, n):
    events = [db.seed("events", _event(org_id, f"Event {i}", hours_ahead=10 + i, hype=i))[0] for i in range(n)]
    for e in events:
        tier = db.seed("ticket_tiers", {"event_id": e["id"], "name": "GA", "price": 100, "pool_capacity": 50})[0]
        db.seed("tickets", {"event_id": e["id"], "ticket_tier_id": tier["id"], "status": "issued", "owner_id": "u"})
    return events


def test_feed_query_count_is_constant(client, db, world, rpc):
    _seed_many(db, world.org["id"], 3)
    db.reset_calls()
    assert client.get("/events/feed?limit=60").status_code == 200
    small = db.round_trips

    cache.reset_for_tests()
    _seed_many(db, world.org["id"], 30)
    db.reset_calls()
    r = client.get("/events/feed?limit=60")
    assert len(r.json()["items"]) == 34  # 3 + 30 seeded here, plus the world's own event
    assert db.round_trips == small, "query count grew with the number of events (N+1)"
    assert small <= 6


def test_second_request_is_served_from_cache(client, db, world, rpc):
    _seed_many(db, world.org["id"], 5)
    first = client.get("/events/feed")
    assert first.headers["X-Cache"] == "MISS"

    db.reset_calls()
    second = client.get("/events/feed")
    assert second.headers["X-Cache"] == "HIT"
    assert db.round_trips == 0, "a cache hit for an anonymous viewer must not touch the database"
    assert second.json() == first.json()


def test_a_write_invalidates_the_cache(client, db, world, rpc):
    client.get("/events/feed")
    r = client.post(
        "/events",
        json={
            "org_group_id": world.org["id"], "title": "Fresh", "category": "Music", "venue": "X",
            "starts_at": _iso(72), "ends_at": _iso(76), "visibility": "public", "status": "live",
        },
        headers=world.h("manager"),
    )
    assert r.status_code == 200, r.text
    # create_event inserted via the fake, which has no trigger: set the column
    # the real trigger would.
    db.tables["events"][-1]["effective_end"] = _iso(76)
    after = client.get("/events/feed")
    assert after.headers["X-Cache"] == "MISS"
    assert "Fresh" in [i["title"] for i in after.json()["items"]]


def test_viewer_flags_are_not_shared_between_users(client, db, world, rpc):
    e = db.seed("events", _event(world.org["id"], "Hearted"))[0]
    db.seed("event_hypes", {"event_id": e["id"], "user_id": world.users["outsider"]["id"]})

    mine = client.get("/events/feed", headers=world.h("outsider")).json()["items"]
    theirs = client.get("/events/feed", headers=world.h("staff")).json()["items"]
    anon = client.get("/events/feed").json()["items"]

    pick = lambda items: next(i for i in items if i["id"] == e["id"])
    assert pick(mine)["is_hyped"] is True
    assert pick(theirs)["is_hyped"] is False
    assert pick(anon)["is_hyped"] is False


# --------------------------------------------------------------------------
# Cursor pagination
# --------------------------------------------------------------------------
@pytest.mark.parametrize("sort", ["trending", "date", "price-asc", "price-desc"])
def test_cursor_walks_every_event_exactly_once(client, db, world, rpc, sort):
    for i in range(11):
        # Duplicate sort keys on purpose: ties are where keyset bugs hide.
        db.seed("events", _event(world.org["id"], f"E{i}", hours_ahead=10 + (i // 3), hype=i // 4, price=(i // 3) * 100))

    seen, cursor = [], None
    for _ in range(10):
        url = f"/events/feed?sort={sort}&limit=4" + (f"&cursor={cursor}" if cursor else "")
        body = client.get(url).json()
        seen += [i["id"] for i in body["items"]]
        cursor = body["next_cursor"]
        if not cursor:
            break

    total = len(db.rows("events"))  # the 11 above plus the world fixture's own event
    assert len(seen) == total
    assert len(set(seen)) == total, "a row appeared on two pages"


def test_trending_orders_by_hype(client, db, world, rpc):
    for i, hype in enumerate([3, 9, 1]):
        db.seed("events", _event(world.org["id"], f"H{hype}", hours_ahead=10 + i, hype=hype))
    titles = [i["title"] for i in client.get("/events/feed?sort=trending").json()["items"]]
    assert titles[:3] == ["H9", "H3", "H1"]  # then the world's own zero-hype event


def test_cursor_for_another_sort_is_rejected(client, db, world, rpc):
    for i in range(3):
        db.seed("events", _event(world.org["id"], f"E{i}", hype=i))
    cursor = client.get("/events/feed?sort=trending&limit=1").json()["next_cursor"]
    assert client.get(f"/events/feed?sort=date&limit=1&cursor={cursor}").status_code == 400
    assert client.get("/events/feed?cursor=garbage").status_code == 400


def test_unknown_sort_is_rejected(client, world):
    assert client.get("/events/feed?sort=chaos").status_code == 422


# --------------------------------------------------------------------------
# What must never appear
# --------------------------------------------------------------------------
def test_finished_and_hidden_events_are_not_listed(client, db, world, rpc):
    org = world.org["id"]
    db.seed("events", _event(org, "Upcoming"))
    db.seed("events", _event(org, "Over", hours_ahead=-30))                      # ended yesterday
    db.seed("events", _event(org, "Expired", status="expired"))
    db.seed("events", _event(org, "Draft", status="draft"))
    db.seed("events", _event(org, "Completed", status="completed", hours_ahead=-30))
    db.seed("events", _event(org, "Private", visibility="private"))
    db.seed("events", _event(org, "CollegeOnly", visibility="college_only"))

    titles = {i["title"] for i in client.get("/events/feed").json()["items"]}
    assert titles == {"Upcoming", "HackSprint"}  # HackSprint is the world fixture's live event


def test_event_that_just_ended_disappears_without_waiting_for_the_job(client, db, world, rpc):
    """The feed filters on time, so 'immediately' does not depend on a cron."""
    e = db.seed("events", _event(world.org["id"], "Ending", status="live"))[0]
    assert "Ending" in [i["title"] for i in client.get("/events/feed").json()["items"]]

    cache.reset_for_tests()
    db.tables["events"][-1]["effective_end"] = _iso(-0.1)
    assert "Ending" not in [i["title"] for i in client.get("/events/feed").json()["items"]]


def test_search_matches_title_and_venue_and_ignores_filter_syntax(client, db, world, rpc):
    org = world.org["id"]
    db.seed("events", _event(org, "Jazz Night", venue="Open Air Theatre"))
    db.seed("events", _event(org, "Chess Open", venue="Library"))
    db.seed("events", _event(org, "Secret", visibility="private", venue="Library"))

    titles = lambda q: {i["title"] for i in client.get("/events/feed", params={"q": q}).json()["items"]}
    assert titles("jazz") == {"Jazz Night"}
    assert titles("library") == {"Chess Open"}
    # A comma/paren would otherwise let the caller append their own condition.
    assert "Secret" not in titles("zzz,visibility.eq.private")
    assert "Secret" not in titles("x),visibility.eq.private,(y")


def test_suggest_returns_lean_rows(client, db, world, rpc):
    db.seed("events", _event(world.org["id"], "Jazz Night", hype=5))
    body = client.get("/events/suggest", params={"q": "jaz"}).json()
    assert [i["title"] for i in body["items"]] == ["Jazz Night"]
    assert set(body["items"][0]) <= {"id", "title", "venue", "category", "starts_at"}
    assert client.get("/events/suggest", params={"q": "j"}).status_code == 422


# --------------------------------------------------------------------------
# Visibility of a single event (was: any event, by id, to anyone)
# --------------------------------------------------------------------------
def test_draft_is_hidden_from_the_public_but_visible_to_its_team(client, db, world, rpc):
    draft = db.seed("events", _event(world.org["id"], "Unannounced", status="draft"))[0]
    url = f"/events/{draft['id']}"
    assert client.get(url).status_code == 404
    assert client.get(url, headers=world.h("outsider")).status_code == 404
    assert client.get(url, headers=world.h("staff")).status_code == 200
    assert client.get(url, headers=world.h("root")).status_code == 200
    assert client.get(f"{url}/tiers").status_code == 404


def test_private_event_is_visible_to_ticket_holders_only(client, db, world, rpc):
    ev = db.seed("events", _event(world.org["id"], "Invite only", visibility="private"))[0]
    url = f"/events/{ev['id']}"
    assert client.get(url).status_code == 404
    assert client.get(url, headers=world.h("outsider")).status_code == 404
    db.seed("tickets", {"event_id": ev["id"], "owner_id": world.users["outsider"]["id"], "status": "issued"})
    assert client.get(url, headers=world.h("outsider")).status_code == 200


def test_college_only_event_needs_a_verified_student_of_that_college(client, db, world, rpc):
    college = db.seed("colleges", {"name": "IIT"})[0]
    ev = db.seed("events", _event(world.org["id"], "Campus", visibility="college_only", college_id=college["id"]))[0]
    url = f"/events/{ev['id']}"

    assert client.get(url).status_code == 404
    student = world.users["outsider"]
    student.update(college_id=college["id"])
    row = next(u for u in db.rows("users") if u["id"] == student["id"])
    row["college_id"] = college["id"]
    assert client.get(url, headers=world.h("outsider")).status_code == 404  # not verified yet
    row["college_verified_at"] = "2026-01-01T00:00:00+00:00"
    assert client.get(url, headers=world.h("outsider")).status_code == 200


def test_expired_event_is_gone_for_the_public_but_not_for_ticket_holders(client, db, world, rpc):
    ev = db.seed("events", _event(world.org["id"], "Last month", status="expired", hours_ahead=-100))[0]
    url = f"/events/{ev['id']}"
    assert client.get(url).status_code == 404
    db.seed("tickets", {"event_id": ev["id"], "owner_id": world.users["outsider"]["id"], "status": "expired"})
    assert client.get(url, headers=world.h("outsider")).status_code == 200


def test_event_detail_is_cached_but_flags_are_per_viewer(client, db, world, rpc):
    ev = db.seed("events", _event(world.org["id"], "Popular"))[0]
    db.seed("event_wishlist", {"event_id": ev["id"], "user_id": world.users["outsider"]["id"]})
    url = f"/events/{ev['id']}"

    a = client.get(url, headers=world.h("outsider"))
    b = client.get(url, headers=world.h("staff"))
    assert a.json()["is_wishlisted"] is True
    assert b.json()["is_wishlisted"] is False
    assert b.headers["X-Cache"] == "HIT"


# --------------------------------------------------------------------------
# A cursor is input to a query language: it must be exactly what we issued
# --------------------------------------------------------------------------
_UUID = "00000000-0000-0000-0000-000000000001"


@pytest.mark.parametrize("sort, key, row_id", [
    ("trending", "5,id.neq.0", _UUID),                          # an extra condition smuggled in via the key
    ("trending", "5)),or(id.not.is.null", _UUID),
    ("trending", 5, "x),or(id.not.is.null,id.eq.1"),            # ...or via the id
    ("trending", 5, "not-a-uuid"),
    ("trending", "5", _UUID),                                   # numbers are numbers
    ("trending", True, _UUID),
    ("trending", None, _UUID),
    ("trending", float("nan"), _UUID),
    ("price-asc", [5], _UUID),
    ("date", "2026-01-01T00:00:00+00:00) or (x", _UUID),
    ("date", "yesterday", _UUID),
    ("date", 12345, _UUID),
])
def test_a_forged_cursor_is_rejected_before_it_reaches_the_query(client, db, world, rpc, sort, key, row_id):
    from app.routers.events import _encode_cursor

    db.reset_calls()
    r = client.get(f"/events/feed?sort={sort}&cursor={_encode_cursor(sort, key, row_id)}")
    assert r.status_code == 400, r.text
    assert ("events", "select") not in db.calls, "the bad cursor must not be sent to the database"


def test_a_hand_built_cursor_of_the_right_shape_still_works(client, db, world, rpc):
    from app.routers.events import _encode_cursor

    db.seed("events", _event(world.org["id"], "Only", hype=3))
    numeric = _encode_cursor("trending", 10, _UUID)
    assert client.get(f"/events/feed?sort=trending&cursor={numeric}").status_code == 200
    when = _encode_cursor("date", "2099-01-01T10:00:00.123456+00:00", _UUID)
    assert client.get(f"/events/feed?sort=date&cursor={when}").status_code == 200
