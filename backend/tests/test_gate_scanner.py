"""Offline gate scanner: signatures, gate tokens, sync, manifest, live feed."""
import base64
import hashlib
import json
import uuid
from datetime import datetime, timedelta, timezone

import pytest

from app import authz
from app.core import qr_signing
from app.core.config import settings
from app.routers import gate_scanner
from app.services import gate_scans
from tests.conftest import auth


def _iso(**delta):
    return (datetime.now(timezone.utc) + timedelta(**delta)).isoformat()


@pytest.fixture
def keys(monkeypatch):
    seed, public = qr_signing.generate_keypair()
    monkeypatch.setattr(settings, "qr_signing_private_key", seed)
    monkeypatch.setattr(settings, "qr_signing_key_id", "k1")
    monkeypatch.setattr(settings, "qr_verify_public_keys", "")
    return {"seed": seed, "public": public}


@pytest.fixture
def gate(db, redis, keys):
    db.unique["gate_scan_log"] = [("client_scan_id",)]
    db.unique["gate_tokens"] = [("token_hash",)]
    org = db.add("org_groups", name="Org")
    owner = db.add("users", email="owner@test.dev")
    db.add("org_member_roles", org_group_id=org["id"], user_id=owner["id"], role="leader")
    event = db.add("events", org_group_id=org["id"], title="Fest", status="ongoing",
                   starts_at=_iso(hours=-2), ends_at=_iso(hours=6),
                   gate_opened_at=_iso(hours=-1), qr_revealed_at=_iso(hours=-1))
    tier = db.add("ticket_tiers", event_id=event["id"], name="GA", price=100, valid_days=1)
    tickets = [
        db.add("tickets", event_id=event["id"], ticket_tier_id=tier["id"], owner_id=owner["id"],
               status="issued", verify_code=uuid.uuid4().hex)
        for _ in range(3)
    ]
    return {"org": org, "owner": owner, "event": event, "tier": tier, "tickets": tickets}


def _qr(gate, i=0):
    t = gate["tickets"][i]
    return qr_signing.sign_ticket(t, gate["event"], 1)


def _token(app_client, gate, label="Main door"):
    r = app_client.post(f"/events/{gate['event']['id']}/gate-tokens", json={"label": label},
                        headers=auth(gate["owner"]["id"]))
    assert r.status_code == 200, r.text
    return r.json()


def _scan(code, minutes_ago=0, scan_id=None, device="dev-1", day=1):
    return {
        "client_scan_id": scan_id or str(uuid.uuid4()),
        "code": code,
        "scanned_at": _iso(minutes=-minutes_ago),
        "day_number": day,
        "device_id": device,
        "gate_id": "north",
    }


def _sync(app_client, gate, token, scans):
    return app_client.post(f"/gate-scanner/{gate['event']['id']}/sync", json={"scans": scans},
                           headers={"X-Gate-Token": token})


# ── Ed25519 ───────────────────────────────────────────────────────

def test_signed_payload_round_trip(gate):
    payload = qr_signing.verify(_qr(gate))
    assert payload.ticket_id == gate["tickets"][0]["id"]
    assert payload.event_id == gate["event"]["id"] and payload.kid == "k1"


def test_tampered_payload_is_rejected(gate):
    prefix, body, sig = _qr(gate).split(".")
    data = json.loads(qr_signing.b64d(body))
    data["t"] = gate["tickets"][1]["id"]  # claim a different ticket
    forged = qr_signing.b64e(json.dumps(data, separators=(",", ":")).encode())
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(f"{prefix}.{forged}.{sig}")
    assert e.value.reason == "bad_signature"


def test_tampered_signature_is_rejected(gate):
    prefix, body, sig = _qr(gate).split(".")
    raw = bytearray(qr_signing.b64d(sig))
    raw[0] ^= 1
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(f"{prefix}.{body}.{qr_signing.b64e(bytes(raw))}")
    assert e.value.reason == "bad_signature"


