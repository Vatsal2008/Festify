"""Ed25519 ticket QR codes."""
import base64
import json
import time

import pytest

from app.core import qr_signing
from app.core.qr_signing import QRError


def _sign(**over):
    now = int(time.time())
    args = dict(
        ticket_id="11111111-1111-1111-1111-111111111111",
        event_id="22222222-2222-2222-2222-222222222222",
        tier_name="General",
        valid_days=1,
        not_before=now - 3600,
        not_after=now + 3600,
    )
    args.update(over)
    return qr_signing.sign_ticket(**args)


def test_round_trip():
    v = qr_signing.verify(_sign())
    assert v.ticket_id.startswith("1111") and v.event_id.startswith("2222")
    assert v.tier_name == "General" and v.valid_days == 1


def test_format_is_three_dot_separated_parts():
    token = _sign()
    assert token.startswith("FQ1.") and token.count(".") == 2
    assert qr_signing.looks_like_signed_qr(token)
    assert not qr_signing.looks_like_signed_qr("a1b2c3d4" * 4)


def test_tampered_payload_is_rejected():
    prefix, payload, sig = _sign().split(".")
    body = json.loads(base64.urlsafe_b64decode(payload + "=" * (-len(payload) % 4)))
    body["e"] = "33333333-3333-3333-3333-333333333333"  # try to point the ticket at another event
    forged = base64.urlsafe_b64encode(json.dumps(body, separators=(",", ":")).encode()).decode().rstrip("=")
    with pytest.raises(QRError) as e:
        qr_signing.verify(f"{prefix}.{forged}.{sig}")
    assert e.value.reason == "bad_signature"


def test_signature_from_another_key_is_rejected(monkeypatch):
    from app.core.config import settings

    token = _sign()
    monkeypatch.setattr(settings, "qr_signing_private_key", base64.urlsafe_b64encode(b"\x07" * 32).decode())
    with pytest.raises(QRError) as e:
        qr_signing.verify(token)
    assert e.value.reason in ("unknown_key", "bad_signature")


def test_garbage_is_malformed():
    for junk in ["", "hello", "FQ1.only-two", "FQ1.!!!.???", "FQ2.aaa.bbb"]:
        with pytest.raises(QRError) as e:
            qr_signing.verify(junk)
        assert e.value.reason == "malformed", junk


def test_validity_window():
    now = time.time()
    with pytest.raises(QRError) as e:
        qr_signing.verify(_sign(not_before=int(now) + 3 * 3600, not_after=int(now) + 9 * 3600))
    assert e.value.reason == "not_yet_valid"
    with pytest.raises(QRError) as e:
        qr_signing.verify(_sign(not_before=int(now) - 9 * 3600, not_after=int(now) - 3 * 3600))
    assert e.value.reason == "expired"
    # Inside the clock-skew allowance a slightly-wrong phone clock is tolerated.
    qr_signing.verify(_sign(not_before=int(now) + 60, not_after=int(now) + 3600))


def test_window_check_can_be_deferred_to_the_scan_time():
    expired = _sign(not_before=1, not_after=2)
    assert qr_signing.verify(expired, check_window=False).not_after == 2


def test_public_key_is_32_bytes_and_private_key_is_never_exposed():
    pub = qr_signing.public_key_bytes()
    assert len(pub) == 32
    assert qr_signing.public_key_b64() == base64.urlsafe_b64encode(pub).decode().rstrip("=")
    # The verifier works with the public key alone -- what a scanner holds.
    assert qr_signing.verify(_sign(), public_key=pub).tier_name == "General"


def test_explicit_key_is_independent_of_jwt_secret(monkeypatch):
    from app.core.config import settings

    seed = base64.urlsafe_b64encode(bytes(range(32))).decode()
    monkeypatch.setattr(settings, "qr_signing_private_key", seed)
    first = qr_signing.public_key_b64()
    monkeypatch.setattr(settings, "jwt_secret", "a completely different secret")
    assert qr_signing.public_key_b64() == first


def test_bad_configured_key_fails_loudly(monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "qr_signing_private_key", base64.urlsafe_b64encode(b"short").decode())
    with pytest.raises(RuntimeError):
        qr_signing.public_key_bytes()
