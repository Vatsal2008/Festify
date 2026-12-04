"""Ed25519-signed ticket QR payloads, verifiable offline.

Format: F1.<payload>.<signature>, both base64url without padding. The
signature covers the ASCII bytes "F1.<payload>". Payload (JSON):

    v   format version (1)
    t   ticket id        e  event id        r  tier id
    d   valid days of the tier
    nb  not before (unix seconds)          na  not after (unix seconds)
    k   key id that signed it

The key id is inside the signed payload, so it cannot be swapped without
breaking the signature. Rotation: generate a new key, move the old public
key into QR_VERIFY_PUBLIC_KEYS, set the new private key and id. Payloads
are signed when shown (at reveal), so after rotation every newly shown QR
carries the new kid while QRs already on screens keep verifying.

The private key exists only in the backend environment. Scanners get the
public keys from GET /gate-scanner/keys.
"""
import base64
import json
import time
from dataclasses import dataclass
from datetime import datetime, timedelta
from functools import lru_cache

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.serialization import Encoding, NoEncryption, PrivateFormat, PublicFormat

from app.core.config import settings

PREFIX = "F1"
# A QR becomes valid a day before the event starts (early check-in,
# multi-gate setups) and stays valid this long after it ends.
VALID_FROM_BEFORE_START = timedelta(days=1)
VALID_AFTER_END = timedelta(hours=6)


class QrError(Exception):
    """reason: malformed | unknown_key | bad_signature | not_yet_valid | expired"""

    def __init__(self, reason: str):
        super().__init__(reason)
        self.reason = reason


@dataclass
class Payload:
    ticket_id: str
    event_id: str
    tier_id: str | None
    valid_days: int
    not_before: int
    not_after: int
    kid: str


def b64e(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).decode().rstrip("=")


def b64d(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


def _raw_public(key: Ed25519PublicKey) -> bytes:
    return key.public_bytes(Encoding.Raw, PublicFormat.Raw)


@lru_cache(maxsize=4)
def _private_key(seed_b64: str) -> Ed25519PrivateKey:
    return Ed25519PrivateKey.from_private_bytes(b64d(seed_b64.strip()))


def signing_key() -> tuple[str, Ed25519PrivateKey] | None:
    """(kid, key), or None when signing is not configured."""
    if not settings.qr_signing_private_key or not settings.qr_signing_key_id:
        return None
    return settings.qr_signing_key_id, _private_key(settings.qr_signing_private_key)


def public_keys() -> dict[str, bytes]:
    """kid -> raw 32-byte public key: the current key plus retired ones."""
    keys: dict[str, bytes] = {}
    for entry in (settings.qr_verify_public_keys or "").split(","):
        if ":" in entry:
            kid, value = entry.strip().split(":", 1)
            keys[kid] = b64d(value)
    current = signing_key()
    if current:
        keys[current[0]] = _raw_public(current[1].public_key())
    return keys


def _ts(value) -> int | None:
    if not value:
        return None
    return int(datetime.fromisoformat(str(value).replace("Z", "+00:00")).timestamp())


def window_for(event: dict) -> tuple[int, int]:
    start = _ts(event.get("starts_at")) or int(time.time())
    end = _ts(event.get("ends_at")) or start + 86400
    return (
        start - int(VALID_FROM_BEFORE_START.total_seconds()),
        end + int(VALID_AFTER_END.total_seconds()),
    )


def sign_ticket(ticket: dict, event: dict, valid_days: int = 1) -> str | None:
    key = signing_key()
    if not key:
        return None
    kid, private = key
    not_before, not_after = window_for(event)
    payload = {
        "v": 1, "t": ticket["id"], "e": ticket["event_id"], "r": ticket.get("ticket_tier_id"),
        "d": int(valid_days or 1), "nb": not_before, "na": not_after, "k": kid,
    }
    body = b64e(json.dumps(payload, separators=(",", ":"), sort_keys=True).encode())
    signed = f"{PREFIX}.{body}"
    return f"{signed}.{b64e(private.sign(signed.encode()))}"


def is_signed(text: str) -> bool:
    return (text or "").startswith(PREFIX + ".")


def verify(text: str, at: float | None = None) -> Payload:
    """Check signature, then the validity window at `at` (default now)."""
    try:
        prefix, body, sig = (text or "").strip().split(".")
        if prefix != PREFIX:
            raise ValueError
        data = json.loads(b64d(body))
        signature = b64d(sig)
        kid = data["k"]
    except Exception:
        raise QrError("malformed")

    raw = public_keys().get(kid)
    if raw is None:
        raise QrError("unknown_key")
    try:
        Ed25519PublicKey.from_public_bytes(raw).verify(signature, f"{prefix}.{body}".encode())
    except InvalidSignature:
        raise QrError("bad_signature")

    payload = Payload(
        ticket_id=data["t"], event_id=data["e"], tier_id=data.get("r"), valid_days=int(data.get("d") or 1),
        not_before=int(data["nb"]), not_after=int(data["na"]), kid=kid,
    )
    now = time.time() if at is None else at
    if now < payload.not_before:
        raise QrError("not_yet_valid")
    if now > payload.not_after:
        raise QrError("expired")
    return payload


def generate_keypair() -> tuple[str, str]:
    """(private seed, public key), base64url -- for scripts/gen_qr_key.py."""
    private = Ed25519PrivateKey.generate()
    seed = private.private_bytes(Encoding.Raw, PrivateFormat.Raw, NoEncryption())
    return b64e(seed), b64e(_raw_public(private.public_key()))