def test_unknown_kid_is_rejected(gate, monkeypatch):
    seed, _ = qr_signing.generate_keypair()
    monkeypatch.setattr(settings, "qr_signing_private_key", seed)
    monkeypatch.setattr(settings, "qr_signing_key_id", "rogue")
    code = _qr(gate)
    monkeypatch.setattr(settings, "qr_signing_key_id", "k1")
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(code)
    assert e.value.reason == "unknown_key"


def test_known_kid_with_wrong_key_is_rejected(gate, monkeypatch, keys):
    seed, _ = qr_signing.generate_keypair()
    monkeypatch.setattr(settings, "qr_signing_private_key", seed)  # signs as "k1" with another key
    code = _qr(gate)
    monkeypatch.setattr(settings, "qr_signing_private_key", keys["seed"])
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(code)
    assert e.value.reason == "bad_signature"


def test_rotation_keeps_old_codes_valid(gate, monkeypatch, keys):
    old_code = _qr(gate)
    seed, _ = qr_signing.generate_keypair()
    monkeypatch.setattr(settings, "qr_signing_private_key", seed)
    monkeypatch.setattr(settings, "qr_signing_key_id", "k2")
    monkeypatch.setattr(settings, "qr_verify_public_keys", f"k1:{keys['public']}")
    assert qr_signing.verify(old_code).kid == "k1"
    assert qr_signing.verify(_qr(gate)).kid == "k2"


def test_validity_window(gate):
    payload = qr_signing.verify(_qr(gate))
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(_qr(gate), at=payload.not_before - 1)
    assert e.value.reason == "not_yet_valid"
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(_qr(gate), at=payload.not_after + 1)
    assert e.value.reason == "expired"


@pytest.mark.parametrize("junk", ["", "F1.", "F1.a.b", "F2.x.y", "hello"])
def test_malformed(junk, keys):
    with pytest.raises(qr_signing.QrError) as e:
        qr_signing.verify(junk)
    assert e.value.reason == "malformed"


# ── gate tokens ───────────────────────────────────────────────────

@pytest.mark.parametrize("role,status", [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403)])
def test_only_owner_or_manager_creates_links(app_client, db, gate, role, status):
    user = db.add("users", email=f"{role}@x.dev")
    db.add("org_member_roles", org_group_id=gate["org"]["id"], user_id=user["id"], role=authz.STORAGE_ROLE[role])
    r = app_client.post(f"/events/{gate['event']['id']}/gate-tokens", json={}, headers=auth(user["id"]))
    assert r.status_code == status


def test_token_is_long_hashed_and_shown_once(app_client, db, gate):
    created = _token(app_client, gate)
    token = created["token"]
    assert len(base64.urlsafe_b64decode(token + "==")) >= 16  # >= 128 bits
    assert created["path"] == f"/gate/{gate['event']['id']}#t={token}"
    row = db.tables["gate_tokens"][0]
    assert row["token_hash"] == hashlib.sha256(token.encode()).hexdigest()
    assert token not in json.dumps(db.tables)  # nowhere in the database, audit log included
    listed = app_client.get(f"/events/{gate['event']['id']}/gate-tokens", headers=auth(gate["owner"]["id"])).json()
    assert "token" not in listed[0] and "token_hash" not in listed[0]
    assert row["expires_at"] > gate["event"]["ends_at"]


