"""Run the real API against an in-memory database, seeded with demo data.

    python scripts/dev_fake_server.py            # http://localhost:8000

For looking at the frontend (or demoing it) without Supabase, Redis, Google
sign-in or any credentials. Nothing here touches a network or a real
account: the database is the same in-memory fake the tests use, so it is
empty again on every start.

It prints a bearer token for one user of each organizer role and a gate link
for the live event. To sign in as one of them, open the app and run in the
browser console:

    localStorage.setItem('festify_token', '<token>'); location.reload()
"""
import os
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

os.environ.setdefault("JWT_SECRET", "dev-only-not-a-secret")
os.environ.setdefault("SUPER_ADMIN_EMAILS", "root@festify.test")
os.environ.setdefault("UPSTASH_REDIS_REST_URL", "")
os.environ.setdefault("EXPIRY_JOB_ENABLED", "false")
sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from jose import jwt  # noqa: E402

from app.core import supabase_client  # noqa: E402
from app.core.config import settings  # noqa: E402
from app.core.security import JWT_ALGORITHM  # noqa: E402
from tests.fakes import FakeSupabase  # noqa: E402

PORT = int(os.environ.get("PORT", "8000"))
now = datetime.now(timezone.utc)
iso = lambda **d: (now + timedelta(**d)).isoformat()  # noqa: E731

db = FakeSupabase()
supabase_client.create_client = lambda *a, **k: db


def install_rpcs():
    SOLD = ("issued", "scanned", "used", "theft_reported")

    def tier_sold_counts(p_event_ids):
        out = {}
        for t in db.rows("tickets"):
            if t["event_id"] in p_event_ids and t["status"] in SOLD:
                out[t["ticket_tier_id"]] = out.get(t["ticket_tier_id"], 0) + 1
        return [{"ticket_tier_id": k, "sold": v} for k, v in out.items()]

    def event_review_stats(p_event_ids):
        by = {}
        for r in db.rows("event_reviews"):
            if r["event_id"] in p_event_ids:
                by.setdefault(r["event_id"], []).append(r["rating"])
        return [{"event_id": k, "review_count": len(v), "avg_rating": round(sum(v) / len(v), 1)} for k, v in by.items()]

    def event_sales_totals(p_event_ids):
        out = {}
        for t in db.rows("tickets"):
            if t["event_id"] in p_event_ids and t["status"] in SOLD + ("expired",):
                row = out.setdefault(t["event_id"], {"event_id": t["event_id"], "tickets_sold": 0, "revenue": 0.0})
                row["tickets_sold"] += 1
                row["revenue"] += float(t.get("price_paid") or 0)
        return list(out.values())

    db.rpcs.update(tier_sold_counts=tier_sold_counts, event_review_stats=event_review_stats,
                   event_sales_totals=event_sales_totals)


