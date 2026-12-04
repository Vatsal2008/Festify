"""Read-through cache for public lists, in Upstash Redis.

Keys are versioned per namespace: `cache:events:v7:<hash of params>`.
Invalidation is a single INCR of the namespace version, which orphans
every key built on the old version at once -- no SCAN, no list of keys
to keep in step -- and the orphans age out on their short TTL.

The cache is never allowed to break a read: if Redis is unreachable the
caller just computes the value.
"""
import hashlib
import json
import logging

from app.core import redis_client

logger = logging.getLogger(__name__)

EVENTS = "events"


def _version(namespace: str) -> str:
    return redis_client.get(f"cache:v:{namespace}") or "0"


def key_for(namespace: str, params: dict) -> str:
    digest = hashlib.sha256(json.dumps(params, sort_keys=True, default=str).encode()).hexdigest()[:24]
    return f"cache:{namespace}:v{_version(namespace)}:{digest}"


def get_or_compute(namespace: str, params: dict, ttl_seconds: int, compute):
    """Return (value, hit)."""
    try:
        key = key_for(namespace, params)
        raw = redis_client.get(key)
        if raw is not None:
            return json.loads(raw), True
    except Exception:
        logger.warning("cache read failed for %s; computing directly", namespace, exc_info=True)
        return compute(), False

    value = compute()
    try:
        redis_client.set_with_ttl(key, json.dumps(value, default=str), ttl_seconds)
    except Exception:
        logger.warning("cache write failed for %s", namespace, exc_info=True)
    return value, False


def invalidate(namespace: str = EVENTS) -> None:
    """Bump the namespace version. Every write that changes what a public
    list shows calls this: event create/edit/status change, tiers, media,
    ticket issuance, expiry."""
    try:
        redis_client.command("INCR", f"cache:v:{namespace}")
    except Exception:
        # A missed invalidation is bounded by the TTL; failing the write
        # that triggered it would be worse.
        logger.warning("cache invalidation failed for %s", namespace, exc_info=True)
