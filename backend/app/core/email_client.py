"""Outbound email, with failover across every configured transport.

Four transports, tried in this order, skipping any without credentials:
the self-hosted relay, Resend, Brevo, then SMTP. The HTTP providers exist
because Render's free instances block outbound traffic to every SMTP
port (25, 465, 587) -- SMTP there fails with ENETUNREACH no matter how
correct the credentials are, while port 443 stays open.

This used to pick exactly one transport and stop. Production ran on the
relay, so whenever the machine behind the tunnel was asleep every admin
code failed with a 502 even though nothing else was wrong. Now a failed
transport hands over to the next one, and the send only fails when all
of them have.

Errors carry a short, fixed reason per transport -- a status code or an
exception type -- never a provider's response body, which can echo
addresses or account details back.
"""
import logging
import re
import smtplib
from email.mime.text import MIMEText

import httpx

from app.core.config import settings

logger = logging.getLogger(__name__)

TRANSPORT_ORDER = ("local", "resend", "brevo", "smtp")

_EMAIL_RE = re.compile(r"([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+)")


class EmailError(RuntimeError):
    """Every configured transport failed, or none is configured.

    `reasons` is one short line per transport tried, safe to log and to
    show an administrator. It never contains a credential, a URL or a
    provider response body.
    """

    def __init__(self, message: str, reasons: list[str] | None = None):
        super().__init__(message)
        self.reasons = reasons or []


class _TransportFailed(Exception):
    """One transport failed; the short reason is the message."""


def mask_email(address: str | None) -> str:
    """a***@example.com -- enough to tell two admins apart in a log."""
    if not address or "@" not in address:
        return "<none>"
    local, _, domain = address.partition("@")
    return f"{local[:1]}***@{domain}"


def _redact(text: str, limit: int = 160) -> str:
    return _EMAIL_RE.sub(r"\1***@\2", (text or "")[:limit])


def _clean(value: str) -> str:
    """Strip whitespace and surrounding quotes from a credential.

    A .env file treats quotes as delimiters, but pasting the same value
    into a hosting dashboard keeps them as literal characters -- so a
    password arrives as '"abcd efgh"' and authentication fails with a
    misleading "username and password not accepted".
    """
    return (value or "").strip().strip('"').strip("'").strip()


def _sender() -> str:
    return _clean(settings.email_from) or _clean(settings.smtp_mail)


def transport_configured(name: str) -> bool:
    if name == "local":
        return bool(_clean(settings.local_api_key) and _clean(settings.local_mail_url))
    if name == "resend":
        return bool(_clean(settings.resend_api_key))
    if name == "brevo":
        return bool(_clean(settings.brevo_api_key))
    if name == "smtp":
        return bool(_clean(settings.smtp_mail) and _clean(settings.smtp_password))
    return False


def configured_transports() -> list[str]:
    return [t for t in TRANSPORT_ORDER if transport_configured(t)]


def active_transport() -> str:
    """The transport a send tries first; "none" if nothing is configured."""
    configured = configured_transports()
    return configured[0] if configured else "none"


def send_email(to: str, subject: str, body: str) -> str:
    """Send through the first transport that works. Returns its name.

    Raises EmailError only when every configured transport has failed,
    or when none is configured at all.
    """
    transports = configured_transports()
    if not transports:
        raise EmailError(
            "Email is not configured on the server.",
            ["no transport configured: set RESEND_API_KEY and EMAIL_FROM"],
        )

    senders = {
        "local": _send_via_local_api,
        "resend": _send_via_resend,
        "brevo": _send_via_brevo,
        "smtp": _send_via_smtp,
    }
    reasons = []
    for name in transports:
        try:
            senders[name](to, subject, body)
        except _TransportFailed as e:
            reasons.append(f"{name}: {e}")
            logger.warning("Email via %s failed for %s: %s", name, mask_email(to), e)
            continue
        except Exception as e:  # a bug in one transport must not stop the next
            reasons.append(f"{name}: {type(e).__name__}")
            logger.exception("Email via %s raised unexpectedly for %s", name, mask_email(to))
            continue
        if reasons:
            logger.info("Email sent via %s to %s after failover (%s)", name, mask_email(to), "; ".join(reasons))
        else:
            logger.info("Email sent via %s to %s", name, mask_email(to))
        return name

    logger.error("All email transports failed for %s: %s", mask_email(to), "; ".join(reasons))
    raise EmailError("All email transports failed: " + "; ".join(reasons), reasons)


def http_error(e: "EmailError", include_reasons: bool = False):
    """The HTTPException a route raises when a send fails.

    503 rather than 502: the request was fine, a dependency is down, and
    retrying later is the right move. `include_reasons` is for screens
    only super admins see, where "relay: unreachable; resend: rejected
    (HTTP 403)" is exactly what they need to fix it.
    """
    from fastapi import HTTPException

    detail = {
        "code": "email_unavailable",
        "message": "We couldn't send the email right now. Please try again in a few minutes.",
    }
    if include_reasons:
        detail["reasons"] = e.reasons
    return HTTPException(status_code=503, detail=detail, headers={"Retry-After": "60"})


