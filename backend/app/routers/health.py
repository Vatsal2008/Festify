import logging
import socket
import time
from concurrent.futures import ThreadPoolExecutor

import httpx
from fastapi import APIRouter, Depends, Request

from app.authz import super_admin
from app.core import email_client, ratelimit, redis_client
from app.core.config import settings
from app.core.email_client import active_transport, configured_transports
from app.core.supabase_client import get_supabase

router = APIRouter(tags=["health"])
logger = logging.getLogger(__name__)


@router.get("/health")
def health_check():
    return {"status": "ok"}


@router.get("/health/config")
def config_check():
    """Which external services this deployment is configured for.

    Presence only -- never a value, a length, or an address. A missing
    environment variable on the host is otherwise invisible: the code
    that needs it fails at the moment a user tries to use it, far from
    the deploy that caused it, which is exactly how a missing SMTP
    password reads as "the OTP email just doesn't arrive".

    Deliberately unauthenticated, because the admin surfaces it would
    diagnose are themselves gated behind an emailed code -- if email is
    the thing that is broken, an authenticated check cannot be reached.
    Booleans about whether a service is wired up are not sensitive.
    """

    def configured(*values: str) -> bool:
        return all(bool((v or "").strip()) for v in values)

    transports = configured_transports()
    return {
        "email": {
            # The transport a send tries first, and the full failover
            # order. "none" means no credentials at all; "smtp" alone on a
            # host that firewalls SMTP ports means every send will fail --
            # see /health/egress.
            "transport": active_transport(),
            "failover_order": transports,
            "configured": bool(transports),
            "smtp_host": settings.smtp_host,
            "smtp_port": settings.smtp_port,
            # Which transports have credentials at all. Presence only --
            # this is what distinguishes "the variable is missing" from
            # "the variable is set but another transport outranks it".
            "available": {
                "local_relay": configured(settings.local_api_key, settings.local_mail_url),
                "resend": configured(settings.resend_api_key),
                "brevo": configured(settings.brevo_api_key),
                "smtp": configured(settings.smtp_mail, settings.smtp_password),
            },
            # Configured or not -- never the URL. It used to be returned
            # here, which published a personal tunnel address to anyone.
            "relay": "configured" if configured(settings.local_mail_url) else "not configured",
        },
        # Without a signing key nobody can log in at all, and the failure
        # surfaces from inside the JWT library as a bare 500 rather than
        # as a missing setting.
        "auth": {"jwt_secret_set": configured(settings.jwt_secret)},
        "database": {"configured": configured(settings.supabase_url, settings.supabase_service_role_key)},
        "redis": {"configured": configured(settings.upstash_redis_rest_url, settings.upstash_redis_rest_token)},
        "payments": {"configured": configured(settings.razorpay_key_id, settings.razorpay_key_secret)},
        "google_auth": {"configured": configured(settings.google_client_id)},
    }


# Fixed target list on purpose: an endpoint that connected to a
# caller-supplied host and port would be a port scanner wearing this
# service's IP address.
_EGRESS_TARGETS = (
    ("smtp.gmail.com", 587, "SMTP submission (STARTTLS)"),
    ("smtp.gmail.com", 465, "SMTP over implicit TLS"),
    ("api.resend.com", 443, "HTTPS email API"),
)


def _probe(family: int, sockaddr) -> str:
    sock = socket.socket(family, socket.SOCK_STREAM)
    # Match the timeout the real send uses. A shorter probe reports a
    # merely slow route as a blocked one, which is a worse error than no
    # measurement at all -- it looks authoritative and is wrong.
    sock.settimeout(20)
    try:
        sock.connect(sockaddr)
        return "reachable"
    except Exception as e:
        return f"{type(e).__name__}: {e}"
    finally:
        sock.close()


# Each egress check opens up to six sockets with 20 s timeouts; keep the
# public endpoint from becoming a cheap way to tie up workers.
EGRESS_CHECKS_PER_MINUTE = 6


