"""Super admin login -- email and a one-time code, independent of Google.

Super admins used to be ordinary Google accounts carrying a flag, which
meant the panel could only be reached by first signing in as a normal
user. This is a login of its own: enter an approved email, receive a
code, and get a session. No Google, no password, no shared secret to
leak.

Only addresses in super_admins (or the SUPER_ADMIN_EMAILS bootstrap) can
receive a code, so an unapproved address can never obtain a session no
matter what it sends.
"""
import logging
import secrets
from datetime import datetime, timedelta, timezone

import jwt
from fastapi import APIRouter, Body, Depends, HTTPException, Request

from app.authz import (
    bootstrap_super_admin_emails,
    has_super_admin_session,
    session_key,
    super_admin,
)
from app.core import otp, ratelimit, redis_client
from app.core.config import settings
from app.core.email_client import EmailError, mask_email, send_email
from app.core.email_client import http_error as email_http_error
from app.core.supabase_client import get_supabase
from app.deps import get_current_user

router = APIRouter(prefix="/auth/super", tags=["super-auth"])
logger = logging.getLogger(__name__)

OTP_TTL = 600           # 10 minutes
SESSION_HOURS = 8
RESEND_COOLDOWN = 30    # the UI's resend countdown; the rate limit is the real cap
REQUEST_WINDOW = 600    # 10 minutes
# Generous enough to survive a few genuine failures -- a slow cold start
# or a relay hiccup makes people retry, and locking them out for that is
# punishing the wrong thing. Still far too low to be useful for probing.
MAX_REQUESTS = 10       # per email per window


def is_approved_email(supabase, email: str) -> bool:
    """Whether this address may hold a super admin session."""
    email = (email or "").strip().lower()
    if not email:
        return False
    if email in bootstrap_super_admin_emails():
        return True
    rows = (
        supabase.table("super_admins")
        .select("id, is_active")
        .ilike("email", email)
        .execute()
    )
    return any(r.get("is_active", True) for r in rows.data)


def _find_or_create_user(supabase, email: str) -> dict:
    """The session still needs a users row to hang on.

    A super admin approved by email may never have signed in with Google,
    so there may be no account yet. One is created on first successful
    login rather than blocking it.
    """
    existing = supabase.table("users").select("*").ilike("email", email).execute()
    if existing.data:
        return existing.data[0]

    created = (
        supabase.table("users")
        .insert({"email": email.lower(), "full_name": email.split("@")[0]})
        .execute()
    )
    return created.data[0]


# Set when every transport failed on a real send. While it is set, the
# request endpoint answers 503 for *every* address, approved or not, so
# an outage cannot be used to tell approved addresses from the rest
# (approved ones would fail, unapproved ones would "succeed").
EMAIL_DEGRADED_KEY = "email_degraded"
EMAIL_DEGRADED_TTL = 90


@router.post("/request-code")
def request_code(request: Request, body: dict = Body(...)):
    email = (body.get("email") or "").strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=422, detail="Enter a valid email address.")

    # Per address, so this endpoint cannot hammer an admin's inbox; per
    # IP, so it cannot be used to probe addresses in bulk.
    ratelimit.enforce(
        f"sa_login_ip:{ratelimit.client_ip(request)}", 30, REQUEST_WINDOW,
        "Too many sign-in attempts from this network. Wait a few minutes and try again.",
    )
    ratelimit.enforce(
        f"sa_login_rate:{email}", MAX_REQUESTS, REQUEST_WINDOW,
        "Too many code requests for this address. Wait a few minutes and try again.",
    )

    if redis_client.get(EMAIL_DEGRADED_KEY):
        raise email_http_error(EmailError("degraded"))

    supabase = get_supabase()
    approved = is_approved_email(supabase, email)

    if approved:
        code = otp.new_code()
        try:
            transport = send_email(
                to=email,
                subject="Festify admin sign-in code",
                body=(
                    f"Your Festify admin sign-in code is {code}.\n\n"
                    f"It expires in {OTP_TTL // 60} minutes.\n\n"
                    "If you did not try to sign in, ignore this email — "
                    "the code is useless without access to this inbox."
                ),
            )
        except EmailError as e:
            redis_client.set_with_ttl(EMAIL_DEGRADED_KEY, "1", EMAIL_DEGRADED_TTL)
            raise email_http_error(e)

        # Stored only after the send succeeds: a code that never arrived
        # must not sit here waiting to be accepted.
        otp.store(f"sa_login:{email}", code, OTP_TTL)
        logger.info("Super admin code sent to %s via %s", mask_email(email), transport)
    else:
        # Deliberately indistinguishable from success. Saying "not an
        # admin" would turn this form into a way to discover exactly
        # which addresses hold the highest privilege on the platform.
        logger.warning("Super admin code requested for unapproved address %s", mask_email(email))

    return {
        "message": "If that address is approved, a sign-in code is on its way.",
        "expires_in_seconds": OTP_TTL,
        "resend_after_seconds": RESEND_COOLDOWN,
    }