def _http_reason(provider: str, response: httpx.Response) -> str:
    logger.error(
        "%s rejected a send: HTTP %s %s", provider, response.status_code, _redact(response.text)
    )
    return f"rejected (HTTP {response.status_code})"


def _send_via_local_api(to: str, subject: str, body: str) -> None:
    """Relay through the mail API running on the developer machine.

    Shorter timeout than it used to have (40 s): with failover behind it,
    waiting most of a minute on a sleeping tunnel only delays the
    transport that would have worked.
    """
    url = _clean(settings.local_mail_url).rstrip("/") + "/send"
    try:
        response = httpx.post(
            url,
            headers={
                "X-API-Key": _clean(settings.local_api_key),
                # ngrok serves a browser interstitial to requests that
                # look like navigation; this opts out of it.
                "ngrok-skip-browser-warning": "1",
            },
            json={"to": to, "subject": subject, "message": body},
            timeout=15,
        )
    except httpx.HTTPError as e:
        raise _TransportFailed(f"relay unreachable ({type(e).__name__})") from e

    if response.status_code >= 400:
        raise _TransportFailed(_http_reason("Mail relay", response))


def _send_via_resend(to: str, subject: str, body: str) -> None:
    sender = _sender()
    if not sender:
        raise _TransportFailed("EMAIL_FROM is not set")
    try:
        response = httpx.post(
            "https://api.resend.com/emails",
            headers={"Authorization": f"Bearer {_clean(settings.resend_api_key)}"},
            json={
                "from": f"{settings.email_from_name} <{sender}>",
                "to": [to],
                "subject": subject,
                "text": body,
            },
            timeout=20,
        )
    except httpx.HTTPError as e:
        raise _TransportFailed(f"unreachable ({type(e).__name__})") from e

    if response.status_code >= 400:
        raise _TransportFailed(_http_reason("Resend", response))


def _send_via_brevo(to: str, subject: str, body: str) -> None:
    sender = _sender()
    if not sender:
        raise _TransportFailed("EMAIL_FROM is not set")
    try:
        response = httpx.post(
            "https://api.brevo.com/v3/smtp/email",
            headers={"api-key": _clean(settings.brevo_api_key), "accept": "application/json"},
            json={
                "sender": {"email": sender, "name": settings.email_from_name},
                "to": [{"email": to}],
                "subject": subject,
                "textContent": body,
            },
            timeout=20,
        )
    except httpx.HTTPError as e:
        raise _TransportFailed(f"unreachable ({type(e).__name__})") from e

    if response.status_code >= 400:
        raise _TransportFailed(_http_reason("Brevo", response))


def _send_via_smtp(to: str, subject: str, body: str) -> None:
    user = _clean(settings.smtp_mail)
    password = _clean(settings.smtp_password)

    message = MIMEText(body)
    message["Subject"] = subject
    message["From"] = user
    message["To"] = to

    try:
        # Explicit timeout: without one, a host that silently drops
        # outbound SMTP leaves the request hanging until the proxy kills
        # it, which reads as "nothing happened" rather than a failure.
        with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=20) as server:
            server.starttls()
            server.login(user, password)
            server.sendmail(user, [to], message.as_string())
    except smtplib.SMTPAuthenticationError as e:
        # For Gmail this must be a 16-character App Password.
        raise _TransportFailed(f"authentication rejected ({e.smtp_code})") from e
    except OSError as e:
        # ENETUNREACH here is almost always the host firewalling SMTP
        # (Render free instances), not the configuration.
        raise _TransportFailed(f"unreachable ({type(e).__name__})") from e
    except smtplib.SMTPException as e:
        raise _TransportFailed(type(e).__name__) from e


def check_reachability(timeout: float = 5.0) -> dict:
    """Whether each configured transport's endpoint answers -- no send.

    Used by the integrations health check. A TCP/TLS handshake or an
    unauthenticated HEAD is as far as it goes; nothing is delivered.
    """
    results = {}
    for name in TRANSPORT_ORDER:
        if not transport_configured(name):
            results[name] = {"configured": False}
            continue
        try:
            if name == "smtp":
                with smtplib.SMTP(settings.smtp_host, settings.smtp_port, timeout=timeout) as s:
                    s.noop()
            else:
                url = {
                    "local": _clean(settings.local_mail_url),
                    "resend": "https://api.resend.com",
                    "brevo": "https://api.brevo.com",
                }[name]
                httpx.head(url, timeout=timeout, headers={"ngrok-skip-browser-warning": "1"})
            results[name] = {"configured": True, "reachable": True}
        except Exception as e:
            results[name] = {"configured": True, "reachable": False, "error": type(e).__name__}
    return results
