"""Refund policy on event creation: default, presets, custom checks."""
from datetime import datetime, timedelta, timezone

import pytest

from app.services.refund_policy import PRESETS
from tests.conftest import auth


def _iso(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


@pytest.fixture
def owner_org(db):
    owner = db.add("users", email="o@test.dev")
    org = db.add("org_groups", name="Org", college_id=None)
    db.add("org_member_roles", org_group_id=org["id"], user_id=owner["id"], role="leader")
    return owner, org


def _create(app_client, owner_org, **extra):
    owner, org = owner_org
    return app_client.post("/events", headers=auth(owner["id"]), json={
        "org_group_id": org["id"], "title": "Fest", "category": "Music",
        "starts_at": _iso(days=10), "status": "on_sale", **extra,
    })


def _stored(db):
    return db.tables["events"][-1]["refund_policy"]


def test_no_choice_gets_the_standard_default(app_client, db, owner_org):
    r = _create(app_client, owner_org)
    assert r.status_code == 200, r.text
    assert _stored(db) == {"preset": "standard", "tiers": PRESETS["standard"]}
    assert r.json()["refund_policy"]["preset"] == "standard"


@pytest.mark.parametrize("preset", ["flexible", "strict", "none"])
def test_presets_store_their_own_tiers(app_client, db, owner_org, preset):
    # Tiers sent with a preset are ignored: the preset defines them.
    r = _create(app_client, owner_org, refund_policy={
        "preset": preset, "tiers": [{"hours_before": 1, "percent": 100}],
    })
    assert r.status_code == 200, r.text
    assert _stored(db) == {"preset": preset, "tiers": PRESETS[preset]}


def test_custom_tiers_are_stored_earliest_first(app_client, db, owner_org):
    r = _create(app_client, owner_org, refund_policy={"preset": "custom", "tiers": [
        {"hours_before": 48, "percent": 50},
        {"hours_before": 240, "percent": 100},
    ]})
    assert r.status_code == 200, r.text
    assert _stored(db) == {"preset": "custom", "tiers": [
        {"hours_before": 240, "percent": 100},
        {"hours_before": 48, "percent": 50},
    ]}


@pytest.mark.parametrize("tiers, message", [
    ([], "at least one"),
    ([{"hours_before": 24, "percent": 0}], "between 1% and 100%"),
    ([{"hours_before": 24, "percent": 120}], "between 1% and 100%"),
    ([{"hours_before": -1, "percent": 50}], "between 0 hours"),
    ([{"hours_before": 24, "percent": 50}, {"hours_before": 24, "percent": 40}], "same time"),
    ([{"hours_before": 240, "percent": 50}, {"hours_before": 24, "percent": 100}], "cannot refund more"),
])
def test_bad_custom_policies_are_refused(app_client, db, owner_org, tiers, message):
    r = _create(app_client, owner_org, refund_policy={"preset": "custom", "tiers": tiers})
    assert r.status_code == 422
    assert message in r.json()["detail"]
    assert not db.tables.get("events")


def test_unknown_preset_is_refused(app_client, db, owner_org):
    r = _create(app_client, owner_org, refund_policy={"preset": "generous"})
    assert r.status_code == 422
    assert "custom" in r.json()["detail"]


def test_custom_follows_the_admin_limits(app_client, db, owner_org):
    db.add("scoring_config", key="max_refund_tiers", value=2)
    db.add("scoring_config", key="min_refund_floor_pct", value=30)
    three = [{"hours_before": h, "percent": 100} for h in (300, 200, 100)]
    r = _create(app_client, owner_org, refund_policy={"preset": "custom", "tiers": three})
    assert r.status_code == 422 and "at most 2" in r.json()["detail"]

    low = [{"hours_before": 100, "percent": 20}]
    r = _create(app_client, owner_org, refund_policy={"preset": "custom", "tiers": low})
    assert r.status_code == 422 and "at least 30%" in r.json()["detail"]

    ok = [{"hours_before": 100, "percent": 30}]
    assert _create(app_client, owner_org, refund_policy={"preset": "custom", "tiers": ok}).status_code == 200


def test_refund_limits_fill_in_defaults(app_client, db):
    assert app_client.get("/events/refund-limits").json() == {"max_tiers": 4, "floor_pct": 0}
    db.add("scoring_config", key="max_refund_tiers", value=3)
    assert app_client.get("/events/refund-limits").json() == {"max_tiers": 3, "floor_pct": 0}


@pytest.mark.parametrize("hours_left, expected", [
    (400, 100), (168, 100), (167.9, 75), (72, 75), (30, 50), (24, 50), (23.5, 0), (0, 0), (-5, 0),
])
def test_percent_at_follows_the_windows(hours_left, expected):
    from app.services.refund_policy import percent_at
    assert percent_at({"preset": "standard", "tiers": PRESETS["standard"]}, hours_left) == expected


def test_percent_at_edge_policies():
    from app.services.refund_policy import percent_at
    assert percent_at({"preset": "none", "tiers": []}, 1000) == 0
    assert percent_at(None, 200) == 100  # no stored policy: the default
    # A last window at 0 hours refunds right up to the start.
    assert percent_at({"preset": "custom", "tiers": [{"hours_before": 0, "percent": 25}]}, 0.1) == 25