@router.get("/health/egress")
def egress_check(request: Request):
    """Which outbound destinations this host can actually open a socket to.

    "Network is unreachable" has two causes needing opposite fixes: the
    host resolved an IPv6 address it has no route to (fixable in code by
    forcing IPv4), or the platform firewalls outbound SMTP entirely
    (only fixable by sending mail over HTTPS instead). Probing each
    address family separately tells them apart; guessing does not.
    """
    ratelimit.enforce(
        f"health-egress:{ratelimit.client_ip(request)}", EGRESS_CHECKS_PER_MINUTE, 60,
        "Too many egress checks. Try again in a minute.",
    )
    results = []
    for host, port, purpose in _EGRESS_TARGETS:
        entry = {"target": f"{host}:{port}", "purpose": purpose}
        try:
            infos = socket.getaddrinfo(host, port, proto=socket.IPPROTO_TCP)
            by_family = {}
            for family, name in ((socket.AF_INET, "ipv4"), (socket.AF_INET6, "ipv6")):
                match = next((i for i in infos if i[0] == family), None)
                by_family[name] = (
                    _probe(family, match[4]) if match else "no address returned by DNS"
                )
            entry["result"] = by_family
        except Exception as e:
            entry["result"] = {"dns": f"{type(e).__name__}: {e}"}
        results.append(entry)
    return {"targets": results}


# ── live integration checks ───────────────────────────────────────

CHECK_TIMEOUT = 5.0


class NotConfigured(Exception):
    pass


def _need(*values: str) -> None:
    if not all((v or "").strip() for v in values):
        raise NotConfigured


def _check_supabase():
    _need(settings.supabase_url, settings.supabase_service_role_key)
    get_supabase().table("events").select("id").limit(1).execute()


def _check_redis():
    _need(settings.upstash_redis_rest_url, settings.upstash_redis_rest_token)
    if not redis_client.ping():
        raise RuntimeError("no PONG")


def _check_storage():
    _need(settings.supabase_url, settings.supabase_service_role_key)
    from app.routers.media import BUCKET

    get_supabase().storage.get_bucket(BUCKET)


def _check_razorpay():
    _need(settings.razorpay_key_id, settings.razorpay_key_secret)
    # An authenticated read of at most one record: proves the key pair
    # without creating anything.
    r = httpx.get(
        "https://api.razorpay.com/v1/payments",
        params={"count": 1},
        auth=(settings.razorpay_key_id, settings.razorpay_key_secret),
        timeout=CHECK_TIMEOUT,
    )
    r.raise_for_status()


def _check_email():
    results = email_client.check_reachability(timeout=CHECK_TIMEOUT)
    configured = [v for v in results.values() if v.get("configured")]
    if not configured:
        raise NotConfigured
    if not any(v.get("reachable") for v in configured):
        raise RuntimeError("no transport reachable")


def _check_fcm():
    _need(settings.firebase_service_account_path)
    from google.oauth2 import service_account

    # Loads and parses the key; no network call, no message sent.
    service_account.Credentials.from_service_account_file(settings.firebase_service_account_path)


INTEGRATION_CHECKS = {
    "supabase": _check_supabase,
    "redis": _check_redis,
    "storage": _check_storage,
    "razorpay": _check_razorpay,
    "email": _check_email,
    "fcm": _check_fcm,
}


def _timed(name: str, check) -> dict:
    started = time.perf_counter()
    try:
        check()
        status = "ok"
    except NotConfigured:
        return {"status": "not_configured", "latency_ms": None}
    except Exception as e:
        # Why goes to the server log, never into the response.
        logger.warning("integration check %s failed: %s", name, type(e).__name__)
        status = "fail"
    return {"status": status, "latency_ms": round((time.perf_counter() - started) * 1000)}


@router.get("/health/integrations")
def integrations(_: dict = Depends(super_admin)):
    """Live, lightweight check of each external service: status and
    latency only. Reads one row, PINGs, looks up the bucket, makes one
    authenticated read, opens a connection to the mail endpoints and
    loads the FCM key -- nothing is written or sent. Super admin only."""
    with ThreadPoolExecutor(max_workers=len(INTEGRATION_CHECKS)) as pool:
        futures = {name: pool.submit(_timed, name, fn) for name, fn in INTEGRATION_CHECKS.items()}
        checks = {name: f.result() for name, f in futures.items()}
    overall = "ok" if all(c["status"] != "fail" for c in checks.values()) else "degraded"
    return {"status": overall, "checks": checks}
