"""In-process scheduler for the hourly expiry job."""
import asyncio
import logging

from fastapi.concurrency import run_in_threadpool

from app.core.config import settings
from app.services import expiry

logger = logging.getLogger(__name__)

STARTUP_DELAY_SECONDS = 45


async def expiry_loop() -> None:
    """Run expiry + purge forever, once per EXPIRY_JOB_INTERVAL_SECONDS.

    The first pass waits a little so a cold start answers its first request
    before spending time on housekeeping.
    """
    await asyncio.sleep(STARTUP_DELAY_SECONDS)
    while True:
        try:
            summary = await run_in_threadpool(expiry.run_cycle)
            logger.info("expiry job: %s", summary)
        except asyncio.CancelledError:
            raise
        except Exception:  # noqa: BLE001
            # Never let one bad pass kill the loop.
            logger.exception("expiry job failed; will retry next interval")
        await asyncio.sleep(max(settings.expiry_job_interval_seconds, 120))
