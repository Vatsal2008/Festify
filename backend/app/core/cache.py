"""Read-through JSON cache with write-time invalidation.

Invalidation is by *namespace version*, not by deleting keys. Every cached
value is stored under ``fc:{namespace}:v{N}:{key}``; a write calls
``bump(namespace)``, which increments N, and every previously cached value
under that namespace becomes unreachable at once. There is no key scan, no
tag bookkeeping, and nothing to forget to delete -- the old entries simply
age out on their TTL.

The version itself is memoised in-process for ``VERSION_MEMO_SECONDS`` so a
cache hit costs one Redis round trip, not two. The cost is that an instance
other than the one that wrote may serve a stale value for up to that long
(the writing instance sees its own write immediately).

Caching must never break a request: every Redis failure degrades to "call
the loader".
"""
import hashlib
import json
import logging
import threading
import time
from typing import Any, Callable

from app.core import redis_client

logger = logging.getLogger(__name__)

VERSION_MEMO_SECONDS = 2.0

EVENTS = "events"

_memo_lock = threading.Lock()
_version_memo: dict[str, tuple[int, float]] = {}
_last_warning = 0.0


def _warn(message: str, exc: Exception) -> None:
    """Log cache trouble at most once a minute so an outage is visible
    without turning every request into a log line."""
    global _last_warning
    now = time.monotonic()
    if now - _last_warning > 60:
        _last_warning = now
        logger.warning("cache: %s (%s: %s)", message, type(exc).__name__, exc)


def _version_key(namespace: str) -> str:
    return f"fc:{namespace}:ver"


def version(namespace: str) -> int:
    now = time.monotonic()
    with _memo_lock:
        memo = _version_memo.get(namespace)
        if memo and memo[1] > now:
            return memo[0]
    try:
        raw = redis_client.get(_version_key(namespace))
        current = int(raw) if raw else 1
    except Exception as exc:  # noqa: BLE001
        _warn("version read failed", exc)
        current = 1
    with _memo_lock:
        _version_memo[namespace] = (current, now + VERSION_MEMO_SECONDS)
    return current


def bump(namespace: str) -> None:
    """Invalidate everything cached under a namespace."""
    try:
        new = redis_client.incr(_version_key(namespace))
        # A fresh counter starts at 1, which is also the "never bumped"
        # default; step past it so the first bump always changes the key.
        if new == 1:
            new = redis_client.incr(_version_key(namespace))
    except Exception as exc:  # noqa: BLE001
        _warn("bump failed", exc)
        new = int(time.time())  # still invalidates this instance
    with _memo_lock:
        _version_memo[namespace] = (new, time.monotonic() + VERSION_MEMO_SECONDS)


def make_key(namespace: str, *parts: Any) -> str:
    digest = hashlib.sha1(
        json.dumps(parts, sort_keys=True, default=str).encode("utf-8")
    ).hexdigest()[:20]
    return f"fc:{namespace}:v{version(namespace)}:{digest}"


def get_or_set(
    namespace: str,
    parts: tuple,
    ttl_seconds: int,
    loader: Callable[[], Any],
) -> tuple[Any, bool]:
    """Return (value, was_cache_hit). ``loader`` runs only on a miss."""
    key = make_key(namespace, *parts)
    try:
        raw = redis_client.get(key)
        if raw is not None:
            return json.loads(raw), True
    except Exception as exc:  # noqa: BLE001
        _warn("read failed", exc)

    value = loader()

    try:
        redis_client.set_with_ttl(key, json.dumps(value, default=str), ttl_seconds)
    except Exception as exc:  # noqa: BLE001
        _warn("write failed", exc)
    return value, False


def reset_for_tests() -> None:
    with _memo_lock:
        _version_memo.clear()
    redis_client.reset_memory_store()
