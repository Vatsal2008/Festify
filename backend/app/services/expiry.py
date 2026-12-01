"""Event expiry and retention.

Two stages, run hourly:

  expire  Every event past its end time becomes ``expired``, along with its
          unscanned tickets. The flip is one SQL statement
          (expire_finished_events) so it is atomic. An aggregate row is
          written to event_history for each.

  purge   Events that have been expired for longer than the retention window
          (default 30 days, EVENT_RETENTION_DAYS) are deleted for good: the
          aggregate is refreshed first, then the event's files in storage,
          its Redis keys, and finally the event row itself, whose dependent
          rows go with it (foreign keys are ON DELETE CASCADE since
          migration 0012).

Order inside a purge is deliberate: the aggregate, then files and cache,
then the database row last. Anything that fails leaves the event in place
for the next run to retry; the one thing that must never happen is the row
being deleted while the aggregate or the files are not accounted for.

"Removed from public surfaces immediately" does not depend on this job: the
public feed filters on the event's end time directly. The job only makes the
state explicit and reclaims space.
"""
import logging
from datetime import datetime, timedelta, timezone

from app.core import cache, redis_client
from app.core.config import settings
from app.core.supabase_client import get_supabase
from app.routers.media import BUCKET as MEDIA_BUCKET

logger = logging.getLogger(__name__)

PURGE_BATCH = 25


def _now() -> datetime:
    return datetime.now(timezone.utc)


def run_expiry(now: datetime | None = None) -> dict:
    supabase = get_supabase()
    now = now or _now()

    rows = supabase.rpc("expire_finished_events", {"p_now": now.isoformat()}).execute().data or []
    ids = [r["event_id"] if isinstance(r, dict) else r for r in rows]

    archived, failed = 0, []
    for event_id in ids:
        try:
            supabase.rpc("archive_event_history", {"p_event_id": event_id}).execute()
            archived += 1
        except Exception:  # noqa: BLE001
            # The flip already happened; the aggregate is refreshed again
            # at purge time, so a miss here costs nothing permanent.
            logger.exception("expiry: could not archive event %s", event_id)
            failed.append(event_id)

    if ids:
        cache.bump(cache.EVENTS)
        for event_id in ids:
            redis_client.delete(f"live:{event_id}:ver")
    logger.info("expiry: %d events expired, %d archived", len(ids), archived)
    return {"expired": len(ids), "archived": archived, "archive_failed": failed, "event_ids": ids[:50]}


def _storage_paths(supabase, event_id: str) -> list[str]:
    """Every object stored for this event: the ones the database knows about
    and any orphans sitting in its folder."""
    paths = {
        row["storage_path"]
        for row in supabase.table("event_media").select("storage_path").eq("event_id", event_id).execute().data
        if row.get("storage_path")
    }
    try:
        for entry in supabase.storage.from_(MEDIA_BUCKET).list(event_id) or []:
            name = entry.get("name") if isinstance(entry, dict) else getattr(entry, "name", None)
            if name:
                paths.add(f"{event_id}/{name}")
    except Exception:  # noqa: BLE001
        logger.warning("purge: could not list storage folder for %s", event_id, exc_info=True)
    return sorted(paths)


def _delete_files(supabase, paths: list[str]) -> None:
    for i in range(0, len(paths), 100):
        batch = paths[i:i + 100]
        supabase.storage.from_(MEDIA_BUCKET).remove(batch)


def _delete_redis_keys(event_id: str) -> int:
    prefixes = (
        f"live:{event_id}",
        f"rl:gate:{event_id}:",
        f"rl:gate-sync:{event_id}:",
        f"rl:gate-auth:{event_id}:",
    )
    removed = 0
    for prefix in prefixes:
        keys = redis_client.keys_with_prefix(prefix)
        if keys:
            redis_client.delete(*keys)
            removed += len(keys)
    return removed


def purge_event(supabase, event_id: str) -> dict:
    # 1. The aggregate must exist (and be current) before anything is deleted.
    supabase.rpc("archive_event_history", {"p_event_id": event_id}).execute()

    # 2. Files. If this raises, the event stays and the next run retries.
    paths = _storage_paths(supabase, event_id)
    if paths:
        _delete_files(supabase, paths)

    # 3. Cache keys.
    keys = _delete_redis_keys(event_id)

    # 4. The row itself -- dependants cascade.
    supabase.table("events").delete().eq("id", event_id).execute()
    return {"files": len(paths), "redis_keys": keys}


def run_purge(now: datetime | None = None, retention_days: int | None = None) -> dict:
    supabase = get_supabase()
    now = now or _now()
    days = settings.event_retention_days if retention_days is None else retention_days
    cutoff = now - timedelta(days=days)

    candidates = (
        supabase.table("events")
        .select("id, title")
        .eq("status", "expired")
        .lt("expired_at", cutoff.isoformat())
        .limit(PURGE_BATCH)
        .execute()
        .data
    )

    purged, failed, files = [], [], 0
    for event in candidates:
        try:
            result = purge_event(supabase, event["id"])
            purged.append(event["id"])
            files += result["files"]
        except Exception:  # noqa: BLE001
            logger.exception("purge: event %s kept for retry", event["id"])
            failed.append(event["id"])

    if purged:
        cache.bump(cache.EVENTS)
    logger.info("purge: %d deleted, %d kept for retry (retention %dd)", len(purged), len(failed), days)
    return {"purged": len(purged), "failed": failed, "files_deleted": files, "retention_days": days}


def run_cycle() -> dict:
    """One scheduled pass, guarded so several API instances do not all run it.

    Both stages are idempotent, so the lock is an optimisation (and keeps the
    logs readable), not a correctness requirement: if Redis is unreachable the
    pass simply runs.
    """
    interval = max(settings.expiry_job_interval_seconds, 120)
    try:
        if not redis_client.set_if_absent("lock:expiry-job", _now().isoformat(), interval - 60):
            return {"skipped": "another instance ran this pass recently"}
    except Exception:  # noqa: BLE001
        logger.warning("expiry: lock unavailable, running anyway", exc_info=True)
    return {"expiry": run_expiry(), "purge": run_purge()}
