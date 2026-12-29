from __future__ import annotations

import base64
import logging
import os
import re
import smtplib
import ssl
import threading
import time
from dataclasses import dataclass
from email.message import EmailMessage
from pathlib import Path

import msal

logger = logging.getLogger(__name__)

_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")
_VALID_SECURITIES = {"starttls", "ssl", "none"}
_VALID_AUTH_METHODS = {"none", "password", "oauth2"}
_M365_SMTP_SCOPE = ["https://outlook.office365.com/.default"]
_ENV_FILE_PATH = Path(__file__).resolve().parent.parent.parent / ".env"

# Pacing state (dedicated lock so duplicate checks are never blocked while sleeping).
_pacing_lock = threading.Lock()
_last_send_started: float | None = None

# Persistent SMTP connection (reused lazily across sends; single-process).
_conn_lock = threading.Lock()
_smtp_conn: smtplib.SMTP | None = None
_smtp_conn_last_used: float = 0.0
_smtp_conn_key: tuple[object, ...] | None = None

# Cached MSAL app object (created once so MSAL reuses cached OAuth2 tokens).
_msal_lock = threading.Lock()
_msal_app: msal.ConfidentialClientApplication | None = None
_msal_app_key: tuple[str, str, str] | None = None


class EmailConfigError(Exception):
    """Raised when SMTP environment configuration is missing or unsafe."""


class EmailValidationError(Exception):
    """Raised when sender, recipient, subject, or body fails validation."""


class EmailSendError(Exception):
    """Raised with a safe, user-friendly message when SMTP sending fails."""


@dataclass(frozen=True)
class SmtpConfig:
    host: str
    port: int
    security: str
    auth_method: str
    sender_email: str
    sender_name: str
    username: str
    password: str
    tenant_id: str
    client_id: str
    client_secret: str
    min_send_interval_seconds: float
    idle_reconnect_seconds: float
    timeout_seconds: float


def _has_newline(value: str) -> bool:
    return "\r" in value or "\n" in value


def is_valid_email(value: str) -> bool:
    return bool(value and not _has_newline(value) and _EMAIL_RE.match(value.strip()))


def _parse_float_env(name: str, default: float) -> float:
    raw = os.getenv(name, "").strip()
    if not raw:
        return default
    try:
        parsed = float(raw)
    except ValueError as exc:
        raise EmailConfigError(f"{name} must be a valid number.") from exc
    if parsed < 0:
        raise EmailConfigError(f"{name} cannot be negative.")
    return parsed


