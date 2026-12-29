from __future__ import annotations

import zipfile
from io import BytesIO

from fastapi import APIRouter, HTTPException, status
from fastapi.responses import Response
from pydantic import BaseModel, Field, field_validator

from app.services.document_templates import (
    DEFAULT_DOCUMENT_TEMPLATES,
    build_docx_bytes,
    render_template,
    sanitize_filename,
)

router = APIRouter(prefix="/documents", tags=["documents"])

_MAX_TEMPLATE_LENGTH = 50_000
_MAX_DATA_KEYS = 200
_MAX_VALUE_LENGTH = 5_000
_MAX_ZIP_ITEMS = 500
_DOCX_MEDIA_TYPE = (
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
)


def _validate_data_map(data: dict[str, str]) -> dict[str, str]:
    if len(data) > _MAX_DATA_KEYS:
        raise ValueError(f"data cannot exceed {_MAX_DATA_KEYS} fields.")
    for key, value in data.items():
        if len(str(key)) > 200:
            raise ValueError("Placeholder key is too long.")
        if len(str(value)) > _MAX_VALUE_LENGTH:
            raise ValueError("Placeholder value exceeds maximum length.")
    return data


class RenderDocumentRequest(BaseModel):
    template_text: str = Field(..., min_length=1, max_length=_MAX_TEMPLATE_LENGTH)
    data: dict[str, str] = Field(default_factory=dict)

    @field_validator("data")
    @classmethod
    def check_data(cls, value: dict[str, str]) -> dict[str, str]:
        return _validate_data_map(value)


class DocxDocumentRequest(RenderDocumentRequest):
    filename: str = Field(default="letter.docx", max_length=150)


class ZipItem(BaseModel):
    faculty_name: str = Field(..., min_length=1, max_length=150)
    data: dict[str, str] = Field(default_factory=dict)

    @field_validator("data")
    @classmethod
    def check_data(cls, value: dict[str, str]) -> dict[str, str]:
        return _validate_data_map(value)


class DocxZipRequest(BaseModel):
    letter_type: str = Field(..., min_length=1, max_length=80)
    template_text: str = Field(..., min_length=1, max_length=_MAX_TEMPLATE_LENGTH)
    items: list[ZipItem] = Field(..., min_length=1, max_length=_MAX_ZIP_ITEMS)


@router.get("/templates")
def get_default_templates() -> dict[str, str]:
    return DEFAULT_DOCUMENT_TEMPLATES


@router.post("/render")
def render_document(request: RenderDocumentRequest) -> dict[str, object]:
    text, missing = render_template(request.template_text, request.data)
    return {"text": text, "missing": missing}


@router.post("/docx")
def download_docx(request: DocxDocumentRequest) -> Response:
    try:
        docx_bytes = build_docx_bytes(request.template_text, request.data)
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to generate DOCX document.",
        ) from exc

    stem = request.filename[:-5] if request.filename.lower().endswith(".docx") else request.filename
    safe_name = f"{sanitize_filename(stem, 'letter')}.docx"
    return Response(
        content=docx_bytes,
        media_type=_DOCX_MEDIA_TYPE,
        headers={"Content-Disposition": f'attachment; filename="{safe_name}"'},
    )


@router.post("/docx-zip")
def download_docx_zip(request: DocxZipRequest) -> Response:
    prefix = sanitize_filename(request.letter_type.lower().replace(" ", "_"), "letter")
    zip_buffer = BytesIO()
    used_names: dict[str, int] = {}
    with zipfile.ZipFile(zip_buffer, "w", compression=zipfile.ZIP_DEFLATED) as zf:
        for item in request.items:
            base = f"{prefix}_{sanitize_filename(item.faculty_name, 'faculty')}"
            count = used_names.get(base, 0) + 1
            used_names[base] = count
            entry_name = f"{base}.docx" if count == 1 else f"{base}_{count}.docx"
            zf.writestr(entry_name, build_docx_bytes(request.template_text, item.data))
    return Response(
        content=zip_buffer.getvalue(),
        media_type="application/zip",
        headers={"Content-Disposition": f'attachment; filename="{prefix}_letters.zip"'},
    )
