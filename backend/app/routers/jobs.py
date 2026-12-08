"""Scheduled jobs: event expiry and the retention purge.

Called by the scheduler (.github/workflows/lifecycle-cron.yml) with the
shared X-Cron-Secret, or by a stepped-up super admin. The purge only
deletes with execute=true; without it, it reports what it would do.
"""
import hmac

from fastapi import APIRouter, Depends, Header, HTTPException, Query, Request

from app.authz import require_super_admin
from app.core import ratelimit
from app.core.config import settings
from app.core.supabase_client import get_supabase
from app.deps import get_current_user_optional
from app.services import lifecycle

router = APIRouter(prefix="/internal/jobs", tags=["jobs"])


def scheduler_or_super_admin(
    request: Request,
    x_cron_secret: str | None = Header(default=None),
    user: dict | None = Depends(get_current_user_optional),
) -> str | None:
    """The actor's user id, or None for the scheduler."""
    if x_cron_secret is not None:
        # Wrong guesses are rate-limited per IP; the secret is compared in
        # constant time and an unset secret never matches.
        ratelimit.enforce(f"cron:{ratelimit.client_ip(request)}", 30, 600, "Too many attempts.")
        if settings.cron_secret and hmac.compare_digest(x_cron_secret.encode(), settings.cron_secret.encode()):
            return None
        raise HTTPException(status_code=403, detail="Invalid scheduler secret.")
    if not user:
        raise HTTPException(status_code=401, detail="Not authenticated")
    require_super_admin(user)
    return user["id"]


@router.post("/expire")
def run_expiry(actor_id: str | None = Depends(scheduler_or_super_admin)):
    return lifecycle.expire_events(get_supabase(), actor_id=actor_id)


@router.post("/purge")
def run_purge(
    execute: bool = False,
    limit: int = Query(50, ge=1, le=500),
    actor_id: str | None = Depends(scheduler_or_super_admin),
):
    return lifecycle.purge_expired(
        get_supabase(), settings.retention_days, execute=execute, actor_id=actor_id, limit=limit,
    )