def test_token_works_for_its_event_only(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    assert app_client.get(f"/gate-scanner/{gate['event']['id']}/manifest", headers={"X-Gate-Token": token}).status_code == 200
    other = db.add("events", org_group_id=gate["org"]["id"], title="Other", starts_at=_iso(hours=1), ends_at=_iso(hours=5))
    r = app_client.get(f"/gate-scanner/{other['id']}/manifest", headers={"X-Gate-Token": token})
    assert r.status_code == 401


def test_token_is_not_a_login(app_client, gate):
    """Scanner endpoints only: elsewhere it is not a credential at all."""
    token = _token(app_client, gate)["token"]
    for path in (f"/events/{gate['event']['id']}/gate", "/users/me/tickets", "/auth/my-roles"):
        # No Authorization header: FastAPI's bearer scheme answers 403.
        assert app_client.get(path, headers={"X-Gate-Token": token}).status_code in (401, 403)
        assert app_client.get(path, headers={"Authorization": f"Bearer {token}"}).status_code == 401


def test_revoked_and_expired_tokens_fail(app_client, db, gate):
    created = _token(app_client, gate)
    url = f"/gate-scanner/{gate['event']['id']}/manifest"
    r = app_client.delete(f"/events/{gate['event']['id']}/gate-tokens/{created['id']}", headers=auth(gate["owner"]["id"]))
    assert r.status_code == 200
    r = app_client.get(url, headers={"X-Gate-Token": created["token"]})
    assert r.status_code == 401 and r.json()["detail"]["code"] == "gate_token_invalid"

    second = _token(app_client, gate)
    db.tables["gate_tokens"][-1]["expires_at"] = _iso(minutes=-1)
    assert app_client.get(url, headers={"X-Gate-Token": second["token"]}).status_code == 401


def test_cannot_create_link_after_event(app_client, db, gate):
    gate["event"]["ends_at"] = _iso(days=-2)
    gate["event"]["starts_at"] = _iso(days=-2, hours=-4)
    r = app_client.post(f"/events/{gate['event']['id']}/gate-tokens", json={}, headers=auth(gate["owner"]["id"]))
    assert r.status_code == 409


def test_rate_limited_per_token(app_client, gate, monkeypatch):
    monkeypatch.setattr(gate_scanner, "RATE_PER_MINUTE", 3)
    token = _token(app_client, gate)["token"]
    url = f"/gate-scanner/{gate['event']['id']}/alerts"
    codes = [app_client.get(url, headers={"X-Gate-Token": token}).status_code for _ in range(4)]
    assert codes == [200, 200, 200, 429]


def test_guessing_tokens_is_rate_limited_per_ip(app_client, gate, monkeypatch):
    monkeypatch.setattr(gate_scanner, "BAD_TOKEN_LIMIT", 3)
    url = f"/gate-scanner/{gate['event']['id']}/manifest"
    codes = [app_client.get(url, headers={"X-Gate-Token": f"guess-{i}"}).status_code for i in range(4)]
    assert codes == [401, 401, 401, 429]


def test_signed_in_staff_can_scan_without_a_link(app_client, db, gate):
    staff = db.add("users", email="s@x.dev")
    db.add("org_member_roles", org_group_id=gate["org"]["id"], user_id=staff["id"], role="ticket_checker")
    assert app_client.get(f"/gate-scanner/{gate['event']['id']}/manifest", headers=auth(staff["id"])).status_code == 200
    outsider = db.add("users", email="o@x.dev")
    assert app_client.get(f"/gate-scanner/{gate['event']['id']}/manifest", headers=auth(outsider["id"])).status_code == 403


# ── sync ──────────────────────────────────────────────────────────

def test_admit_then_replay_is_idempotent(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    batch = [_scan(_qr(gate), minutes_ago=1)]
    first = _sync(app_client, gate, token, batch).json()
    assert first["results"][0]["outcome"] == "admitted"
    assert first["checked_in"] == 1
    again = _sync(app_client, gate, token, batch).json()
    assert again["results"][0]["outcome"] == "admitted" and again["results"][0]["replayed"] is True
    assert len(db.tables["ticket_scans"]) == 1 and len(db.tables["gate_scan_log"]) == 1
    assert gate["tickets"][0]["status"] == "scanned"


def test_earliest_scan_wins_across_devices(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    code = _qr(gate)
    early, late = str(uuid.uuid4()), str(uuid.uuid4())
    # The later scan reaches the server first...
    r1 = _sync(app_client, gate, token, [_scan(code, minutes_ago=2, scan_id=late, device="B")]).json()
    assert r1["results"][0]["outcome"] == "admitted"
    # ...then the device that scanned earlier comes back online.
    r2 = _sync(app_client, gate, token, [_scan(code, minutes_ago=5, scan_id=early, device="A")]).json()
    assert r2["results"][0]["outcome"] == "admitted"

    admission = db.tables["ticket_scans"]
    assert len(admission) == 1 and admission[0]["client_scan_id"] == early and admission[0]["device_id"] == "A"
    log = {row["client_scan_id"]: row for row in db.tables["gate_scan_log"]}
    assert log[late]["outcome"] == "duplicate" and log[late]["duplicate_of"] == early
    alerts = app_client.get(f"/gate-scanner/{gate['event']['id']}/alerts", headers={"X-Gate-Token": token}).json()
    assert [a["client_scan_id"] for a in alerts] == [late]


def test_later_scan_is_the_duplicate(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    code = _qr(gate)
    res = _sync(app_client, gate, token, [
        _scan(code, minutes_ago=1, device="B"),
        _scan(code, minutes_ago=3, device="A"),  # out of order in the batch
    ]).json()["results"]
    assert [r["outcome"] for r in res] == ["admitted", "duplicate"]
    assert db.tables["ticket_scans"][0]["device_id"] == "A"


def test_outcomes(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    gate["tickets"][1]["status"] = "revoked"
    other_event = db.add("events", org_group_id=gate["org"]["id"], title="Other", starts_at=_iso(hours=-1), ends_at=_iso(hours=3))
    foreign = db.add("tickets", event_id=other_event["id"], status="issued", verify_code="f" * 32)
    prefix, body, sig = _qr(gate, 2).split(".")
    scans = [
        _scan(_qr(gate, 1)),                                  # revoked -> blocked
        _scan(qr_signing.sign_ticket(foreign, other_event)),  # other event -> invalid
        _scan(f"{prefix}.{body}.{sig[:-2]}AA"),               # tampered -> invalid
        _scan("not a ticket"),                                # unknown -> invalid
        _scan(gate["tickets"][2]["verify_code"]),             # legacy plain code -> admitted
        _scan(_qr(gate, 0), day=2),                           # 1-day ticket on day 2 -> invalid
    ]
    res = _sync(app_client, gate, token, scans).json()["results"]
    by_id = {r["client_scan_id"]: r for r in res}
    outcomes = [by_id[s["client_scan_id"]]["outcome"] for s in scans]
    assert outcomes == ["blocked", "invalid", "invalid", "invalid", "admitted", "invalid"]


def test_future_device_clock_is_clamped(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    scan = _scan(_qr(gate))
    scan["scanned_at"] = _iso(hours=3)
    _sync(app_client, gate, token, [scan])
    assert db.tables["ticket_scans"][0]["scanned_at"] <= _iso(seconds=1)


def test_batch_size_is_capped(app_client, gate):
    token = _token(app_client, gate)["token"]
    scans = [_scan("x") for _ in range(gate_scanner.MAX_BATCH + 1)]
    assert _sync(app_client, gate, token, scans).status_code == 422


# ── manifest, wallet, online scan, live ───────────────────────────

def test_manifest_has_what_offline_needs_and_no_personal_data(app_client, db, gate):
    token = _token(app_client, gate)["token"]
    gate["tickets"][1]["status"] = "theft_reported"
    db.add("ticket_scans", ticket_id=gate["tickets"][2]["id"], day_number=1, scanned_at=_iso(minutes=-5))
    m = app_client.get(f"/gate-scanner/{gate['event']['id']}/manifest", headers={"X-Gate-Token": token}).json()
    assert m["keys"][0]["kid"] == "k1"
    assert set(m["blocked"]) == {gate["tickets"][1]["id"]}
    assert m["scanned"] == [[gate["tickets"][2]["id"], 1]]
    assert gate_scans.legacy_hash(gate["tickets"][0]["verify_code"]) in m["legacy"]
    text = json.dumps(m)
    for t in gate["tickets"]:
        assert t["verify_code"] not in text
    assert "owner@test.dev" not in text and gate["owner"]["id"] not in text


def test_wallet_shows_signed_code_only_after_reveal(app_client, db, gate):
    wallet = app_client.get("/users/me/tickets", headers=auth(gate["owner"]["id"])).json()
    assert all(qr_signing.verify(t["qr_payload"]) for t in wallet)
    gate["event"]["qr_revealed_at"] = None
    wallet = app_client.get("/users/me/tickets", headers=auth(gate["owner"]["id"])).json()
    assert all(t["qr_payload"] is None and t["verify_code"] is None for t in wallet)


def test_wallet_without_keys_falls_back_to_plain_code(app_client, gate, monkeypatch):
    monkeypatch.setattr(settings, "qr_signing_private_key", "")
    wallet = app_client.get("/users/me/tickets", headers=auth(gate["owner"]["id"])).json()
    assert wallet[0]["qr_payload"] is None and wallet[0]["verify_code"]


def test_online_scanner_accepts_signed_codes(app_client, db, gate):
    r = app_client.post("/tickets/scan", json={"verify_code": _qr(gate), "day_number": 1}, headers=auth(gate["owner"]["id"]))
    assert r.status_code == 200, r.text
    prefix, body, sig = _qr(gate, 1).split(".")
    r = app_client.post("/tickets/scan", json={"verify_code": f"{prefix}.{body}.{sig[:-2]}AA", "day_number": 1},
                        headers=auth(gate["owner"]["id"]))
    assert r.status_code == 404


def test_public_keys_endpoint(app_client, keys):
    body = app_client.get("/gate-scanner/keys").json()
    assert body["keys"] == [{"kid": "k1", "alg": "Ed25519", "public_key": keys["public"]}]


def test_live_stream_sends_counts_and_alerts(app_client, db, gate, monkeypatch):
    monkeypatch.setattr(gate_scanner, "LIVE_INTERVAL", 0.01)
    monkeypatch.setattr(gate_scanner, "LIVE_MAX_SECONDS", 0.2)
    token = _token(app_client, gate)["token"]
    db.add("gate_scan_log", event_id=gate["event"]["id"], client_scan_id=str(uuid.uuid4()), outcome="duplicate",
           reason="Already admitted", received_at=_iso(seconds=5), scanned_at=_iso())
    with app_client.stream("GET", f"/gate-scanner/{gate['event']['id']}/live", headers={"X-Gate-Token": token}) as r:
        assert r.status_code == 200
        assert r.headers["content-type"].startswith("text/event-stream")
        text = "".join(r.iter_text())
    assert "event: counts" in text and '"tickets_issued": 3' in text
    assert "event: alert" in text and "duplicate" in text


def test_live_stream_needs_a_credential(app_client, gate):
    assert app_client.get(f"/gate-scanner/{gate['event']['id']}/live").status_code == 401


def test_purge_removes_scanner_rows(db, redis, gate):
    from app.services import lifecycle

    gate_scans_row = db.add("gate_scan_log", event_id=gate["event"]["id"], client_scan_id=str(uuid.uuid4()),
                            outcome="admitted", scanned_at=_iso())
    db.add("gate_tokens", event_id=gate["event"]["id"], token_hash="h", expires_at=_iso())
    gate["event"].update(status="expired", expired_at=_iso(days=-40))
    lifecycle.purge_expired(db, retention_days=30, execute=True)
    assert gate_scans_row not in db.tables["gate_scan_log"]
    assert not db.tables["gate_tokens"]
