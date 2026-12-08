"""Fixed-window rate limits in Redis, with a 429 the client can act on.

The 429 carries `Retry-After` and a `retry_after` field in the body, so
the UI can count down to the exact second instead of guessing -- a
guessed cooldown that is shorter than the server's just earns another
429, which reads as the feature being broken.
"""
from fastapi import HTTPException, Request

from app.core import redis_client


def client_ip(request: Request | None) -> str:
    """Best-effort caller address behind Render's proxy (Cloudflare).

    CF-Connecting-IP is set by Cloudflare and overwritten if a client
    sends its own. X-Forwarded-For's first entry is the fallback; it can
    be spoofed where no trusted proxy rewrites it, so per-IP limits are a
    second line behind per-account and per-token ones, never the only one.
    """
    if request is None:
        return "unknown"
    for header in ("cf-connecting-ip", "true-client-ip"):
        value = request.headers.get(header)
        if value:
            return value.strip()
    forwarded = request.headers.get("x-forwarded-for")
    if forwarded:
        return forwarded.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


def enforce(key: str, limit: int, window_seconds: int, message: str) -> int:
    """Count one hit against `key`; raise 429 once past `limit`.

    Returns the count so far (including this hit).
    """
    count = redis_client.incr_with_ttl(f"rl:{key}", window_seconds)
    if count > limit:
        retry_after = redis_client.ttl(f"rl:{key}")
        if retry_after <= 0:
            retry_after = window_seconds
        raise HTTPException(
            status_code=429,
            detail={"code": "rate_limited", "message": message, "retry_after": retry_after},
            headers={"Retry-After": str(retry_after)},
        )
    return count
