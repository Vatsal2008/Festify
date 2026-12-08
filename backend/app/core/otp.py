"""One-time codes: issue, store hashed, verify in constant time with a
per-code attempt limit.

Three flows had their own copy of this and only one got it right: the
super-admin step-up and college-email checks compared with `!=` and
allowed unlimited guesses, which makes a six-digit code a matter of
patience. They now share this module.

Codes are stored as a salted SHA-256, never in clear, together with an
attempt counter and any payload the flow needs back on success.
"""
import hashlib
import hmac
import json
import secrets
from dataclasses import dataclass

from app.core import redis_client

MAX_ATTEMPTS = 5


@dataclass
class OtpResult:
    ok: bool
    reason: str = ""            # "expired" | "wrong" | "locked"
    attempts_left: int = 0
    payload: dict | None = None


def new_code() -> str:
    return f"{secrets.randbelow(1_000_000):06d}"


def _digest(key: str, code: str, salt: str) -> str:
    return hashlib.sha256(f"{salt}:{key}:{code}".encode()).hexdigest()


def store(key: str, code: str, ttl_seconds: int, payload: dict | None = None) -> None:
    salt = secrets.token_hex(8)
    record = {"h": _digest(key, code, salt), "s": salt, "a": 0, "p": payload or {}}
    redis_client.set_with_ttl(key, json.dumps(record), ttl_seconds)


def verify(key: str, code: str, ttl_seconds: int, max_attempts: int = MAX_ATTEMPTS) -> OtpResult:
    """Check `code` against the stored one. Burns the code on success
    and after `max_attempts` wrong guesses."""
    raw = redis_client.get(key)
    if not raw:
        return OtpResult(ok=False, reason="expired")
    try:
        record = json.loads(raw)
        expected, salt, attempts = record["h"], record["s"], int(record["a"])
    except (ValueError, KeyError, TypeError):
        # A code stored in the pre-hash format by the previous release.
        redis_client.delete(key)
        return OtpResult(ok=False, reason="expired")

    if attempts >= max_attempts:
        redis_client.delete(key)
        return OtpResult(ok=False, reason="locked")

    supplied = _digest(key, (code or "").strip(), salt)
    if not hmac.compare_digest(supplied, expected):
        attempts += 1
        if attempts >= max_attempts:
            redis_client.delete(key)
            return OtpResult(ok=False, reason="locked")
        record["a"] = attempts
        # Keep the remaining lifetime rather than restarting it, so wrong
        # guesses cannot extend a code indefinitely.
        remaining = redis_client.ttl(key)
        redis_client.set_with_ttl(key, json.dumps(record), remaining if remaining > 0 else ttl_seconds)
        return OtpResult(ok=False, reason="wrong", attempts_left=max_attempts - attempts)

    redis_client.delete(key)
    return OtpResult(ok=True, payload=record.get("p") or {})


def raise_for(result: OtpResult) -> None:
    """Translate a failed verification into the HTTP error the UI expects.

    The client tells these apart by `code`, so "request a new one" and
    "try again" can be different buttons rather than one red sentence.
    """
    from fastapi import HTTPException

    if result.reason == "expired":
        raise HTTPException(
            status_code=400,
            detail={"code": "otp_expired", "message": "That code has expired or was never sent. Request a new one."},
        )
    if result.reason == "locked":
        raise HTTPException(
            status_code=429,
            detail={"code": "otp_locked", "message": "Too many wrong attempts. Request a new code."},
        )
    raise HTTPException(
        status_code=400,
        detail={
            "code": "otp_wrong",
            "message": f"Incorrect code. {result.attempts_left} attempt{'s' if result.attempts_left != 1 else ''} left.",
            "attempts_left": result.attempts_left,
        },
    )
