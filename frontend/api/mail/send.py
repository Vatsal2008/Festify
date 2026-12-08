"""Mail relay for the backend, as a Vercel serverless function.

Render's free tier blocks outbound SMTP, so the backend's "local relay"
transport posts each email over HTTPS to LOCAL_MAIL_URL + "/send". Set
Render's LOCAL_MAIL_URL to https://<this Vercel domain>/api/mail and this
function sends it through Gmail SMTP.

  POST /api/mail/send   header X-API-Key: <LOCAL_API_KEY>
                        body   {"to": "...", "subject": "...", "message": "..."}

Vercel environment (Production): SMTP_MAIL, SMTP_PASSWORD (a Gmail App
Password), LOCAL_API_KEY (same value as on Render). Optional: SMTP_HOST,
SMTP_PORT, EMAIL_FROM_NAME.

Standard library only, so the function needs no requirements.txt. Never
logs the key, the password, the recipient or the message body.
"""
import hmac
import json
import os
import re
import smtplib
from email.mime.text import MIMEText
from email.utils import formataddr
from http.server import BaseHTTPRequestHandler

MAX_BODY_BYTES = 32_000
EMAIL_RE = re.compile(r"^[^@\s,;<>]+@[^@\s,;<>]+\.[^@\s,;<>]+$")


def _env(name, default=""):
    return (os.environ.get(name) or default).strip()


def send_mail(to, subject, message):
    """Send one plain-text email; raises smtplib/OSError on failure."""
    user = _env("SMTP_MAIL")
    msg = MIMEText(message)
    msg["Subject"] = subject
    msg["From"] = formataddr((_env("EMAIL_FROM_NAME", "Festify"), user))
    msg["To"] = to
    with smtplib.SMTP(_env("SMTP_HOST", "smtp.gmail.com"), int(_env("SMTP_PORT", "587")), timeout=20) as server:
        server.starttls()
        server.login(user, _env("SMTP_PASSWORD"))
        server.sendmail(user, [to], msg.as_string())


def validate(payload):
    """Return (to, subject, message) or raise ValueError with a short reason."""
    if not isinstance(payload, dict):
        raise ValueError("body must be a JSON object")
    to, subject, message = payload.get("to"), payload.get("subject"), payload.get("message")
    if not all(isinstance(v, str) for v in (to, subject, message)):
        raise ValueError("to, subject and message are required strings")
    to, subject = to.strip(), subject.strip()
    # Header injection: no line breaks may reach To or Subject.
    if any(c in to + subject for c in "\r\n"):
        raise ValueError("line breaks are not allowed in to or subject")
    if len(to) > 254 or not EMAIL_RE.match(to):
        raise ValueError("to is not a single email address")
    if not subject or len(subject) > 300:
        raise ValueError("subject must be 1-300 characters")
    if len(message) > 20_000:
        raise ValueError("message is too long")
    return to, subject, message


class handler(BaseHTTPRequestHandler):
    def _reply(self, status, body):
        data = json.dumps(body).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):
        # Lets an operator check the function is deployed and configured
        # without sending anything. Booleans only.
        self._reply(200, {
            "ok": True,
            "configured": bool(_env("SMTP_MAIL") and _env("SMTP_PASSWORD") and _env("LOCAL_API_KEY")),
        })

    def do_POST(self):
        expected = _env("LOCAL_API_KEY")
        given = self.headers.get("X-API-Key", "")
        if not expected or not hmac.compare_digest(given.encode(), expected.encode()):
            return self._reply(401, {"detail": "bad key"})

        try:
            length = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            length = -1
        if length <= 0 or length > MAX_BODY_BYTES:
            return self._reply(413 if length > MAX_BODY_BYTES else 400, {"detail": "bad body size"})
        try:
            to, subject, message = validate(json.loads(self.rfile.read(length)))
        except (ValueError, UnicodeDecodeError) as e:
            return self._reply(422, {"detail": str(e)})

        if not (_env("SMTP_MAIL") and _env("SMTP_PASSWORD")):
            return self._reply(503, {"detail": "SMTP_MAIL / SMTP_PASSWORD not set"})
        try:
            send_mail(to, subject, message)
        except smtplib.SMTPAuthenticationError as e:
            print(f"mail relay: smtp auth rejected ({e.smtp_code})")
            return self._reply(502, {"detail": f"smtp auth rejected ({e.smtp_code})"})
        except (OSError, smtplib.SMTPException) as e:
            print(f"mail relay: smtp failed ({type(e).__name__})")
            return self._reply(502, {"detail": f"smtp failed ({type(e).__name__})"})
        print("mail relay: sent")
        return self._reply(200, {"sent": True})