def load_smtp_config() -> SmtpConfig:
    host = os.getenv("SMTP_HOST", "").strip()
    raw_port = os.getenv("SMTP_PORT", "").strip()
    security = (os.getenv("SMTP_SECURITY", "starttls").strip() or "starttls").lower()
    auth_method = (os.getenv("SMTP_AUTH_METHOD", "none").strip() or "none").lower()
    sender_email = os.getenv("SENDER_EMAIL", "").strip()
    sender_name = os.getenv("SENDER_NAME", "").strip()
    username = os.getenv("SMTP_USERNAME", "").strip()
    password = os.getenv("SMTP_PASSWORD", "")
    tenant_id = os.getenv("AZURE_TENANT_ID", "").strip()
    client_id = os.getenv("AZURE_CLIENT_ID", "").strip()
    client_secret = os.getenv("AZURE_CLIENT_SECRET", "").strip()
    min_send_interval_seconds = _parse_float_env("SMTP_MIN_SEND_INTERVAL_SECONDS", 0.0)
    idle_reconnect_seconds = _parse_float_env("SMTP_IDLE_RECONNECT_SECONDS", 60.0)
    timeout_seconds = _parse_float_env("SMTP_TIMEOUT_SECONDS", 30.0)

    if not host:
        raise EmailConfigError("SMTP_HOST is not configured.")
    if not raw_port:
        raise EmailConfigError("SMTP_PORT is not configured.")
    try:
        port = int(raw_port)
    except ValueError as exc:
        raise EmailConfigError("SMTP_PORT must be a valid integer.") from exc
    if not (1 <= port <= 65535):
        raise EmailConfigError("SMTP_PORT must be between 1 and 65535.")

    if security not in _VALID_SECURITIES:
        raise EmailConfigError(
            "SMTP_SECURITY must be one of: starttls, ssl, none."
        )
    if auth_method not in _VALID_AUTH_METHODS:
        raise EmailConfigError(
            "SMTP_AUTH_METHOD must be one of: none, password, oauth2."
        )

    if not sender_email:
        raise EmailConfigError("SENDER_EMAIL is not configured.")
    if _has_newline(sender_email) or _has_newline(sender_name):
        raise EmailValidationError("Sender details must not contain newline characters.")
    if not is_valid_email(sender_email):
        raise EmailConfigError("SENDER_EMAIL is not a valid email address.")

    if auth_method == "password":
        # Microsoft 365 is retiring password-based SMTP AUTH.
        # Use this mode only with servers that still allow password login.
        if security == "none":
            raise EmailConfigError(
                "Refusing password authentication over an unencrypted connection. "
                "Set SMTP_SECURITY to starttls or ssl."
            )
        if not username or not password:
            raise EmailConfigError(
                "SMTP_USERNAME and SMTP_PASSWORD are required when SMTP_AUTH_METHOD=password."
            )

    if auth_method == "oauth2":
        if security == "none":
            raise EmailConfigError(
                "Refusing OAuth2 authentication over an unencrypted connection. "
                "Set SMTP_SECURITY to starttls or ssl."
            )
        missing = [
            name
            for name, val in (
                ("AZURE_TENANT_ID", tenant_id),
                ("AZURE_CLIENT_ID", client_id),
                ("AZURE_CLIENT_SECRET", client_secret),
            )
            if not val
        ]
        if missing:
            raise EmailConfigError(
                f"Missing required OAuth2 settings: {', '.join(missing)}."
            )

    return SmtpConfig(
        host=host,
        port=port,
        security=security,
        auth_method=auth_method,
        sender_email=sender_email,
        sender_name=sender_name,
        username=username,
        password=password,
        tenant_id=tenant_id,
        client_id=client_id,
        client_secret=client_secret,
        min_send_interval_seconds=min_send_interval_seconds,
        idle_reconnect_seconds=idle_reconnect_seconds,
        timeout_seconds=timeout_seconds if timeout_seconds > 0 else 30.0,
    )


def get_email_status() -> dict[str, object]:
    """Return safe configuration status without leaking secrets or host details."""
    sender_email = os.getenv("SENDER_EMAIL", "").strip()
    auth_method = (os.getenv("SMTP_AUTH_METHOD", "none").strip() or "none").lower()
    try:
        config = load_smtp_config()
    except (EmailConfigError, EmailValidationError):
        return {
            "configured": False,
            "sender_email": sender_email if not _has_newline(sender_email) else "",
            "auth_method": auth_method if auth_method in _VALID_AUTH_METHODS else "none",
        }
    return {
        "configured": True,
        "sender_email": config.sender_email,
        "auth_method": config.auth_method,
    }


