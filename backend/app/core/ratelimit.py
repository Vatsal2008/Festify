"""Fixed-window rate limiting on top of Redis (or the in-process fallback)."""
import logging

from fastapi import HTTPException, Request

from app.core import redis_client

logger = logging.getLogger(__name__)


def client_ip(request: Request) -> str:
    """Best-effort caller address.

    The *last* X-Forwarded-For entry is the one our own proxy appended; the
    earlier ones are whatever the client chose to send, so trusting the
    first would let anyone dodge a limit by inventing an address.
    """
    forwarded = request.headers.get("x-forwarded-for", "")
    if forwarded:
        return forwarded.split(",")[-1].strip()
    return request.client.host if request.client else "unknown"


def hit(key: str, limit: int, window_seconds: int, *, fail_closed: bool = False) -> None:
    """Count one attempt against ``key``; raise 429 once over ``limit``.

    ``fail_closed`` decides what a Redis outage means. Brute-forceable
    credentials (a PIN) should refuse rather than go unmetered; ordinary
    request throttling should let traffic through rather than take the
    site down with the cache.
    """
    try:
        count = redis_client.incr_with_ttl(f"rl:{key}", window_seconds)
    except Exception as exc:  # noqa: BLE001
        logger.warning("rate limiter unavailable (%s: %s)", type(exc).__name__, exc)
        if fail_closed:
            raise HTTPException(status_code=503, detail="Temporarily unavailable, try again shortly")
        return
    if count > limit:
        raise HTTPException(
            status_code=429,
            detail="Too many attempts. Wait a minute and try again.",
            headers={"Retry-After": str(window_seconds)},
        )
