"""The gate device API end to end: scoped tokens, offline sync, conflicts."""
import base64
import hashlib
from datetime import datetime, timedelta, timezone

import pytest

from app.core import qr_signing
from app.services import gate as gate_service


def _now():
    return datetime.now(timezone.utc)


@pytest.fixture()
def live(db, world, client):
    """An event that is happening right now, with three sold tickets."""
    start, end = _now() - timedelta(hours=1), _now() + timedelta(hours=4)
    ev = next(e for e in db.rows("events") if e["id"] == world.event["id"])
    ev.update(starts_at=start.isoformat(), ends_at=end.isoformat(), effective_end=end.isoformat())

    tier = db.seed("ticket_tiers", {"event_id": ev["id"], "name": "General", "price": 100, "pool_capacity": 50, "valid_days": 1})[0]
    tickets = []
    for i, name in enumerate(["Aarav Sharma", "Diya Mehta", "Kabir"]):
        owner = db.seed("users", {"email": f"p{i}@x.test", "full_name": name})[0]
        tickets.append(db.seed("tickets", {
            "event_id": ev["id"], "ticket_tier_id": tier["id"], "owner_id": owner["id"],
            "verify_code": f"{i:02d}" + "ab" * 15, "status": "issued",
        })[0])

    def qr(ticket):
        return gate_service.ticket_qr(ticket, ev, tier)

    def link(label="North gate", role="manager", **body):
        r = client.post(f"/events/{ev['id']}/gate-links", json={"label": label, **body}, headers=world.h(role))
        assert r.status_code == 200, r.text
        return r.json()

    def device(token):
        return {"X-Gate-Token": token}

    def sync(token, scans, **extra):
        return client.post(f"/gate-api/{ev['id']}/scans/sync", json={"scans": scans, **extra}, headers=device(token))

    def scan_body(cid, ticket, minutes_ago, **kw):
        return {"client_scan_id": cid, "payload": qr(ticket),
                "scanned_at": (_now() - timedelta(minutes=minutes_ago)).isoformat(), "day_number": 1, **kw}

    from types import SimpleNamespace
    return SimpleNamespace(event=ev, tier=tier, tickets=tickets, qr=qr, link=link, device=device, sync=sync, scan=scan_body)


# --------------------------------------------------------------------------
# Credentials
# --------------------------------------------------------------------------
@pytest.mark.parametrize("role, expected", [("owner", 200), ("manager", 200), ("staff", 403), ("security", 403), ("outsider", 403)])
def test_only_owner_and_manager_can_create_gate_links(client, world, live, role, expected):
    r = client.post(f"/events/{world.event['id']}/gate-links", json={"label": "X"}, headers=world.h(role))
    assert r.status_code == expected


def test_token_is_shown_once_and_only_its_hash_is_stored(client, db, live):
    created = live.link()
    assert len(created["token"]) >= 40 and len(created["pin"]) == 8

    row = next(r for r in db.rows("gate_tokens") if r["id"] == created["id"])
    assert row["token_hash"] == hashlib.sha256(created["token"].encode()).hexdigest()
    assert created["token"] not in str(row) and created["pin"] not in str(row)
    assert row["pin_hash"] and row["pin_hash"] != created["pin"]

    listed = client.get(f"/events/{live.event['id']}/gate-links", headers={"Authorization": ""})
    assert listed.status_code in (401, 403)


def test_listing_never_returns_secrets(client, world, live):
    created = live.link()
    rows = client.get(f"/events/{live.event['id']}/gate-links", headers=world.h("owner")).json()
    assert rows[0]["state"] == "active" and rows[0]["has_pin"] is True
    blob = str(rows)
    assert created["token"] not in blob and "token_hash" not in blob and "pin_hash" not in blob


def test_link_expires_after_the_event_not_before(db, client, world, live):
    created = live.link()
    row = next(r for r in db.rows("gate_tokens") if r["id"] == created["id"])
    expires = datetime.fromisoformat(row["expires_at"])
    end = datetime.fromisoformat(live.event["effective_end"])
    assert end < expires <= end + timedelta(hours=7)


def test_cannot_create_a_link_for_an_event_that_is_over(db, client, world, live):
    live.event.update(ends_at=(_now() - timedelta(days=2)).isoformat(),
                      effective_end=(_now() - timedelta(days=2)).isoformat())
    r = client.post(f"/events/{live.event['id']}/gate-links", json={}, headers=world.h("owner"))
    assert r.status_code == 409


