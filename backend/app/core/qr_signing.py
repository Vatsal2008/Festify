"""Signed ticket QR codes (Ed25519).

A QR used to carry the ticket's secret ``verify_code``, so checking one
needed a database lookup -- and so needed the network. Now the QR carries a
*signed statement* about the ticket, and anyone holding the public key can
check it with no connection and no secret:

    FQ1.<base64url(payload JSON)>.<base64url(signature)>

    payload = {"v":1, "t":ticket_id, "e":event_id, "r":tier name,
               "d":valid_days, "nb":not_before, "na":not_after, "k":key_id}

The signature covers the exact bytes of ``FQ1.<payload>``, so there is no
canonicalisation to get wrong between the Python signer and the JavaScript
verifier on the scanner.

What a valid signature proves: *Festify issued this ticket for this event*.
What it does not prove: that the ticket has not already been used, or has not
been revoked since. Those need state, which is why a scanner also holds the
ticket list and the server reconciles duplicates when a device syncs.

The private key never leaves the server. A scanner is given only the
public key (``public_key_b64``).
"""
import base64
import hashlib
import json
import logging
import threading
import time
from dataclasses import dataclass

from cryptography.exceptions import InvalidSignature
from cryptography.hazmat.primitives import hashes, serialization
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey, Ed25519PublicKey
from cryptography.hazmat.primitives.kdf.hkdf import HKDF

from app.core.config import settings

logger = logging.getLogger(__name__)

PREFIX = "FQ1"
VERSION = 1

# A scanner's clock is a phone's clock. Allow this much skew either way
# before calling a ticket "not yet valid" or "expired".
CLOCK_SKEW_SECONDS = 5 * 60


class QRError(Exception):
    """A QR that must not be accepted. ``reason`` is a stable machine code."""

    def __init__(self, reason: str, detail: str = ""):
        super().__init__(f"{reason}: {detail}" if detail else reason)
        self.reason = reason
        self.detail = detail


def _b64(data: bytes) -> str:
    return base64.urlsafe_b64encode(data).decode("ascii").rstrip("=")


def _unb64(text: str) -> bytes:
    return base64.urlsafe_b64decode(text + "=" * (-len(text) % 4))


_lock = threading.Lock()
_cached: tuple[str, Ed25519PrivateKey] | None = None


def _load_private_key() -> Ed25519PrivateKey:
    configured = (settings.qr_signing_private_key or "").strip()
    if configured:
        try:
            seed = _unb64(configured.replace("+", "-").replace("/", "_"))
        except Exception as exc:  # noqa: BLE001
            raise RuntimeError("QR_SIGNING_PRIVATE_KEY is not valid base64") from exc
        if len(seed) != 32:
            raise RuntimeError("QR_SIGNING_PRIVATE_KEY must decode to exactly 32 bytes")
        return Ed25519PrivateKey.from_private_bytes(seed)

    if not settings.jwt_secret:
        raise RuntimeError("Set QR_SIGNING_PRIVATE_KEY (or at least JWT_SECRET) to sign ticket QR codes")
    logger.warning(
        "QR_SIGNING_PRIVATE_KEY is not set; deriving the ticket signing key from JWT_SECRET. "
        "Set it explicitly so rotating JWT_SECRET does not invalidate issued tickets."
    )
    seed = HKDF(
        algorithm=hashes.SHA256(), length=32, salt=None, info=b"festify-qr-signing-v1"
    ).derive(settings.jwt_secret.encode("utf-8"))
    return Ed25519PrivateKey.from_private_bytes(seed)


def _private_key() -> Ed25519PrivateKey:
    """The signing key, re-derived if the configuration behind it changed
    (so tests and key rotation do not need a process restart)."""
    global _cached
    fingerprint = f"{settings.qr_signing_private_key}|{settings.jwt_secret}"
    with _lock:
        if _cached is None or _cached[0] != fingerprint:
            _cached = (fingerprint, _load_private_key())
        return _cached[1]


def public_key_bytes() -> bytes:
    return _private_key().public_key().public_bytes(
        encoding=serialization.Encoding.Raw, format=serialization.PublicFormat.Raw
    )


def public_key_b64() -> str:
    return _b64(public_key_bytes())


def key_id(public_key: bytes | None = None) -> str:
    return hashlib.sha256(public_key or public_key_bytes()).hexdigest()[:8]


def sign_ticket(
    *,
    ticket_id: str,
    event_id: str,
    tier_name: str | None,
    valid_days: int,
    not_before: int,
    not_after: int,
) -> str:
    payload = {
        "v": VERSION,
        "t": ticket_id,
        "e": event_id,
        "r": (tier_name or "")[:40],
        "d": int(valid_days or 1),
        "nb": int(not_before),
        "na": int(not_after),
        "k": key_id(),
    }
    body = f"{PREFIX}.{_b64(json.dumps(payload, separators=(',', ':')).encode('utf-8'))}"
    signature = _private_key().sign(body.encode("ascii"))
    return f"{body}.{_b64(signature)}"


@dataclass(frozen=True)
class VerifiedTicket:
    ticket_id: str
    event_id: str
    tier_name: str
    valid_days: int
    not_before: int
    not_after: int
    key_id: str


def looks_like_signed_qr(value: str | None) -> bool:
    return bool(value) and value.startswith(f"{PREFIX}.") and value.count(".") == 2


def verify(
    token: str,
    *,
    public_key: bytes | None = None,
    now: float | None = None,
    check_window: bool = True,
) -> VerifiedTicket:
    """Check a QR. Raises QRError with a stable ``reason``:

    malformed | unknown_key | bad_signature | not_yet_valid | expired
    """
    if not looks_like_signed_qr(token):
        raise QRError("malformed", "not a Festify ticket code")
    prefix, payload_b64, signature_b64 = token.split(".")

    key_bytes = public_key or public_key_bytes()
    try:
        signature = _unb64(signature_b64)
        payload = json.loads(_unb64(payload_b64))
    except Exception as exc:  # noqa: BLE001
        raise QRError("malformed", "could not decode") from exc

    if not isinstance(payload, dict) or payload.get("v") != VERSION:
        raise QRError("malformed", "unsupported version")
    if payload.get("k") != key_id(key_bytes):
        raise QRError("unknown_key", "signed by a different key")

    try:
        Ed25519PublicKey.from_public_bytes(key_bytes).verify(
            signature, f"{prefix}.{payload_b64}".encode("ascii")
        )
    except InvalidSignature as exc:
        raise QRError("bad_signature", "signature does not match") from exc

    try:
        ticket = VerifiedTicket(
            ticket_id=str(payload["t"]),
            event_id=str(payload["e"]),
            tier_name=str(payload.get("r") or ""),
            valid_days=int(payload.get("d") or 1),
            not_before=int(payload["nb"]),
            not_after=int(payload["na"]),
            key_id=str(payload["k"]),
        )
    except (KeyError, TypeError, ValueError) as exc:
        raise QRError("malformed", "missing fields") from exc

    if check_window:
        moment = now if now is not None else time.time()
        if moment + CLOCK_SKEW_SECONDS < ticket.not_before:
            raise QRError("not_yet_valid", "this ticket is not valid yet")
        if moment - CLOCK_SKEW_SECONDS > ticket.not_after:
            raise QRError("expired", "this ticket has expired")
    return ticket
