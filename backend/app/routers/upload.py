from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile, status

from app.services.excel_parser import ExcelValidationError, parse_and_group_excel

router = APIRouter()

ALLOWED_EXTENSIONS = {".xlsx"}
MAX_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024  # 5 MB


async def _process_excel_upload(
    file: UploadFile,
    force_external: bool = False,
) -> dict[str, Any]:
    if not file.filename:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="No file was provided.",
        )

    extension = Path(file.filename).suffix.lower()
    if extension not in ALLOWED_EXTENSIONS:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail="Invalid file type. Only .xlsx files are allowed.",
        )

    try:
        content = await file.read(MAX_UPLOAD_SIZE_BYTES + 1)
        if not content:
            raise HTTPException(
                status_code=status.HTTP_400_BAD_REQUEST,
                detail="The uploaded file is empty.",
            )
        if len(content) > MAX_UPLOAD_SIZE_BYTES:
            raise HTTPException(
                status_code=status.HTTP_413_CONTENT_TOO_LARGE,
                detail="File exceeds maximum allowed size of 5 MB.",
            )
    except HTTPException:
        raise
    except Exception as exc:
        raise HTTPException(
            status_code=status.HTTP_500_INTERNAL_SERVER_ERROR,
            detail="Failed to read the uploaded file.",
        ) from exc
    finally:
        await file.close()

    try:
        parsed = parse_and_group_excel(content, force_external=force_external)
    except ExcelValidationError as exc:
        raise HTTPException(
            status_code=status.HTTP_400_BAD_REQUEST,
            detail=str(exc),
        ) from exc

    return {
        "success": True,
        "filename": file.filename,
        **parsed,
    }


@router.post("/upload")
async def upload_excel_file(file: UploadFile = File(...)) -> dict[str, Any]:
    """Phase 1: Accept an internal allocation .xlsx file upload and group by faculty."""
    return await _process_excel_upload(file, force_external=False)


@router.post("/external/upload")
async def upload_external_excel_file(file: UploadFile = File(...)) -> dict[str, Any]:
    """Phase 2: Accept an external faculty .xlsx file upload independently of Phase 1."""
    return await _process_excel_upload(file, force_external=True)