def save_smtp_config(
    sender_email: str,
    password: str,
    sender_name: str = "",
    host: str = "smtp.gmail.com",
    port: int = 587,
    security: str = "starttls",
    username: str = "",
) -> dict[str, object]:
    """Validate and save password-based SMTP config to backend/.env and os.environ."""
    clean_host = host.strip()
    clean_security = security.strip().lower()
    clean_email = sender_email.strip()
    clean_name = sender_name.strip()
    clean_user = username.strip() or clean_email
    clean_password = (
        password.replace(" ", "")
        if clean_host.lower() == "smtp.gmail.com"
        else password
    )

    for field_name, val in (
        ("SMTP_HOST", clean_host),
        ("SENDER_EMAIL", clean_email),
        ("SENDER_NAME", clean_name),
        ("SMTP_USERNAME", clean_user),
        ("SMTP_PASSWORD", clean_password),
    ):
        if _has_newline(val):
            raise EmailValidationError(f"{field_name} must not contain newline characters.")

    if not clean_host:
        raise EmailValidationError("SMTP host is required.")
    if not (1 <= port <= 65535):
        raise EmailValidationError("SMTP port must be between 1 and 65535.")
    if clean_security not in ("starttls", "ssl"):
        raise EmailValidationError("Password SMTP requires starttls or ssl security.")
    if not is_valid_email(clean_email):
        raise EmailValidationError("Sender email address is invalid.")
    if not clean_password.strip():
        raise EmailValidationError("SMTP password / App Password is required.")

    updates = {
        "SMTP_HOST": clean_host,
        "SMTP_PORT": str(port),
        "SMTP_SECURITY": clean_security,
        "SMTP_AUTH_METHOD": "password",
        "SENDER_EMAIL": clean_email,
        "SENDER_NAME": clean_name,
        "SMTP_USERNAME": clean_user,
        "SMTP_PASSWORD": clean_password,
    }

    existing_lines: list[str] = []
    if _ENV_FILE_PATH.exists():
        existing_lines = _ENV_FILE_PATH.read_text(encoding="utf-8").splitlines()

    written_keys: set[str] = set()
    output_lines: list[str] = []
    for line in existing_lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in line:
            key = line.split("=", 1)[0].strip()
            if key in updates:
                output_lines.append(f"{key}={updates[key]}")
                written_keys.add(key)
                continue
        output_lines.append(line)

    for key, value in updates.items():
        if key not in written_keys:
            output_lines.append(f"{key}={value}")

    _ENV_FILE_PATH.write_text("\n".join(output_lines) + "\n", encoding="utf-8")

    for key, value in updates.items():
        os.environ[key] = value

    # Reset any open SMTP connection so the new sender is used immediately.
    close_smtp_connection()
    return get_email_status()


def _config_connection_key(config: SmtpConfig) -> tuple[object, ...]:
    return (
        config.host,
        config.port,
        config.security,
        config.auth_method,
        config.sender_email,
        config.username,
        config.tenant_id,
        config.client_id,
    )


def _build_message(
    config: SmtpConfig,
    to: str,
    subject: str,
    body: str,
    attachments: list[tuple[str, bytes]] | None = None,
) -> EmailMessage:
    if _has_newline(to) or not is_valid_email(to):
        raise EmailValidationError("Recipient email address is invalid.")
    if _has_newline(subject) or not subject.strip():
        raise EmailValidationError("Email subject is invalid or contains newlines.")
    if not body or not body.strip():
        raise EmailValidationError("Email body cannot be empty.")

    msg = EmailMessage()
    if config.sender_name:
        msg["From"] = f"{config.sender_name} <{config.sender_email}>"
    else:
        msg["From"] = config.sender_email
    msg["To"] = to.strip()
    msg["Subject"] = subject.strip()
    msg.set_content(body)

    if attachments:
        for filename, content in attachments:
            msg.add_attachment(
                content,
                maintype="application",
                subtype="vnd.openxmlformats-officedocument.wordprocessingml.document",
                filename=filename,
            )
    return msg


def _get_msal_app(config: SmtpConfig) -> msal.ConfidentialClientApplication:
    global _msal_app, _msal_app_key
    key = (config.tenant_id, config.client_id, config.client_secret)
    with _msal_lock:
        if _msal_app is None or _msal_app_key != key:
            authority = f"https://login.microsoftonline.com/{config.tenant_id}"
            _msal_app = msal.ConfidentialClientApplication(
                client_id=config.client_id,
                client_credential=config.client_secret,
                authority=authority,
            )
            _msal_app_key = key
        return _msal_app


def _acquire_oauth2_token(config: SmtpConfig) -> str:
    try:
        app = _get_msal_app(config)
        result = app.acquire_token_silent(scopes=_M365_SMTP_SCOPE, account=None)
        if not (isinstance(result, dict) and result.get("access_token")):
            result = app.acquire_token_for_client(scopes=_M365_SMTP_SCOPE)
    except Exception as exc:
        raise EmailSendError(
            "Failed to acquire an OAuth2 access token for SMTP."
        ) from exc

    token = result.get("access_token") if isinstance(result, dict) else None
    if not token:
        raise EmailSendError(
            "OAuth2 token request was rejected. Verify AZURE_TENANT_ID, "
            "AZURE_CLIENT_ID, AZURE_CLIENT_SECRET, and SMTP.SendAsApp consent."
        )
    return str(token)