@router.post("/verify-code")
def verify_code(request: Request, body: dict = Body(...)):
    email = (body.get("email") or "").strip().lower()
    code = (body.get("code") or "").strip()
    if not email or not code:
        raise HTTPException(status_code=422, detail="Email and code are both required.")

    # Per-code attempts are limited by otp.verify; this stops one caller
    # spreading guesses across many pending codes.
    ratelimit.enforce(
        f"sa_verify_ip:{ratelimit.client_ip(request)}", 30, REQUEST_WINDOW,
        "Too many attempts from this network. Wait a few minutes and try again.",
    )

    result = otp.verify(f"sa_login:{email}", code, OTP_TTL)
    if not result.ok:
        otp.raise_for(result)

    supabase = get_supabase()
    # Re-check approval at verification. A grant could have been revoked
    # in the ten minutes since the code was issued.
    if not is_approved_email(supabase, email):
        raise HTTPException(status_code=403, detail="This address is no longer approved.")

    user = _find_or_create_user(supabase, email)

    # Link the grant to the account now that one exists, and record the
    # login so a dormant or unexpected admin is visible in the list.
    supabase.table("super_admins").update(
        {"user_id": user["id"], "last_login_at": datetime.now(timezone.utc).isoformat()}
    ).ilike("email", email).execute()

    # Without this the failure is "InvalidKeyError: HMAC key must not be
    # empty" raised from deep inside the JWT library, surfaced as a bare
    # 500 -- which reads as the login being broken rather than as one
    # unset environment variable.
    if not (settings.jwt_secret or "").strip():
        logger.error("JWT_SECRET is not set; cannot issue a session token")
        raise HTTPException(
            status_code=500,
            detail="The server is missing JWT_SECRET, so it cannot issue a session. Set it in the backend environment.",
        )

    token = issue_session_token(user["id"], SESSION_HOURS * 3600)

    return {
        "access_token": token,
        "token_type": "bearer",
        "user": {**user, "is_super_admin": True},
        "expires_in_seconds": SESSION_HOURS * 3600,
    }


def issue_session_token(user_id: str, marker_ttl: int, token_exp: datetime | None = None) -> str:
    """A JWT bound to a fresh super-admin session marker.

    The `sa` claim and the Redis marker carry the same random value;
    authz.has_super_admin_session requires them to match. Writing the
    marker replaces any previous one, so the account's earlier
    super-admin session (another device, an older step-up) ends here.
    `token_exp` lets the step-up flow keep the user's normal token
    lifetime while the marker expires sooner on its own.
    """
    sid = secrets.token_urlsafe(24)
    redis_client.set_with_ttl(session_key(user_id), sid, marker_ttl)
    exp = token_exp or (datetime.now(timezone.utc) + timedelta(seconds=marker_ttl))
    return jwt.encode({"sub": user_id, "exp": exp, "sa": sid}, settings.jwt_secret, algorithm="HS256")


# ── managing who is approved ──────────────────────────────────────
#
# The one API for this. /super-admins in platform.py, keyed by user id,
# is a deprecated alias that calls the helpers below, so both paths share
# the same safeguards: you cannot remove yourself, the platform cannot be
# left with no admin, and a removed admin's live session ends at once.

