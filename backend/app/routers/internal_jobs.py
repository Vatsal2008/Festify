"""Endpoints for schedulers outside the API process.

The API runs the expiry job itself (app/jobs.py), but a free Render
instance sleeps when idle and a sleeping process runs nothing. This lets
an external scheduler -- Render Cron, GitHub Actions, cron-job.org -- wake
it and trigger a pass, authenticated by a shared secret.
"""
import secrets

from fastapi import APIRouter, Header, HTTPException
from fastapi.concurrency import run_in_threadpool

from app.core.config import settings
from app.services import expiry

router = APIRouter(prefix="/internal/jobs", tags=["internal"])


@router.post("/expiry")
async def trigger_expiry(x_cron_secret: str | None = Header(default=None)):
    # Disabled entirely until a secret is configured, rather than open.
    if not settings.cron_secret:
        raise HTTPException(status_code=404, detail="Not found")
    if not x_cron_secret or not secrets.compare_digest(x_cron_secret, settings.cron_secret):
        raise HTTPException(status_code=401, detail="Invalid cron secret")
    return await run_in_threadpool(expiry.run_cycle)
