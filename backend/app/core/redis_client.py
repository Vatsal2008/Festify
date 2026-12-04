"""Upstash Redis over its REST API.

Commands are sent as a JSON array in the request body rather than as URL
path segments. The path form put values -- one-time codes, email
addresses -- into request URLs, which end up in proxy and provider logs,
and it broke on any value containing '/' or '?'. The body form has
neither problem and is what Upstash documents for arbitrary values.
"""
import httpx

from app.core.config import settings


def _headers() -> dict:
    return {"Authorization": f"Bearer {settings.upstash_redis_rest_token}"}


def command(*args):
    """Run one Redis command and return its result."""
    response = httpx.post(
        settings.upstash_redis_rest_url,
        headers=_headers(),
        json=[str(a) for a in args],
        timeout=10,
    )
    response.raise_for_status()
    return response.json().get("result")


def set_with_ttl(key: str, value: str, ttl_seconds: int) -> None:
    command("SET", key, value, "EX", int(ttl_seconds))


def get(key: str) -> str | None:
    return command("GET", key)


def delete(*keys: str) -> None:
    if keys:
        command("DEL", *keys)


def incr_with_ttl(key: str, ttl_seconds: int) -> int:
    """Increment a counter, starting its expiry window on first use.

    Atomic increment rather than get-then-set, so two concurrent requests
    cannot both read 9 and both write 10 past a limit of 10.
    """
    count = int(command("INCR", key) or 0)
    if count == 1:
        command("EXPIRE", key, int(ttl_seconds))
    return count


def ttl(key: str) -> int:
    """Seconds until the key expires; negative if missing or persistent."""
    return int(command("TTL", key) or -2)


def ping() -> bool:
    return command("PING") == "PONG"


def scan_delete(pattern: str, batch: int = 200) -> int:
    """Delete every key matching `pattern`. SCAN, not KEYS, so a large
    keyspace is walked in steps instead of blocking Redis."""
    cursor, deleted = "0", 0
    while True:
        cursor, keys = command("SCAN", cursor, "MATCH", pattern, "COUNT", batch)
        if keys:
            command("DEL", *keys)
            deleted += len(keys)
        if str(cursor) == "0":
            return deleted