def test_token_signs_in_and_returns_the_public_key_only(client, live):
    token = live.link()["token"]
    r = client.post(f"/gate-api/{live.event['id']}/auth", json={"token": token})
    assert r.status_code == 200, r.text
    body = r.json()
    assert body["public_key"] == qr_signing.public_key_b64()
    assert body["session_token"] == token
    assert "private" not in str(body).lower()


def test_wrong_token_is_refused(client, live):
    live.link()
    r = client.post(f"/gate-api/{live.event['id']}/auth", json={"token": "nope" * 12})
    assert r.status_code == 401


def test_token_is_scoped_to_its_own_event(client, db, world, live):
    token = live.link()["token"]
    other = db.seed("events", {"org_group_id": world.org["id"], "title": "Other", "status": "live",
                               "visibility": "public", "starts_at": _now().isoformat(),
                               "effective_end": (_now() + timedelta(hours=3)).isoformat()})[0]
    for path in ("status", "manifest"):
        assert client.get(f"/gate-api/{other['id']}/{path}", headers=live.device(token)).status_code == 401
    assert client.post(f"/gate-api/{other['id']}/scans/sync", json={"scans": [{"client_scan_id": "x"}]},
                       headers=live.device(token)).status_code == 401


def test_token_grants_nothing_outside_the_gate_api(client, world, live):
    """A scanner token is not a user session: no other route accepts it."""
    token = live.link()["token"]
    h = {"X-Gate-Token": token}
    for url in (f"/org-groups/{world.org['id']}/payouts", f"/events/{live.event['id']}/gate",
                f"/events/{live.event['id']}/gate-links", "/auth/me", "/users/me/tickets"):
        assert client.get(url, headers=h).status_code in (401, 403), url
        assert client.get(url, headers={"Authorization": f"Bearer {token}"}).status_code in (401, 403), url
    assert client.post(f"/events/{live.event['id']}/gate/open", headers=h).status_code in (401, 403)


def test_missing_token_is_refused(client, live):
    assert client.get(f"/gate-api/{live.event['id']}/manifest").status_code == 401


def test_revoking_a_link_stops_it_working_immediately(client, world, live):
    token = live.link()["token"]
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(token)).status_code == 200
    link_id = client.get(f"/events/{live.event['id']}/gate-links", headers=world.h("owner")).json()[0]["id"]
    assert client.delete(f"/events/{live.event['id']}/gate-links/{link_id}", headers=world.h("manager")).status_code == 200
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(token)).status_code == 401


def test_only_managers_can_revoke(client, world, live):
    live.link()
    link_id = client.get(f"/events/{live.event['id']}/gate-links", headers=world.h("owner")).json()[0]["id"]
    for role in ("staff", "security"):
        assert client.delete(f"/events/{live.event['id']}/gate-links/{link_id}", headers=world.h(role)).status_code == 403


def test_expired_link_is_refused(db, client, live):
    created = live.link()
    next(r for r in db.rows("gate_tokens") if r["id"] == created["id"])["expires_at"] = (_now() - timedelta(minutes=1)).isoformat()
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(created["token"])).status_code == 401


def test_link_outlives_the_expiry_job_so_an_offline_phone_can_still_sync(client, live):
    """The hourly job flips an event to 'expired' as soon as it ends. A phone
    that was offline all night must still be able to upload its scans: the
    link's own expiry (event end + grace) is what bounds it, not the status."""
    token = live.link()["token"]
    live.event["status"] = "expired"
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(token)).status_code == 200


def test_link_is_gone_once_the_event_is_purged(db, client, live):
    token = live.link()["token"]
    db.tables["events"].remove(live.event)
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(token)).status_code == 404


# --------------------------------------------------------------------------
# PIN sign-in
# --------------------------------------------------------------------------
def test_pin_signs_in_with_its_own_session_token(client, live):
    created = live.link()
    r = client.post(f"/gate-api/{live.event['id']}/auth", json={"pin": created["pin"]})
    assert r.status_code == 200, r.text
    session = r.json()["session_token"]
    assert session != created["token"]
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(session)).status_code == 200


def test_revoking_a_link_also_ends_pin_sessions_from_it(client, world, live):
    created = live.link()
    session = client.post(f"/gate-api/{live.event['id']}/auth", json={"pin": created["pin"]}).json()["session_token"]
    client.delete(f"/events/{live.event['id']}/gate-links/{created['id']}", headers=world.h("owner"))
    assert client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(session)).status_code == 401


