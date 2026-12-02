"""Upstash Redis over its REST API.

Commands are POSTed as a JSON array to the base URL
(``["SET", "k", "v", "EX", 60]``). The previous implementation put the
value in the URL path, which breaks on any value containing ``/``, ``?`` or
``#`` and caps out at the URL length limit -- unusable for caching a page of
events as JSON.

When no Redis URL is configured (local development, tests) an in-process
store with the same semantics is used instead, so the cache, rate limits and
live counters work without any infrastructure. That store is per-process, so
it is NOT a substitute for Redis in a multi-instance deployment;
``is_shared()`` lets callers and /health/config say which one is live.
"""
import logging
import threading
import time

import httpx

from app.core.config import settings

logger = logging.getLogger(__name__)

_local = threading.local()


class RedisError(RuntimeError):
    pass


def is_shared() -> bool:
    """True when backed by real Redis, False for the in-process fallback."""
    return bool(settings.upstash_redis_rest_url)


# ---------------------------------------------------------------------------
# In-process fallback
# ---------------------------------------------------------------------------
_mem_lock = threading.Lock()
_mem: dict[str, tuple[str, float | None]] = {}  # key -> (value, expires_at)


def _mem_get(key: str) -> str | None:
    item = _mem.get(key)
    if item is None:
        return None
    value, expires = item
    if expires is not None and expires <= time.monotonic():
        _mem.pop(key, None)
        return None
    return value


def _memory_command(*args):
    cmd = str(args[0]).upper()
    with _mem_lock:
        if cmd == "GET":
            return _mem_get(args[1])
        if cmd == "SET":
            key, value = args[1], str(args[2])
            rest = [str(a).upper() if isinstance(a, str) else a for a in args[3:]]
            nx = "NX" in rest
            ttl = None
            if "EX" in rest:
                ttl = float(rest[rest.index("EX") + 1])
            if nx and _mem_get(key) is not None:
                return None
            _mem[key] = (value, time.monotonic() + ttl if ttl else None)
            return "OK"
        if cmd == "DEL":
            removed = 0
            for key in args[1:]:
                removed += 1 if _mem.pop(key, None) is not None else 0
            return removed
        if cmd == "INCR":
            key = args[1]
            current = _mem_get(key)
            expires = _mem.get(key, (None, None))[1]
            new = int(current or 0) + 1
            _mem[key] = (str(new), expires)
            return new
        if cmd == "TTL":
            item = _mem.get(args[1])
            if item is None or _mem_get(args[1]) is None:
                return -2
            return -1 if item[1] is None else max(0, int(round(item[1] - time.monotonic())))
        if cmd == "EXPIRE":
            key, ttl = args[1], float(args[2])
            item = _mem.get(key)
            if item is None:
                return 0
            _mem[key] = (item[0], time.monotonic() + ttl)
            return 1
        if cmd == "SCAN_PREFIX":  # internal helper, not a Redis command
            prefix = args[1]
            return [k for k in list(_mem) if k.startswith(prefix) and _mem_get(k) is not None]
    raise RedisError(f"in-memory store does not support {cmd}")


def reset_memory_store() -> None:
    """Test helper: forget everything held by the fallback."""
    with _mem_lock:
        _mem.clear()


# ---------------------------------------------------------------------------
# Real Redis
# ---------------------------------------------------------------------------
def _http() -> httpx.Client:
    """One keep-alive client per thread.

    Reusing the connection removes a TLS handshake from every cache read;
    thread-local for the same reason the Supabase client is -- the threadpool
    reuses threads, but no pool is ever shared between two of them.
    """
    client = getattr(_local, "client", None)
    if client is None:
        client = httpx.Client(timeout=5)
        _local.client = client
    return client


def command(*args, timeout: float = 5):
    if not is_shared():
        return _memory_command(*args)

    response = _http().post(
        settings.upstash_redis_rest_url,
        json=[str(a) if not isinstance(a, (int, float)) else a for a in args],
        headers={"Authorization": f"Bearer {settings.upstash_redis_rest_token}"},
        timeout=timeout,
    )
    response.raise_for_status()
    body = response.json()
    if "error" in body:
        raise RedisError(body["error"])
    return body.get("result")


# ---------------------------------------------------------------------------
# Helpers (the original three keep their signatures)
# ---------------------------------------------------------------------------
def set_with_ttl(key: str, value: str, ttl_seconds: int) -> None:
    command("SET", key, value, "EX", int(ttl_seconds))


def get(key: str) -> str | None:
    return command("GET", key)


def delete(*keys: str) -> None:
    if keys:
        command("DEL", *keys)


def incr(key: str) -> int:
    return int(command("INCR", key))


def incr_with_ttl(key: str, ttl_seconds: int) -> int:
    """Atomic-enough counter for fixed-window rate limiting.

    The window starts at the first hit and the key cleans itself up. The key
    is created WITH its expiry in a single command (SET ... EX NX), and only
    then incremented. The earlier INCR-then-EXPIRE left a gap: if the process
    died, or the second request failed, between the two, the counter had no
    TTL and the caller was locked out permanently.
    """
    command("SET", key, 0, "EX", int(ttl_seconds), "NX")
    return int(command("INCR", key))


def set_if_absent(key: str, value: str, ttl_seconds: int) -> bool:
    """SET NX EX -- used as a cross-instance lock. True if this caller won."""
    return command("SET", key, value, "NX", "EX", int(ttl_seconds)) == "OK"


def keys_with_prefix(prefix: str) -> list[str]:
    """Keys under a prefix. Real Redis uses SCAN, never KEYS (which blocks)."""
    if not is_shared():
        return _memory_command("SCAN_PREFIX", prefix)
    found: list[str] = []
    cursor = "0"
    while True:
        cursor, batch = command("SCAN", cursor, "MATCH", f"{prefix}*", "COUNT", 200)
        found.extend(batch)
        if str(cursor) == "0":
            return found
