import os
import sys
from pathlib import Path

# Must be set before the app (and its settings) is imported.
os.environ.setdefault("JWT_SECRET", "test-jwt-secret-not-for-production")
os.environ.setdefault("SUPER_ADMIN_EMAILS", "root@festify.test")
os.environ.setdefault("UPSTASH_REDIS_REST_URL", "")  # force the in-memory store

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from types import SimpleNamespace  # noqa: E402

import pytest  # noqa: E402
from fastapi.testclient import TestClient  # noqa: E402
from jose import jwt  # noqa: E402

from tests.fakes import FakeSupabase  # noqa: E402


@pytest.fixture()
def db(monkeypatch):
    """A fresh fake database wired in as the Supabase client.

    get_supabase() builds its client with create_client() and caches it per
    thread; patching create_client and clearing the cache means every module
    -- however it imported get_supabase -- gets the fake.
    """
    from app.core import cache, supabase_client

    fake = FakeSupabase()
    monkeypatch.setattr(supabase_client, "create_client", lambda *a, **k: fake)
    if hasattr(supabase_client._local, "client"):
        del supabase_client._local.client
    cache.reset_for_tests()
    yield fake
    if hasattr(supabase_client._local, "client"):
        del supabase_client._local.client


@pytest.fixture()
def client(db):
    from app.main import app

    # raise_server_exceptions=False so a handler bug surfaces as the 500
    # the real server would return, with its message in the body.
    return TestClient(app, raise_server_exceptions=False)


def token_for(user_id: str) -> dict:
    from app.core.config import settings
    from app.core.security import JWT_ALGORITHM

    token = jwt.encode({"sub": user_id}, settings.jwt_secret, algorithm=JWT_ALGORITHM)
    return {"Authorization": f"Bearer {token}"}


@pytest.fixture()
def world(db):
    """A small organizer with one member of each role, plus an outsider."""
    users = {
        name: db.seed("users", {"email": f"{name}@x.test", "full_name": name.title()})[0]
        for name in ("owner", "manager", "staff", "security", "outsider")
    }
    # "root" matches SUPER_ADMIN_EMAILS, so is_super_admin() is true for it.
    users["root"] = db.seed("users", {"email": "root@festify.test", "full_name": "Root"})[0]

    org = db.seed("org_groups", {"name": "Techfest", "college_id": None, "trust_tier": "new"})[0]
    for name in ("owner", "manager", "staff", "security"):
        db.seed(
            "org_member_roles",
            {"org_group_id": org["id"], "user_id": users[name]["id"], "role": name},
        )

    event = db.seed(
        "events",
        {
            "org_group_id": org["id"],
            "title": "HackSprint",
            "status": "live",
            "visibility": "public",
            "category": "Hackathon",
            "venue": "Main Hall",
            "starts_at": "2099-01-01T10:00:00+00:00",
            "ends_at": "2099-01-01T18:00:00+00:00",
            "effective_end": "2099-01-01T18:00:00+00:00",
            "hype_count": 0,
            "min_price": 0,
            "max_price": 0,
        },
    )[0]

    return SimpleNamespace(users=users, org=org, event=event, h=lambda n: token_for(users[n]["id"]))