def test_wrong_pin_is_refused_and_attempts_are_rate_limited(client, live):
    live.link()
    codes = [client.post(f"/gate-api/{live.event['id']}/auth", json={"pin": f"{i:08d}"}).status_code for i in range(14)]
    assert codes[0] == 401
    assert 429 in codes, "brute-forcing an 8-digit PIN must be throttled"
    assert codes.index(429) <= 11


# --------------------------------------------------------------------------
# Manifest & offline verification
# --------------------------------------------------------------------------
def test_manifest_carries_what_a_device_needs_and_masks_names(client, live):
    token = live.link()["token"]
    body = client.get(f"/gate-api/{live.event['id']}/manifest", headers=live.device(token)).json()
    assert body["public_key"] == qr_signing.public_key_b64()
    assert {t["name"] for t in body["tickets"]} == {"Aarav S.", "Diya M.", "Kabir"}
    assert all(t["tier"] == "General" and t["status"] == "issued" for t in body["tickets"])
    assert "@" not in str(body)  # no emails


def test_manifest_pages_with_a_cursor(client, live):
    token = live.link()["token"]
    first = client.get(f"/gate-api/{live.event['id']}/manifest?limit=2", headers=live.device(token)).json()
    assert len(first["tickets"]) == 2 and first["next_cursor"]
    second = client.get(f"/gate-api/{live.event['id']}/manifest?limit=2&cursor={first['next_cursor']}",
                        headers=live.device(token)).json()
    assert len(second["tickets"]) == 1 and second["next_cursor"] is None
    assert "public_key" not in second  # only the first page repeats the heavy fields
    ids = [t["id"] for t in first["tickets"] + second["tickets"]]
    assert len(set(ids)) == 3


def test_a_ticket_verifies_offline_with_only_the_public_key(client, live):
    """What the device does: take the key from the manifest, check the QR, no server."""
    token = live.link()["token"]
    key = base64.urlsafe_b64decode(
        (lambda s: s + "=" * (-len(s) % 4))(client.get(f"/gate-api/{live.event['id']}/manifest", headers=live.device(token)).json()["public_key"])
    )
    verified = qr_signing.verify(live.qr(live.tickets[0]), public_key=key)
    assert verified.ticket_id == live.tickets[0]["id"] and verified.event_id == live.event["id"]


def test_wallet_gives_a_signed_payload_only_after_the_qr_is_revealed(client, db, world, live):
    holder = next(u for u in db.rows("users") if u["id"] == live.tickets[0]["owner_id"])
    from tests.conftest import token_for
    h = token_for(holder["id"])

    before = client.get("/users/me/tickets", headers=h).json()[0]
    assert before["qr_payload"] is None and before["verify_code"] is None

    client.post(f"/events/{live.event['id']}/gate/reveal-qr", headers=world.h("manager"))
    after = client.get("/users/me/tickets", headers=h).json()[0]
    assert after["qr_payload"].startswith("FQ1.")
    qr_signing.verify(after["qr_payload"])


# --------------------------------------------------------------------------
# Sync, idempotency, conflicts
# --------------------------------------------------------------------------
def test_sync_records_scans_and_marks_tickets_scanned(client, db, live):
    token = live.link()["token"]
    r = live.sync(token, [live.scan("c1", live.tickets[0], 30), live.scan("c2", live.tickets[1], 20)])
    assert r.status_code == 200, r.text
    assert [x["result"] for x in r.json()["results"]] == ["accepted", "accepted"]
    assert len(db.rows("ticket_scans")) == 2
    assert {t["status"] for t in db.rows("tickets") if t["id"] in (live.tickets[0]["id"], live.tickets[1]["id"])} == {"scanned"}
    assert next(t for t in db.rows("tickets") if t["id"] == live.tickets[2]["id"])["status"] == "issued"


def test_replaying_a_batch_does_not_double_count(client, db, live):
    token = live.link()["token"]
    batch = [live.scan("c1", live.tickets[0], 30), live.scan("c2", live.tickets[1], 20)]
    first = live.sync(token, batch).json()["results"]
    again = live.sync(token, batch).json()["results"]
    assert [x["result"] for x in again] == [x["result"] for x in first]
    assert len(db.rows("ticket_scans")) == 2
    assert not db.rows("scan_conflicts"), "a retry must not be reported as fraud"