def _build_xoauth2_string(sender_email: str, access_token: str) -> str:
    raw = f"user={sender_email}\x01auth=Bearer {access_token}\x01\x01"
    return base64.b64encode(raw.encode("utf-8")).decode("ascii")


def _friendly_auth_error(exc: smtplib.SMTPAuthenticationError) -> str:
    code = getattr(exc, "smtp_code", None)
    raw_err = getattr(exc, "smtp_error", b"")
    text = (
        raw_err.decode("utf-8", errors="ignore")
        if isinstance(raw_err, (bytes, bytearray))
        else str(raw_err)
    ).lower()
    code_label = f" (SMTP {code})" if code else ""
    if "basic authentication is not supported" in text or "basic auth" in text:
        return (
            f"Authentication failed{code_label}: basic authentication is disabled on "
            "this mail server. Password login is not permitted here; use OAuth2 or an "
            "authorized SMTP relay instead."
        )
    return f"SMTP authentication failed{code_label}. Verify your credentials or OAuth2 permissions."


def _map_smtp_error(exc: Exception) -> EmailSendError:
    if isinstance(exc, EmailSendError):
        return exc
    if isinstance(exc, smtplib.SMTPAuthenticationError):
        return EmailSendError(_friendly_auth_error(exc))
    if isinstance(exc, smtplib.SMTPRecipientsRefused):
        code = None
        if exc.recipients:
            first = next(iter(exc.recipients.values()), None)
            if isinstance(first, tuple) and first:
                code = first[0]
        code_label = f" (SMTP {code})" if code else ""
        return EmailSendError(
            f"Recipient address was refused by the mail server{code_label}."
        )
    if isinstance(exc, smtplib.SMTPSenderRefused):
        code_label = f" (SMTP {exc.smtp_code})" if exc.smtp_code else ""
        return EmailSendError(
            f"Sender address was refused by the mail server{code_label}."
        )
    if isinstance(exc, smtplib.SMTPServerDisconnected):
        return EmailSendError("The mail server closed the connection unexpectedly.")
    if isinstance(exc, TimeoutError):
        return EmailSendError("Timed out while communicating with the mail server.")
    if isinstance(exc, OSError):
        return EmailSendError(
            "Could not connect to the mail server. Check SMTP_HOST, SMTP_PORT, and network access."
        )
    if isinstance(exc, smtplib.SMTPException):
        code = getattr(exc, "smtp_code", None)
        code_label = f" (SMTP {code})" if code else ""
        return EmailSendError(f"Mail server rejected the message{code_label}.")
    return EmailSendError("Unexpected SMTP error while sending email.")


def _close_connection_locked() -> None:
    global _smtp_conn, _smtp_conn_last_used, _smtp_conn_key
    conn = _smtp_conn
    _smtp_conn = None
    _smtp_conn_last_used = 0.0
    _smtp_conn_key = None
    if conn is not None:
        try:
            conn.quit()
        except Exception:
            try:
                conn.close()
            except Exception:
                pass


def close_smtp_connection() -> None:
    """Close the persistent SMTP connection cleanly (e.g., on app shutdown)."""
    with _conn_lock:
        _close_connection_locked()


