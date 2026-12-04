"""send_email tries each configured transport in order."""
import pytest

from app.core import email_client
from app.core.email_client import EmailError, _TransportFailed


@pytest.fixture
def transports(monkeypatch):
    """Configure all four transports and replace their senders."""
    from app.core.config import settings

    for attr, value in {
        "local_api_key": "k", "local_mail_url": "https://relay.test/mail",
        "resend_api_key": "r", "brevo_api_key": "b",
        "smtp_mail": "m@test.dev", "smtp_password": "p", "email_from": "from@test.dev",
    }.items():
        monkeypatch.setattr(settings, attr, value)

    calls = []
    behaviour = {}

    def make(name):
        def send(to, subject, body):
            calls.append(name)
            outcome = behaviour.get(name, "ok")
            if outcome == "ok":
                return None
            if outcome == "crash":
                raise ValueError("boom with secret sk_live_123")
            raise _TransportFailed(outcome)
        return send

    for name in ("local", "resend", "brevo", "smtp"):
        monkeypatch.setattr(email_client, f"_send_via_{'local_api' if name == 'local' else name}", make(name))
    return calls, behaviour


def test_first_transport_success_stops_there(transports):
    calls, _ = transports
    assert email_client.send_email("a@b.c", "s", "b") == "local"
    assert calls == ["local"]


def test_first_fails_second_succeeds(transports):
    calls, behaviour = transports
    behaviour["local"] = "relay unreachable (ConnectError)"
    assert email_client.send_email("a@b.c", "s", "b") == "resend"
    assert calls == ["local", "resend"]


def test_unexpected_exception_also_fails_over(transports):
    calls, behaviour = transports
    behaviour["local"] = "crash"
    assert email_client.send_email("a@b.c", "s", "b") == "resend"


def test_all_fail_raises_one_clean_error(transports):
    calls, behaviour = transports
    behaviour.update({
        "local": "relay unreachable (ConnectTimeout)",
        "resend": "rejected (HTTP 403)",
        "brevo": "rejected (HTTP 401)",
        "crash_smtp": None,
        "smtp": "crash",
    })
    with pytest.raises(EmailError) as exc:
        email_client.send_email("a@b.c", "s", "b")
    assert calls == ["local", "resend", "brevo", "smtp"]
    assert exc.value.reasons == [
        "local: relay unreachable (ConnectTimeout)",
        "resend: rejected (HTTP 403)",
        "brevo: rejected (HTTP 401)",
        "smtp: ValueError",
    ]
    # An exception message that happened to carry a secret is not repeated.
    assert "sk_live" not in str(exc.value)


def test_skips_unconfigured(monkeypatch, transports):
    from app.core.config import settings

    calls, behaviour = transports
    monkeypatch.setattr(settings, "local_mail_url", "")
    monkeypatch.setattr(settings, "resend_api_key", "")
    assert email_client.configured_transports() == ["brevo", "smtp"]
    assert email_client.send_email("a@b.c", "s", "b") == "brevo"
    assert calls == ["brevo"]


def test_none_configured(monkeypatch):
    from app.core.config import settings

    for attr in ("local_api_key", "local_mail_url", "resend_api_key", "brevo_api_key", "smtp_mail", "smtp_password"):
        monkeypatch.setattr(settings, attr, "")
    with pytest.raises(EmailError) as exc:
        email_client.send_email("a@b.c", "s", "b")
    assert exc.value.reasons


def test_http_provider_error_never_includes_body(monkeypatch):
    """A provider's response body can echo addresses; only the status survives."""
    import httpx
    from app.core.config import settings

    monkeypatch.setattr(settings, "resend_api_key", "r")
    monkeypatch.setattr(settings, "email_from", "from@test.dev")

    def fake_post(*a, **k):
        return httpx.Response(403, text='{"message":"You can only send to owner@private.dev"}')

    monkeypatch.setattr(email_client.httpx, "post", fake_post)
    with pytest.raises(_TransportFailed) as exc:
        email_client._send_via_resend("x@y.z", "s", "b")
    assert str(exc.value) == "rejected (HTTP 403)"
    assert "private.dev" not in str(exc.value)


def test_health_config_never_returns_relay_url(app_client, monkeypatch):
    from app.core.config import settings

    monkeypatch.setattr(settings, "local_mail_url", "https://someone.ngrok-free.dev/mail")
    monkeypatch.setattr(settings, "local_api_key", "k")
    body = app_client.get("/health/config").json()
    assert "ngrok" not in str(body)
    assert body["email"]["relay"] == "configured"


def test_default_relay_url_is_empty():
    from app.core.config import Settings

    assert Settings.model_fields["local_mail_url"].default == ""