def test_two_gates_scanning_the_same_ticket_earliest_wins(client, db, live):
    gate_a = live.link("Gate A")["token"]
    gate_b = live.link("Gate B")["token"]
    ticket = live.tickets[0]

    # Gate B comes back online first and syncs the LATER scan (5 min ago).
    rb = live.sync(gate_b, [live.scan("b-scan", ticket, 5)]).json()["results"][0]
    assert rb["result"] == "accepted"

    # Gate A syncs afterwards with the EARLIER scan (40 min ago): it takes over.
    ra = live.sync(gate_a, [live.scan("a-scan", ticket, 40)]).json()["results"][0]
    assert ra["result"] == "accepted"

    (kept,) = db.rows("ticket_scans")
    assert kept["client_scan_id"] == "a-scan" and kept["gate_label"] == "Gate A"
    (alert,) = db.rows("scan_conflicts")
    assert alert["kind"] == "duplicate" and alert["gate_label"] == "Gate B"
    assert alert["client_scan_id"] == "b-scan"

    # Gate B retrying its own scan now hears that it lost.
    again = live.sync(gate_b, [live.scan("b-scan", ticket, 5)]).json()["results"][0]
    assert again["result"] == "duplicate"
    assert len(db.rows("ticket_scans")) == 1 and len(db.rows("scan_conflicts")) == 1


def test_duplicate_within_one_gate_is_flagged(client, db, live):
    token = live.link()["token"]
    r = live.sync(token, [live.scan("first", live.tickets[0], 30), live.scan("second", live.tickets[0], 10)])
    assert [x["result"] for x in r.json()["results"]] == ["accepted", "duplicate"]
    assert len(db.rows("ticket_scans")) == 1 and len(db.rows("scan_conflicts")) == 1


def test_forged_qr_is_rejected_and_raised_as_an_alert(client, db, live):
    token = live.link()["token"]
    prefix, payload, sig = live.qr(live.tickets[0]).split(".")
    forged = f"{prefix}.{payload}.{sig[:-4]}AAAA"
    r = live.sync(token, [{"client_scan_id": "f1", "payload": forged, "scanned_at": _now().isoformat()}])
    assert r.json()["results"][0]["result"] == "forged"
    assert not db.rows("ticket_scans")
    assert db.rows("scan_conflicts")[0]["kind"] == "forged"


def test_qr_from_another_event_is_flagged(client, db, world, live):
    token = live.link()["token"]
    other = db.seed("events", {"org_group_id": world.org["id"], "title": "Other", "starts_at": _now().isoformat(),
                               "effective_end": (_now() + timedelta(hours=3)).isoformat()})[0]
    foreign = gate_service.ticket_qr(live.tickets[0] | {"event_id": other["id"]}, other, live.tier)
    r = live.sync(token, [{"client_scan_id": "w1", "payload": foreign, "scanned_at": _now().isoformat()}])
    assert r.json()["results"][0]["result"] == "wrong_event"


def test_revoked_ticket_scanned_offline_is_flagged_when_it_syncs(client, db, live):
    token = live.link()["token"]
    payload = live.qr(live.tickets[0])
    next(t for t in db.rows("tickets") if t["id"] == live.tickets[0]["id"])["status"] = "revoked"
    r = live.sync(token, [{"client_scan_id": "r1", "payload": payload, "scanned_at": _now().isoformat()}])
    assert r.json()["results"][0]["result"] == "blocked"
    assert live.tickets[0]["id"] in r.json()["blocked_ticket_ids"], "so devices still holding the old list learn of it"


def test_future_dated_scans_are_clamped_so_a_wrong_clock_cannot_win_every_race(client, db, live):
    token = live.link()["token"]
    live.sync(token, [live.scan("honest", live.tickets[0], 5)])
    far_future = (_now() + timedelta(days=30)).isoformat()
    r = live.sync(token, [{"client_scan_id": "liar", "payload": live.qr(live.tickets[0]), "scanned_at": far_future}])
    assert r.json()["results"][0]["result"] == "duplicate"
    assert db.rows("ticket_scans")[0]["client_scan_id"] == "honest"


