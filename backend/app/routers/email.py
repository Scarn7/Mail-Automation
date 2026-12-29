from __future__ import annotations

import logging
import threading
import time

from fastapi import APIRouter, HTTPException, Request, status
from pydantic import BaseModel, Field, field_validator

from app.services.document_templates import build_docx_bytes, sanitize_filename
from app.services.email_sender import (
    EmailConfigError,
    EmailSendError,
    EmailValidationError,
    get_email_status,
    is_valid_email,
    save_smtp_config,
    send_email,
)

logger = logging.getLogger(__name__)
router = APIRouter(prefix="/email", tags=["email"])

# Single-process in-memory duplicate-send protection (no database by design).
# Run uvicorn with a single worker process so all requests share this dict.
_state_lock = threading.Lock()
_draft_states: dict[str, str] = {}


class EmailAttachmentSpec(BaseModel):
    filename: str = Field(..., min_length=1, max_length=150)
    template_text: str = Field(..., min_length=1, max_length=50_000)
    data: dict[str, str] = Field(default_factory=dict)

    @field_validator("filename")
    @classmethod
    def validate_filename(cls, value: str) -> str:
        if "\r" in value or "\n" in value:
            raise ValueError("Attachment filename must not contain newlines.")
        stem = value[:-5] if value.lower().endswith(".docx") else value
        return f"{sanitize_filename(stem, 'letter')}.docx"

    @field_validator("data")
    @classmethod
    def validate_data(cls, value: dict[str, str]) -> dict[str, str]:
        if len(value) > 200:
            raise ValueError("Attachment data cannot exceed 200 fields.")
        return value


class SendEmailRequest(BaseModel):
    draft_id: str = Field(..., min_length=1)
    to: str = Field(..., min_length=1)
    subject: str = Field(..., min_length=1, max_length=255)
    body: str = Field(..., min_length=1)
    attachments: list[EmailAttachmentSpec] = Field(default_factory=list, max_length=3)

    @field_validator("draft_id")
    @classmethod
    def validate_draft_id(cls, value: str) -> str:
        clean = value.strip()
        if not clean:
            raise ValueError("draft_id cannot be empty.")
        return clean

    @field_validator("to")
    @classmethod
    def validate_to(cls, value: str) -> str:
        if "\r" in value or "\n" in value:
            raise ValueError("Recipient email must not contain newline characters.")
        clean = value.strip()
        if not is_valid_email(clean):
            raise ValueError("Recipient email address is invalid.")
        return clean

    @field_validator("subject")
    @classmethod
    def validate_subject(cls, value: str) -> str:
        if "\r" in value or "\n" in value:
            raise ValueError("Email subject must not contain newline characters.")
        clean = value.strip()
        if not clean:
            raise ValueError("Email subject cannot be empty.")
        if len(clean) > 255:
            raise ValueError("Email subject cannot exceed 255 characters.")
        return clean

    @field_validator("body")
    @classmethod
    def validate_body(cls, value: str) -> str:
        if not value.strip():
            raise ValueError("Email body cannot be empty.")
        return value


class SmtpConfigRequest(BaseModel):
    sender_email: str = Field(..., min_length=1, max_length=254)
    password: str = Field(..., min_length=1, max_length=256)
    sender_name: str = Field(default="", max_length=150)
    host: str = Field(default="smtp.gmail.com", min_length=1, max_length=255)
    port: int = Field(default=587, ge=1, le=65535)
    security: str = Field(default="starttls")
    username: str = Field(default="", max_length=254)


@router.get("/status")
def email_status() -> dict[str, object]:
    """Return safe SMTP configuration status without exposing secrets."""
    return get_email_status()


@router.post("/config")
def update_email_config(request: Request, payload: SmtpConfigRequest) -> dict[str, object]:
    """Save password-based SMTP settings to local backend/.env (loopback only)."""
    client_host = request.client.host if request.client else ""
    if client_host not in ("127.0.0.1", "::1", "testclient"):
        raise HTTPException(
            status_code=status.HTTP_403_FORBIDDEN,
            detail="SMTP configuration can only be updated from the local machine.",
        )

    try:
        status_info = save_smtp_config(
            sender_email=payload.sender_email,
            password=payload.password,
            sender_name=payload.sender_name,
            host=payload.host,
            port=payload.port,
            security=payload.security,
            username=payload.username,
        )
    except (EmailValidationError, EmailConfigError) as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    logger.info("smtp_config_updated configured=%s", status_info.get("configured"))
    return status_info


@router.post("/send")
def send_single_email(request: SendEmailRequest) -> dict[str, str]:
    """Send one email synchronously (FastAPI runs sync endpoints in a threadpool)."""
    draft_id = request.draft_id

    with _state_lock:
        current = _draft_states.get(draft_id)
        if current in ("sending", "sent"):
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=f"Draft is already {current}. Duplicate send blocked.",
            )
        _draft_states[draft_id] = "sending"

    try:
        built_attachments = [
            (att.filename, build_docx_bytes(att.template_text, att.data))
            for att in request.attachments
        ] or None
        send_email(
            to=request.to,
            subject=request.subject,
            body=request.body,
            attachments=built_attachments,
        )
    except (EmailConfigError, EmailValidationError, EmailSendError) as exc:
        with _state_lock:
            _draft_states[draft_id] = "failed"
        logger.info("draft_id=%s status=failed", draft_id)
        return {
            "draft_id": draft_id,
            "status": "failed",
            "message": str(exc),
        }
    except Exception:
        with _state_lock:
            _draft_states[draft_id] = "failed"
        logger.info("draft_id=%s status=failed", draft_id)
        return {
            "draft_id": draft_id,
            "status": "failed",
            "message": "Unexpected error while sending email.",
        }

    with _state_lock:
        _draft_states[draft_id] = "sent"
    logger.info("draft_id=%s status=sent", draft_id)

    return {
        "draft_id": draft_id,
        "status": "sent",
        "message": "Email accepted by the mail server.",
    }
