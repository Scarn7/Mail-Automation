import base64
import logging
import smtplib

import pytest
from fastapi.testclient import TestClient

from app.main import app
from app.routers import email as email_router
from app.services import email_sender

client = TestClient(app)


@pytest.fixture(autouse=True)
def reset_sender_state():
    with email_router._state_lock:
        email_router._draft_states.clear()
    email_sender.close_smtp_connection()
    with email_sender._pacing_lock:
        email_sender._last_send_started = None
    with email_sender._msal_lock:
        email_sender._msal_app = None
        email_sender._msal_app_key = None
    yield
    with email_router._state_lock:
        email_router._draft_states.clear()
    email_sender.close_smtp_connection()
    with email_sender._pacing_lock:
        email_sender._last_send_started = None
    with email_sender._msal_lock:
        email_sender._msal_app = None
        email_sender._msal_app_key = None


def _set_env(monkeypatch, **overrides: str) -> None:
    defaults = {
        "SMTP_HOST": "smtp.example.edu",
        "SMTP_PORT": "587",
        "SMTP_SECURITY": "starttls",
        "SMTP_AUTH_METHOD": "none",
        "SENDER_EMAIL": "coe@vardhaman.org",
        "SENDER_NAME": "Controller of Examinations",
        "SMTP_USERNAME": "",
        "SMTP_PASSWORD": "",
        "AZURE_TENANT_ID": "",
        "AZURE_CLIENT_ID": "",
        "AZURE_CLIENT_SECRET": "",
        "SMTP_MIN_SEND_INTERVAL_SECONDS": "0",
        "SMTP_IDLE_RECONNECT_SECONDS": "60",
        "SMTP_TIMEOUT_SECONDS": "15",
    }
    defaults.update(overrides)
    for key, value in defaults.items():
        monkeypatch.setenv(key, value)


class FakeSMTP:
    def __init__(self, host, port, local_hostname=None, timeout=None, context=None):
        self.host = host
        self.port = port
        self.local_hostname = local_hostname
        self.timeout = timeout
        self.context = context
        self.calls: list[tuple] = []
        self.sent_messages = []

    def ehlo(self):
        self.calls.append(("ehlo",))

    def starttls(self, context=None):
        self.calls.append(("starttls", context is not None))

    def login(self, user, password):
        self.calls.append(("login", user, password))

    def docmd(self, cmd, args=""):
        self.calls.append(("docmd", cmd, args))
        return 235, b"Authentication successful"

    def noop(self):
        self.calls.append(("noop",))
        return 250, b"OK"

    def send_message(self, msg):
        self.sent_messages.append(msg)
        self.calls.append(("send_message", msg["To"], msg["Subject"]))

    def quit(self):
        self.calls.append(("quit",))

    def close(self):
        self.calls.append(("close",))


def test_email_status_never_leaks_secrets(monkeypatch) -> None:
    _set_env(
        monkeypatch,
        SMTP_AUTH_METHOD="password",
        SMTP_USERNAME="secret-user",
        SMTP_PASSWORD="super-secret-password",
    )
    resp = client.get("/api/email/status")
    assert resp.status_code == 200
    assert resp.json() == {
        "configured": True,
        "sender_email": "coe@vardhaman.org",
        "auth_method": "password",
    }
    assert "super-secret-password" not in resp.text
    assert "secret-user" not in resp.text
    assert "smtp.example.edu" not in resp.text