def seed():
    college = db.seed("colleges", {"name": "IIT Bombay", "domain": "iitb.ac.in"})[0]
    users = {
        n: db.seed("users", {"email": f"{n}@festify.test", "full_name": f"{n.title()} Demo", "college_id": college["id"],
                             "college_verified_at": iso(days=-30), "lifetime_events_attended": i * 3})[0]
        for i, n in enumerate(["owner", "manager", "staff", "security", "attendee"])
    }
    users["root"] = db.seed("users", {"email": "root@festify.test", "full_name": "Root Admin"})[0]

    org = db.seed("org_groups", {"name": "TechFest IITB", "college_id": college["id"], "trust_tier": "verified",
                                 "score": 4200, "successful_event_count": 6})[0]
    for n in ("owner", "manager", "staff", "security"):
        db.seed("org_member_roles", {"org_group_id": org["id"], "user_id": users[n]["id"], "role": n})

    specs = [
        ("HackSprint 2026", "Hackathon", 6, 799, 240), ("Neon Nights DJ Set", "Music", 3, 499, 410),
        ("Campus Stand-up Open Mic", "Comedy", 9, 0, 95), ("Inter-College Football Cup", "Sports", 14, 150, 180),
        ("Design Systems Workshop", "Workshop", 5, 299, 60), ("Rangmanch Theatre Festival", "Theatre", 20, 250, 130),
        ("Founders Talk: From Dorm to Series A", "Talk", 11, 0, 75), ("Spring Cultural Fest", "Cultural", 30, 350, 320),
        ("Midnight Rooftop Party", "Party", 2, 999, 150), ("AI Hack Night", "Hackathon", 17, 0, 88),
    ]
    events = []
    for i, (title, cat, days, price, hype) in enumerate(specs):
        start, end = iso(days=days, hours=18 - 12), iso(days=days, hours=24 - 12)
        e = db.seed("events", {
            "org_group_id": org["id"], "college_id": college["id"], "title": title, "category": cat,
            "description": f"{title}: the best of {cat.lower()} on campus.", "venue": ["Main Auditorium", "Lawns", "Sports Complex", "LT-1"][i % 4],
            "status": "on_sale" if i % 3 else "live", "visibility": "public", "starts_at": start, "ends_at": end,
            "effective_end": end, "hype_count": hype, "min_price": price, "max_price": price + (300 if price else 0),
            "capacity": 500, "waitlist_enabled": True,
        })[0]
        t1 = db.seed("ticket_tiers", {"event_id": e["id"], "name": "General", "price": price, "pool_capacity": 400, "valid_days": 1})[0]
        if price:
            db.seed("ticket_tiers", {"event_id": e["id"], "name": "VIP", "price": price + 300, "pool_capacity": 60, "valid_days": 1})
        for n in range(8 + i * 3):
            db.seed("tickets", {"event_id": e["id"], "ticket_tier_id": t1["id"], "owner_id": users["attendee"]["id"] if n == 0 else users["staff"]["id"],
                                "price_paid": price, "status": "issued", "verify_code": f"{i:02d}{n:02d}" + "ab" * 14})
        events.append(e)

    live = db.seed("events", {
        "org_group_id": org["id"], "college_id": college["id"], "title": "Tonight: Neon Finals (LIVE)", "category": "Music",
        "venue": "Main Arena", "status": "ongoing", "visibility": "public", "starts_at": iso(hours=-1), "ends_at": iso(hours=4),
        "effective_end": iso(hours=4), "hype_count": 999, "min_price": 200, "max_price": 200, "capacity": 300,
        "qr_revealed_at": iso(hours=-2), "gate_opened_at": iso(hours=-1),
    })[0]
    tier = db.seed("ticket_tiers", {"event_id": live["id"], "name": "General", "price": 200, "pool_capacity": 300, "valid_days": 1})[0]
    for n, name in enumerate(["Aarav Sharma", "Diya Mehta", "Kabir Rao", "Meera Iyer", "Rohan Das"]):
        owner = db.seed("users", {"email": f"guest{n}@x.test", "full_name": name})[0]
        db.seed("tickets", {"event_id": live["id"], "ticket_tier_id": tier["id"], "owner_id": owner["id"],
                            "price_paid": 200, "status": "issued", "verify_code": f"ff{n:02d}" + "cd" * 14})
    db.seed("ticket_scans", {"ticket_id": db.rows("tickets")[-1]["id"], "event_id": live["id"], "day_number": 1,
                             "scanned_at": iso(minutes=-20), "gate_label": "North gate", "source": "online"})
    return users, org, live


install_rpcs()
users, org, live = seed()

# A gate link for the live event, created the way the dashboard creates one.
from app.services import gate as gate_service  # noqa: E402

link = gate_service.create_gate_link(db, live, label="North gate", created_by=users["manager"]["id"], with_pin=True)

tok = lambda u: jwt.encode({"sub": users[u]["id"]}, settings.jwt_secret, algorithm=JWT_ALGORITHM)  # noqa: E731
print("\n=== Festify dev server (in-memory database) ===")
print(f"API            http://localhost:{PORT}      (docs at /docs)")
print(f"Organizer      {org['id']}")
print(f"Live event     {live['id']}")
print(f"Gate link      /gate/{live['id']}#t={link['token']}")
print(f"Gate PIN       {link['pin']}")
for u in ("owner", "manager", "staff", "security", "attendee", "root"):
    print(f"token[{u:<8}] {tok(u)}")
print("================================================\n", flush=True)

import uvicorn  # noqa: E402

from app.main import app  # noqa: E402

uvicorn.run(app, host="127.0.0.1", port=PORT, log_level="warning")