def test_sync_validates_its_input(client, live):
    token = live.link()["token"]
    assert live.sync(token, []).status_code == 422
    assert client.post(f"/gate-api/{live.event['id']}/scans/sync", json={"scans": "x"}, headers=live.device(token)).status_code == 422
    assert live.sync(token, [{"client_scan_id": f"c{i}"} for i in range(600)]).status_code == 413


def test_scan_without_a_code_is_invalid_not_a_crash(client, live):
    token = live.link()["token"]
    r = live.sync(token, [{"client_scan_id": "e1", "scanned_at": _now().isoformat()}])
    assert r.status_code == 200 and r.json()["results"][0]["result"] == "invalid"


# --------------------------------------------------------------------------
# Live (online) scanning and the gate switch
# --------------------------------------------------------------------------
def test_live_scan_is_refused_while_the_gate_is_closed(client, db, live):
    token = live.link()["token"]
    r = client.post(f"/gate-api/{live.event['id']}/scan", json=live.scan("l1", live.tickets[0], 0), headers=live.device(token))
    assert r.status_code == 409 and r.json()["code"] == "gate_closed"
    assert not db.rows("ticket_scans")


def test_live_scan_admits_once_then_flags_the_repeat(client, db, world, live):
    token = live.link()["token"]
    client.post(f"/events/{live.event['id']}/gate/open", headers=world.h("manager"))
    scan = lambda cid: client.post(f"/gate-api/{live.event['id']}/scan",
                                   json=live.scan(cid, live.tickets[0], 0), headers=live.device(token))
    assert scan("l1").json()["results"][0]["result"] == "accepted"
    assert scan("l2").json()["results"][0]["result"] == "duplicate"


def test_staff_app_scan_accepts_a_signed_qr_too(client, db, world, live):
    client.post(f"/events/{live.event['id']}/gate/open", headers=world.h("manager"))
    r = client.post("/tickets/scan", json={"verify_code": live.qr(live.tickets[0]), "day_number": 1}, headers=world.h("security"))
    assert r.status_code == 200, r.text
    again = client.post("/tickets/scan", json={"verify_code": live.qr(live.tickets[0]), "day_number": 1}, headers=world.h("security"))
    assert again.status_code == 409
    forged = client.post("/tickets/scan", json={"verify_code": "FQ1.eyJ2IjoxfQ.AAAA", "day_number": 1}, headers=world.h("security"))
    assert forged.status_code in (409, 422)


# --------------------------------------------------------------------------
# Typed booking codes
# --------------------------------------------------------------------------
def _typed(client, live, token, code, cid, day=1):
    r = client.post(f"/gate-api/{live.event['id']}/scan", headers=live.device(token), json={
        "client_scan_id": cid, "code": code, "scanned_at": _now().isoformat(), "day_number": day})
    assert r.status_code == 200, r.text
    return r.json()["results"][0]


def test_a_typed_code_is_clamped_to_the_days_the_ticket_covers(client, db, world, live):
    """The device only knows the calendar day; the ticket decides what that means."""
    live.event["starts_at"] = (_now() - timedelta(hours=30)).isoformat()      # today is day 2 of the event
    festival = db.seed("ticket_tiers", {"event_id": live.event["id"], "name": "Pass", "price": 300,
                                        "pool_capacity": 10, "valid_days": 2})[0]
    pass_holder = db.seed("tickets", {"event_id": live.event["id"], "ticket_tier_id": festival["id"],
                                      "owner_id": live.tickets[0]["owner_id"], "verify_code": "03" + "ab" * 15,
                                      "status": "issued"})[0]
    token = live.link()["token"]
    client.post(f"/events/{live.event['id']}/gate/open", headers=world.h("manager"))

    one_day = _typed(client, live, token, "00abab", "m1", day=2)
    assert one_day["result"] == "accepted", "a one-day ticket on day 2 of the event is day 1 of the ticket"
    assert next(s for s in db.rows("ticket_scans") if s["client_scan_id"] == "m1")["day_number"] == 1

    two_day = _typed(client, live, token, "03abab", "m2", day=2)
    assert two_day["result"] == "accepted"
    assert next(s for s in db.rows("ticket_scans") if s["ticket_id"] == pass_holder["id"])["day_number"] == 2

    far = _typed(client, live, token, "01abab", "m3", day=99)
    assert far["result"] == "accepted", "an absurd day from a device is clamped, not a hard failure"