def _open_and_authenticate(config: SmtpConfig) -> smtplib.SMTP:
    tls_context = ssl.create_default_context()
    server: smtplib.SMTP | None = None

    try:
        # local_hostname="localhost" skips slow socket.getfqdn() lookups on Windows.
        if config.security == "ssl":
            t0 = time.perf_counter()
            server = smtplib.SMTP_SSL(
                config.host,
                config.port,
                local_hostname="localhost",
                timeout=config.timeout_seconds,
                context=tls_context,
            )
            server.ehlo()
            logger.info("timing stage=connect_ssl ms=%.2f", (time.perf_counter() - t0) * 1000)
        else:
            t0 = time.perf_counter()
            server = smtplib.SMTP(
                config.host,
                config.port,
                local_hostname="localhost",
                timeout=config.timeout_seconds,
            )
            server.ehlo()
            logger.info("timing stage=connect ms=%.2f", (time.perf_counter() - t0) * 1000)
            if config.security == "starttls":
                t0 = time.perf_counter()
                server.starttls(context=tls_context)
                server.ehlo()
                logger.info("timing stage=starttls ms=%.2f", (time.perf_counter() - t0) * 1000)

        if config.auth_method == "password":
            # Microsoft 365 is retiring password-based SMTP AUTH.
            t0 = time.perf_counter()
            server.login(config.username, config.password)
            logger.info("timing stage=auth ms=%.2f", (time.perf_counter() - t0) * 1000)
        elif config.auth_method == "oauth2":
            t0 = time.perf_counter()
            token = _acquire_oauth2_token(config)
            auth_payload = _build_xoauth2_string(config.sender_email, token)
            code, _ = server.docmd("AUTH", f"XOAUTH2 {auth_payload}")
            if code != 235:
                raise smtplib.SMTPAuthenticationError(code, b"XOAUTH2 rejected")
            logger.info("timing stage=auth ms=%.2f", (time.perf_counter() - t0) * 1000)

        return server
    except Exception as exc:
        if server is not None:
            try:
                server.close()
            except Exception:
                pass
        raise _map_smtp_error(exc) from exc


def _is_connection_usable_locked(config: SmtpConfig, key: tuple[object, ...]) -> bool:
    if _smtp_conn is None or _smtp_conn_key != key:
        return False
    idle_seconds = time.monotonic() - _smtp_conn_last_used
    if idle_seconds > config.idle_reconnect_seconds:
        return False
    t0 = time.perf_counter()
    try:
        code, _ = _smtp_conn.noop()
        logger.info("timing stage=noop ms=%.2f", (time.perf_counter() - t0) * 1000)
        return code == 250
    except Exception:
        logger.info("timing stage=noop_failed ms=%.2f", (time.perf_counter() - t0) * 1000)
        return False


def _wait_for_send_interval(min_interval_seconds: float) -> float:
    """Sleep only the remaining time since the previous send started."""
    global _last_send_started
    if min_interval_seconds <= 0:
        with _pacing_lock:
            _last_send_started = time.monotonic()
        return 0.0

    with _pacing_lock:
        now = time.monotonic()
        if _last_send_started is None:
            target = now
        else:
            target = max(now, _last_send_started + min_interval_seconds)
        wait_seconds = target - now
        _last_send_started = target

    if wait_seconds > 0:
        t0 = time.perf_counter()
        time.sleep(wait_seconds)
        logger.info("timing stage=interval_wait ms=%.2f", (time.perf_counter() - t0) * 1000)
    else:
        logger.info("timing stage=interval_wait ms=0.00")
    return wait_seconds


def send_email(
    to: str,
    subject: str,
    body: str,
    attachments: list[tuple[str, bytes]] | None = None,
) -> None:
    """Validate, pace, reuse persistent SMTP connection, and send one email."""
    global _smtp_conn, _smtp_conn_last_used, _smtp_conn_key

    config = load_smtp_config()
    message = _build_message(config, to, subject, body, attachments=attachments)
    key = _config_connection_key(config)

    # Wait outside both _state_lock and _conn_lock.
    _wait_for_send_interval(config.min_send_interval_seconds)

    with _conn_lock:
        if not _is_connection_usable_locked(config, key):
            _close_connection_locked()
            _smtp_conn = _open_and_authenticate(config)
            _smtp_conn_key = key

        try:
            t0 = time.perf_counter()
            _smtp_conn.send_message(message)
            logger.info("timing stage=send_message ms=%.2f", (time.perf_counter() - t0) * 1000)
            _smtp_conn_last_used = time.monotonic()
        except Exception as exc:
            # Never retry automatically: discard connection and fail this draft.
            _close_connection_locked()
            raise _map_smtp_error(exc) from exc
