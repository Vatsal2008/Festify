"""Before/after for the public events feed, measured on the in-memory fake.

    python scripts/bench_feed.py

"Before" is a faithful copy of how GET /events worked until migration 0009:
select every column of up to 60 events, then download every ticket, hype
and review row for them and count in Python. "After" is the current code:
aggregate RPCs, a maintained hype_count column, lean columns, and the cache.

This measures database *work* -- round trips and rows sent back -- which is
what grows with data. It cannot measure network latency; run
scripts/bench_api.py against a real deployment for p95.
"""
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

os.environ.setdefault("JWT_SECRET", "bench")
os.environ.setdefault("UPSTASH_REDIS_REST_URL", "")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from fastapi import Response  # noqa: E402

from app.core import cache, supabase_client  # noqa: E402
from tests.fakes import FakeSupabase  # noqa: E402

EVENTS, TIERS_PER_EVENT, TICKETS_PER_EVENT, HYPES_PER_EVENT, REVIEWS_PER_EVENT = 24, 3, 400, 150, 30
PUBLIC = ["live", "early_access", "on_sale", "sold_out", "ongoing", "completed"]


def build() -> FakeSupabase:
    db = FakeSupabase()
    org = db.seed("org_groups", {"name": "Org", "trust_tier": "verified", "score": 10})[0]
    now = datetime.now(timezone.utc)
    for i in range(EVENTS):
        start, end = (now + timedelta(days=2 + i)).isoformat(), (now + timedelta(days=2 + i, hours=4)).isoformat()
        event = db.seed("events", {
            "org_group_id": org["id"], "title": f"Event {i}", "description": "x" * 600, "category": "Music",
            "venue": "Hall", "status": "live", "visibility": "public", "starts_at": start, "ends_at": end,
            "effective_end": end, "min_price": 100, "max_price": 300, "hype_count": HYPES_PER_EVENT,
        })[0]
        tiers = [
            db.seed("ticket_tiers", {"event_id": event["id"], "name": f"T{t}", "price": 100 * (t + 1), "pool_capacity": 500})[0]
            for t in range(TIERS_PER_EVENT)
        ]
        db.seed("tickets", *[
            {"event_id": event["id"], "ticket_tier_id": tiers[n % TIERS_PER_EVENT]["id"], "status": "issued", "owner_id": "u"}
            for n in range(TICKETS_PER_EVENT)
        ])
        db.seed("event_hypes", *[{"event_id": event["id"], "user_id": f"u{n}"} for n in range(HYPES_PER_EVENT)])
        db.seed("event_reviews", *[{"event_id": event["id"], "rating": 4 + (n % 2)} for n in range(REVIEWS_PER_EVENT)])

    def tier_sold_counts(p_event_ids):
        sold = {}
        for t in db.rows("tickets"):
            if t["event_id"] in p_event_ids:
                sold[t["ticket_tier_id"]] = sold.get(t["ticket_tier_id"], 0) + 1
        return [{"ticket_tier_id": k, "sold": v} for k, v in sold.items()]

    def event_review_stats(p_event_ids):
        by = {}
        for r in db.rows("event_reviews"):
            if r["event_id"] in p_event_ids:
                by.setdefault(r["event_id"], []).append(r["rating"])
        return [{"event_id": k, "review_count": len(v), "avg_rating": sum(v) / len(v)} for k, v in by.items()]

    db.rpcs["tier_sold_counts"], db.rpcs["event_review_stats"] = tier_sold_counts, event_review_stats
    return db


def legacy_list_events(sb) -> None:
    """The pre-0009 GET /events + _enrich_events, query for query."""
    events = (
        sb.table("events").select("*").eq("visibility", "public").in_("status", PUBLIC)
        .order("starts_at").limit(60).execute().data
    )
    ids = [e["id"] for e in events]
    sb.table("org_groups").select("*").in_("id", list({e["org_group_id"] for e in events})).execute()
    tiers = sb.table("ticket_tiers").select("*").in_("event_id", ids).execute().data
    sb.table("tickets").select("ticket_tier_id").in_("ticket_tier_id", [t["id"] for t in tiers]).in_(
        "status", ["issued", "scanned"]).execute()
    sb.table("event_hypes").select("event_id, user_id").in_("event_id", ids).execute()
    sb.table("event_media").select("event_id, storage_path, placement, sort_order, kind").in_("event_id", ids).eq(
        "status", "active").in_("placement", ["cover", "gallery"]).order("sort_order").execute()
    sb.table("event_reviews").select("event_id, rating").in_("event_id", ids).execute()


def measure(label: str, db: FakeSupabase, fn, repeat: int = 1) -> tuple[int, int]:
    supabase_client.create_client = lambda *a, **k: db
    if hasattr(supabase_client._local, "client"):
        del supabase_client._local.client
    cache.reset_for_tests()
    db.reset_calls()
    for _ in range(repeat):
        fn()
    print(f"{label:<46} {db.round_trips:>3} queries   {db.rows_read:>7,} rows read")
    return db.round_trips, db.rows_read


def new_feed():
    from app.routers import events

    events._public_feed(
        Response(), None, q=None, category=None, sort="trending", college_id=None, cursor=None, limit=24
    )


if __name__ == "__main__":
    print(f"{EVENTS} events, each with {TICKETS_PER_EVENT} tickets, {HYPES_PER_EVENT} hypes, {REVIEWS_PER_EVENT} reviews\n")
    db = build()
    before = measure("BEFORE  one request", db, lambda: legacy_list_events(supabase_client.get_supabase()))
    cold = measure("AFTER   one request, cold cache", db, new_feed)
    both = measure("AFTER   two requests (2nd is a cache hit)", db, new_feed, repeat=2)
    print(f"\nrows read per request:  {before[1]:,} -> {cold[1]:,}  ({before[1] / max(cold[1], 1):.0f}x fewer)")
    print(f"database cost of the 2nd request: {both[0] - cold[0]} queries, {both[1] - cold[1]} rows")