def test_a_signed_qr_is_not_clamped(client, live):
    """Only typed codes are clamped: a QR that names a day it is not valid on is wrong, not rounded."""
    token = live.link()["token"]
    r = live.sync(token, [live.scan("q1", live.tickets[0], 1, day_number=2)])
    assert r.json()["results"][0]["result"] == "invalid"


@pytest.mark.parametrize("code", ["%%%%%%", "______", "00ab%%", "00ab_b", "0", "00aba"])
def test_typed_codes_must_be_hex_of_a_usable_length(client, world, live, code):
    token = live.link()["token"]
    client.post(f"/events/{live.event['id']}/gate/open", headers=world.h("manager"))
    assert _typed(client, live, token, code, "x1")["result"] == "invalid"


# --------------------------------------------------------------------------
# Credential bookkeeping
# --------------------------------------------------------------------------
def test_pin_sign_in_counts_as_use_of_the_link(client, db, live):
    """The dashboard's "gates online" reads the link. A gate whose guards all
    signed in by PIN would otherwise look permanently idle."""
    created = live.link()
    row = next(r for r in db.rows("gate_tokens") if r["id"] == created["id"])
    assert not row.get("last_used_at")

    session = client.post(f"/gate-api/{live.event['id']}/auth", json={"pin": created["pin"]}).json()["session_token"]
    assert row["last_used_at"], "signing in with the PIN is a use of the link"

    row["last_used_at"] = (_now() - timedelta(minutes=5)).isoformat()
    client.get(f"/gate-api/{live.event['id']}/status", headers=live.device(session))
    assert datetime.fromisoformat(row["last_used_at"]) > _now() - timedelta(minutes=1), "and so is each later request"


def test_a_redis_outage_stops_pin_guessing_but_not_a_link_sign_in(client, live, monkeypatch):
    """A PIN is 8 digits, so with no limiter we refuse. A link token has 256
    bits and cannot be guessed, so a guard must still get in on the night."""
    from app.core import redis_client

    created = live.link()

    def down(*a, **k):
        raise RuntimeError("redis is down")
    monkeypatch.setattr(redis_client, "incr_with_ttl", down)

    assert client.post(f"/gate-api/{live.event['id']}/auth", json={"token": created["token"]}).status_code == 200
    assert client.post(f"/gate-api/{live.event['id']}/auth", json={"pin": created["pin"]}).status_code == 503


def test_the_rate_limit_counter_always_has_an_expiry():
    """INCR then EXPIRE left a gap: a crash between them left a counter with no
    TTL and locked that caller out for good. The key is now created WITH its TTL."""
    from app.core import redis_client

    redis_client.reset_memory_store()
    assert redis_client.incr_with_ttl("rl:t", 60) == 1
    ttl = redis_client.command("TTL", "rl:t")
    assert 0 < ttl <= 60
    assert redis_client.incr_with_ttl("rl:t", 60) == 2
    assert 0 < redis_client.command("TTL", "rl:t") <= ttl, "a later hit must not extend the window"


def test_a_failure_between_the_two_redis_commands_cannot_strand_a_counter(monkeypatch):
    from app.core import redis_client

    redis_client.reset_memory_store()
    real = redis_client.command

    def command(*args, **kw):
        if str(args[0]).upper() == "INCR":
            raise RuntimeError("connection dropped")
        return real(*args, **kw)
    monkeypatch.setattr(redis_client, "command", command)

    with pytest.raises(RuntimeError):
        redis_client.incr_with_ttl("rl:stranded", 60)
    monkeypatch.setattr(redis_client, "command", real)
    assert real("TTL", "rl:stranded") > 0, "the key already has its expiry, so it cleans itself up"


# --------------------------------------------------------------------------
# A big event
# --------------------------------------------------------------------------
def test_the_manifest_lists_every_scan_even_beyond_the_1000_row_response_cap(client, db, live):
    """A device that joins mid-event must know about ALL admissions so far, or it
    admits those people again. PostgREST truncates a response at 1,000 rows."""
    db.max_rows = 1000
    token = live.link()["token"]
    for i in range(1300):
        db.seed("ticket_scans", {"ticket_id": f"t{i}", "event_id": live.event["id"], "day_number": 1,
                                 "scanned_at": _now().isoformat(), "gate_label": "North"})
    body = client.get(f"/gate-api/{live.event['id']}/manifest", headers=live.device(token)).json()
    assert len(body["scans"]) == 1300
    assert len({s["ticket_id"] for s in body["scans"]}) == 1300