def test_connection_opened_and_authenticated_once_for_multiple_sends(monkeypatch, caplog) -> None:
    _set_env(
        monkeypatch,
        SMTP_AUTH_METHOD="password",
        SMTP_USERNAME="coe-user",
        SMTP_PASSWORD="super-secret-password",
    )
    instances: list[FakeSMTP] = []

    def factory(*args, **kwargs):
        inst = FakeSMTP(*args, **kwargs)
        instances.append(inst)
        return inst

    monkeypatch.setattr(email_sender.smtplib, "SMTP", factory)
    caplog.set_level(logging.INFO)

    for i in range(1, 4):
        resp = client.post(
            "/api/email/send",
            json={
                "draft_id": f"reuse-{i}",
                "to": f"faculty{i}@vardhaman.org",
                "subject": f"Edited Subject {i}",
                "body": f"Secret Body Content {i}",
            },
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "sent"
        assert "super-secret-password" not in resp.text

    assert len(instances) == 1
    inst = instances[0]
    assert inst.local_hostname == "localhost"
    assert ("starttls", True) in inst.calls
    assert inst.calls.count(("login", "coe-user", "super-secret-password")) == 1
    assert len(inst.sent_messages) == 3
    assert inst.calls.count(("noop",)) == 2
    assert "super-secret-password" not in caplog.text
    assert "Secret Body Content" not in caplog.text
    assert "faculty1@vardhaman.org" not in caplog.text

    email_sender.close_smtp_connection()
    assert ("quit",) in inst.calls


def test_idle_or_dead_connection_is_replaced_before_next_send(monkeypatch) -> None:
    _set_env(monkeypatch, SMTP_IDLE_RECONNECT_SECONDS="60")
    instances: list[FakeSMTP] = []
    now = {"t": 100.0}

    def factory(*args, **kwargs):
        inst = FakeSMTP(*args, **kwargs)
        instances.append(inst)
        return inst

    monkeypatch.setattr(email_sender.time, "monotonic", lambda: now["t"])
    monkeypatch.setattr(email_sender.smtplib, "SMTP", factory)

    # Send 1 opens connection #1
    r1 = client.post(
        "/api/email/send",
        json={"draft_id": "conn-1", "to": "a@vardhaman.org", "subject": "S1", "body": "B1"},
    )
    assert r1.json()["status"] == "sent"
    assert len(instances) == 1

    # Idle past 60s -> replaced BEFORE send 2
    now["t"] = 200.0
    r2 = client.post(
        "/api/email/send",
        json={"draft_id": "conn-2", "to": "b@vardhaman.org", "subject": "S2", "body": "B2"},
    )
    assert r2.json()["status"] == "sent"
    assert len(instances) == 2
    assert ("quit",) in instances[0].calls

    # Dead connection (noop raises) -> replaced BEFORE send 3
    def broken_noop():
        raise smtplib.SMTPServerDisconnected("idle timeout")

    instances[1].noop = broken_noop
    now["t"] = 205.0
    r3 = client.post(
        "/api/email/send",
        json={"draft_id": "conn-3", "to": "c@vardhaman.org", "subject": "S3", "body": "B3"},
    )
    assert r3.json()["status"] == "sent"
    assert len(instances) == 3
    assert len(instances[2].sent_messages) == 1


def test_failed_send_not_retried_and_next_email_opens_fresh_conn(monkeypatch) -> None:
    _set_env(monkeypatch)
    instances: list[FakeSMTP] = []
    send_attempts = 0

    def factory(*args, **kwargs):
        inst = FakeSMTP(*args, **kwargs)
        if len(instances) == 0:
            def fail_once(msg):
                nonlocal send_attempts
                send_attempts += 1
                raise smtplib.SMTPServerDisconnected("dropped mid-send")
            inst.send_message = fail_once
        else:
            orig_send = inst.send_message
            def count_send(msg):
                nonlocal send_attempts
                send_attempts += 1
                return orig_send(msg)
            inst.send_message = count_send
        instances.append(inst)
        return inst

    monkeypatch.setattr(email_sender.smtplib, "SMTP", factory)

    r1 = client.post(
        "/api/email/send",
        json={"draft_id": "fail-1", "to": "a@vardhaman.org", "subject": "S1", "body": "B1"},
    )
    assert r1.status_code == 200
    assert r1.json()["status"] == "failed"
    assert send_attempts == 1
    assert len(instances) == 1

    # Next email opens a fresh connection and succeeds
    r2 = client.post(
        "/api/email/send",
        json={"draft_id": "ok-2", "to": "b@vardhaman.org", "subject": "S2", "body": "B2"},
    )
    assert r2.status_code == 200
    assert r2.json()["status"] == "sent"
    assert send_attempts == 2
    assert len(instances) == 2

    # Failed draft can be re-sent manually on the healthy connection
    r1_retry = client.post(
        "/api/email/send",
        json={"draft_id": "fail-1", "to": "a@vardhaman.org", "subject": "S1", "body": "B1"},
    )
    assert r1_retry.status_code == 200
    assert r1_retry.json()["status"] == "sent"
    assert send_attempts == 3
    assert len(instances) == 2


def test_oauth2_app_and_token_cached_across_reconnects(monkeypatch, caplog) -> None:
    _set_env(
        monkeypatch,
        SMTP_HOST="smtp.office365.com",
        SMTP_AUTH_METHOD="oauth2",
        AZURE_TENANT_ID="tenant-123",
        AZURE_CLIENT_ID="client-123",
        AZURE_CLIENT_SECRET="super-secret-azure",
    )
    instances: list[FakeSMTP] = []
    msal_inits = 0
    token_fetches = 0
    silent_hits = 0

    class FakeMSAL:
        def __init__(self, client_id, client_credential, authority):
            nonlocal msal_inits
            msal_inits += 1
            self._cached = None
            assert client_id == "client-123"
            assert client_credential == "super-secret-azure"
            assert authority == "https://login.microsoftonline.com/tenant-123"

        def acquire_token_silent(self, scopes, account=None):
            nonlocal silent_hits
            assert scopes == ["https://outlook.office365.com/.default"]
            if self._cached:
                silent_hits += 1
                return {"access_token": self._cached}
            return None

        def acquire_token_for_client(self, scopes):
            nonlocal token_fetches
            token_fetches += 1
            assert scopes == ["https://outlook.office365.com/.default"]
            self._cached = "tok-never-leak"
            return {"access_token": self._cached}

    def factory(*args, **kwargs):
        inst = FakeSMTP(*args, **kwargs)
        instances.append(inst)
        return inst

    monkeypatch.setattr(email_sender.msal, "ConfidentialClientApplication", FakeMSAL)
    monkeypatch.setattr(email_sender.smtplib, "SMTP", factory)
    caplog.set_level(logging.INFO)

    r1 = client.post(
        "/api/email/send",
        json={"draft_id": "oa-1", "to": "a@vardhaman.org", "subject": "S1", "body": "B1"},
    )
    assert r1.json()["status"] == "sent"
    # Second send reuses persistent connection -> no re-auth
    r2 = client.post(
        "/api/email/send",
        json={"draft_id": "oa-2", "to": "b@vardhaman.org", "subject": "S2", "body": "B2"},
    )
    assert r2.json()["status"] == "sent"
    # Force reconnect -> MSAL silent cache hit, NOT a second token fetch
    email_sender.close_smtp_connection()
    r3 = client.post(
        "/api/email/send",
        json={"draft_id": "oa-3", "to": "c@vardhaman.org", "subject": "S3", "body": "B3"},
    )
    assert r3.json()["status"] == "sent"

    assert msal_inits == 1
    assert token_fetches == 1
    assert silent_hits == 1
    assert len(instances) == 2
    assert "tok-never-leak" not in caplog.text
    assert "super-secret-azure" not in caplog.text

    expected_raw = "user=coe@vardhaman.org\x01auth=Bearer tok-never-leak\x01\x01"
    expected_b64 = base64.b64encode(expected_raw.encode("utf-8")).decode("ascii")
    assert ("docmd", "AUTH", f"XOAUTH2 {expected_b64}") in instances[0].calls


def test_auth_failure_microsoft_basic_auth_message(monkeypatch) -> None:
    _set_env(
        monkeypatch,
        SMTP_AUTH_METHOD="password",
        SMTP_USERNAME="coe-user",
        SMTP_PASSWORD="super-secret-password",
    )

    class AuthFailSMTP(FakeSMTP):
        def login(self, user, password):
            raise smtplib.SMTPAuthenticationError(
                535, b"5.7.139 Authentication unsuccessful, basic authentication is not supported"
            )

    monkeypatch.setattr(email_sender.smtplib, "SMTP", AuthFailSMTP)

    resp = client.post(
        "/api/email/send",
        json={"draft_id": "d-auth", "to": "faculty@vardhaman.org", "subject": "Subj", "body": "Body"},
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["status"] == "failed"
    assert "535" in body["message"]
    assert "oauth2" in body["message"].lower()
    assert "super-secret-password" not in resp.text


def test_recipient_refused_and_timeout(monkeypatch) -> None:
    _set_env(monkeypatch)

    class RefusedSMTP(FakeSMTP):
        def send_message(self, msg):
            raise smtplib.SMTPRecipientsRefused({"bad@vardhaman.org": (550, b"User unknown")})

    monkeypatch.setattr(email_sender.smtplib, "SMTP", RefusedSMTP)
    r_ref = client.post(
        "/api/email/send",
        json={"draft_id": "d-rcpt", "to": "bad@vardhaman.org", "subject": "Subj", "body": "Body"},
    )
    assert r_ref.json()["status"] == "failed"
    assert "550" in r_ref.json()["message"]

    def raise_timeout(*args, **kwargs):
        raise TimeoutError("timed out")

    monkeypatch.setattr(email_sender.smtplib, "SMTP", raise_timeout)
    r_to = client.post(
        "/api/email/send",
        json={"draft_id": "d-timeout", "to": "faculty@vardhaman.org", "subject": "Subj", "body": "Body"},
    )
    assert r_to.json()["status"] == "failed"
    assert "timed out" in r_to.json()["message"].lower()


def test_header_injection_rejected(monkeypatch) -> None:
    _set_env(monkeypatch)
    r1 = client.post(
        "/api/email/send",
        json={
            "draft_id": "d-inj-1",
            "to": "a@vardhaman.org\r\nBcc: evil@example.com",
            "subject": "Ok",
            "body": "Body",
        },
    )
    assert r1.status_code == 422

    r2 = client.post(
        "/api/email/send",
        json={
            "draft_id": "d-inj-2",
            "to": "a@vardhaman.org",
            "subject": "Hello\nBcc: evil@example.com",
            "body": "Body",
        },
    )
    assert r2.status_code == 422

    monkeypatch.setenv("SENDER_NAME", "Bad\r\nName")
    with pytest.raises(email_sender.EmailValidationError):
        email_sender.send_email("a@vardhaman.org", "Ok", "Body")


def test_duplicate_draft_id_returns_409(monkeypatch) -> None:
    _set_env(monkeypatch)
    monkeypatch.setattr(email_sender.smtplib, "SMTP", FakeSMTP)

    payload = {
        "draft_id": "d-dup",
        "to": "faculty@vardhaman.org",
        "subject": "Subj",
        "body": "Body",
    }
    assert client.post("/api/email/send", json=payload).json()["status"] == "sent"
    assert client.post("/api/email/send", json=payload).status_code == 409

    with email_router._state_lock:
        email_router._draft_states["d-inflight"] = "sending"
    assert client.post("/api/email/send", json={**payload, "draft_id": "d-inflight"}).status_code == 409


def test_password_over_unencrypted_connection_is_refused(monkeypatch) -> None:
    _set_env(
        monkeypatch,
        SMTP_SECURITY="none",
        SMTP_AUTH_METHOD="password",
        SMTP_USERNAME="coe-user",
        SMTP_PASSWORD="super-secret-password",
    )
    assert client.get("/api/email/status").json()["configured"] is False
    send_resp = client.post(
        "/api/email/send",
        json={"draft_id": "d-insecure", "to": "faculty@vardhaman.org", "subject": "Subj", "body": "Body"},
    )
    assert send_resp.json()["status"] == "failed"
    assert "unencrypted" in send_resp.json()["message"].lower()
    assert "super-secret-password" not in send_resp.text


def test_min_send_interval_pacing(monkeypatch) -> None:
    _set_env(monkeypatch, SMTP_MIN_SEND_INTERVAL_SECONDS="2")
    events: list[str] = []
    sleeps: list[float] = []
    now = {"t": 100.0}

    class EventSMTP(FakeSMTP):
        def send_message(self, msg):
            events.append(f"send:{msg['To']}")
            super().send_message(msg)

    def fake_sleep(seconds: float) -> None:
        events.append(f"sleep:{round(seconds, 2)}")
        sleeps.append(seconds)
        now["t"] += seconds

    monkeypatch.setattr(email_sender.time, "monotonic", lambda: now["t"])
    monkeypatch.setattr(email_sender.time, "sleep", fake_sleep)
    monkeypatch.setattr(email_sender.smtplib, "SMTP", EventSMTP)

    assert client.post(
        "/api/email/send",
        json={"draft_id": "i-1", "to": "a@vardhaman.org", "subject": "S1", "body": "B1"},
    ).json()["status"] == "sent"
    assert sleeps == []

    # Long ago (> 2s) -> no sleep
    now["t"] = 110.0
    assert client.post(
        "/api/email/send",
        json={"draft_id": "i-2", "to": "b@vardhaman.org", "subject": "S2", "body": "B2"},
    ).json()["status"] == "sent"
    assert sleeps == []

    # Close together (0.7s elapsed) -> sleeps only remaining 1.3s
    now["t"] = 110.7
    assert client.post(
        "/api/email/send",
        json={"draft_id": "i-3", "to": "c@vardhaman.org", "subject": "S3", "body": "B3"},
    ).json()["status"] == "sent"
    assert len(sleeps) == 1
    assert abs(sleeps[0] - 1.3) < 1e-9
    assert events[-2:] == ["sleep:1.3", "send:c@vardhaman.org"]


def test_save_smtp_config_endpoint_writes_env_and_never_returns_password(monkeypatch, tmp_path) -> None:
    env_file = tmp_path / ".env"
    env_file.write_text("FRONTEND_URL=http://localhost:5173\n", encoding="utf-8")
    monkeypatch.setattr(email_sender, "_ENV_FILE_PATH", env_file)
    monkeypatch.setenv("SMTP_HOST", "old.example.com")
    monkeypatch.setenv("SMTP_PASSWORD", "old-pass")

    resp = client.post(
        "/api/email/config",
        json={
            "sender_email": "test.sender@gmail.com",
            "password": "abcd efgh ijkl mnop",
            "sender_name": "Controller of Examinations",
            "host": "smtp.gmail.com",
            "port": 587,
            "security": "starttls",
        },
    )
    assert resp.status_code == 200
    assert resp.json() == {
        "configured": True,
        "sender_email": "test.sender@gmail.com",
        "auth_method": "password",
    }
    assert "abcd" not in resp.text
    assert "abcdefghijklmnop" not in resp.text

    written = env_file.read_text(encoding="utf-8")
    assert "FRONTEND_URL=http://localhost:5173" in written
    assert "SMTP_PASSWORD=abcdefghijklmnop" in written
    assert "SENDER_EMAIL=test.sender@gmail.com" in written

    bad_sec = client.post(
        "/api/email/config",
        json={
            "sender_email": "test.sender@gmail.com",
            "password": "pw",
            "host": "smtp.gmail.com",
            "port": 587,
            "security": "none",
        },
    )
    assert bad_sec.status_code == 400

    bad_nl = client.post(
        "/api/email/config",
        json={
            "sender_email": "test@gmail.com\r\nBcc:x@y.com",
            "password": "pw",
            "host": "smtp.gmail.com",
            "port": 587,
            "security": "starttls",
        },
    )
    assert bad_nl.status_code == 400