def list_admin_rows(supabase) -> list[dict]:
    return supabase.table("super_admins").select("*").order("created_at").execute().data or []


def add_admin_by_email(supabase, email: str, granted_by: str) -> dict:
    email = (email or "").strip().lower()
    if "@" not in email:
        raise HTTPException(status_code=422, detail="Enter a valid email address.")
    if supabase.table("super_admins").select("id").ilike("email", email).execute().data:
        raise HTTPException(status_code=409, detail="That address is already an admin.")

    # No user account required: the point is to approve someone before
    # they have ever signed in.
    existing_user = supabase.table("users").select("id").ilike("email", email).execute()
    inserted = (
        supabase.table("super_admins")
        .insert({
            "email": email,
            "user_id": existing_user.data[0]["id"] if existing_user.data else None,
            "granted_by": granted_by,
            "is_active": True,
        })
        .execute()
    )
    _audit(supabase, granted_by, "super_admin.granted", inserted.data[0]["id"], {"email": mask_email(email)})

    # Tell them. The grant stands even if the email does not go out --
    # the inviter sees `invite_email` and can pass the news on by hand.
    invite = {"sent": True}
    try:
        send_email(
            to=email,
            subject="You have Festify Admin Panel access",
            body=(
                "You have been approved for the Festify Admin Panel.\n\n"
                "Sign in at /super on the Festify site with this email address. "
                "We will send a one-time code each time you sign in; no password is needed.\n\n"
                "If you were not expecting this, ignore this email."
            ),
        )
    except EmailError as e:
        invite = {"sent": False, "reasons": e.reasons}
    return {**inserted.data[0], "invite_email": invite}


def remove_admin_row(supabase, target: dict, current_user: dict) -> None:
    me_email = (current_user.get("email") or "").lower()
    if (target.get("email") or "").lower() == me_email or (
        target.get("user_id") and target.get("user_id") == current_user.get("id")
    ):
        # Removing your own access mid-session could leave the platform
        # with no reachable admin at all.
        raise HTTPException(status_code=409, detail="You cannot remove your own admin access.")

    active = [r for r in list_admin_rows(supabase) if r.get("is_active", True)]
    others = [r for r in active if r.get("id") != target.get("id")]
    if not others and not bootstrap_super_admin_emails():
        raise HTTPException(
            status_code=409,
            detail="This is the last super admin. Add another before removing this one.",
        )

    supabase.table("super_admins").delete().eq("id", target["id"]).execute()
    if target.get("user_id"):
        redis_client.delete(session_key(target["user_id"]))
    _audit(supabase, current_user["id"], "super_admin.removed", target["id"],
           {"email": mask_email(target.get("email"))})


def _audit(supabase, actor_id, action, target_id, metadata):
    try:
        supabase.table("audit_log").insert({
            "actor_id": actor_id, "action_type": action, "target_type": "super_admin",
            "target_id": target_id, "metadata": metadata,
        }).execute()
    except Exception:
        logger.exception("audit write failed: %s", action)


@router.get("/admins")
def list_admins(current_user: dict = Depends(super_admin)):
    return {
        "admins": list_admin_rows(get_supabase()),
        "bootstrap_emails": sorted(bootstrap_super_admin_emails()),
    }


@router.post("/admins")
def add_admin(body: dict = Body(...), current_user: dict = Depends(super_admin)):
    return add_admin_by_email(get_supabase(), body.get("email"), current_user["id"])


@router.delete("/admins/{admin_id}")
def remove_admin(admin_id: str, current_user: dict = Depends(super_admin)):
    supabase = get_supabase()
    row = supabase.table("super_admins").select("*").eq("id", admin_id).execute()
    if not row.data:
        raise HTTPException(status_code=404, detail="No such admin")
    remove_admin_row(supabase, row.data[0], current_user)
    return {"removed": admin_id}


@router.post("/logout")
def logout(current_user: dict = Depends(get_current_user)):
    # Only end the marker this token holds; a stale token must not be able
    # to sign out the session that replaced it.
    if has_super_admin_session(current_user):
        redis_client.delete(session_key(current_user["id"]))
    return {"logged_out": True}
