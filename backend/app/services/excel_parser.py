from __future__ import annotations

import math
import re
from datetime import date, datetime
from io import BytesIO
from typing import Any

from openpyxl import load_workbook

ALLOWED_EMAIL_DOMAINS: tuple[str, ...] = ()

REQUIRED_COLUMNS: tuple[str, ...] = (
    "Faculty Name",
    "VCE ID",
    "Faculty Mail",
    "Exam Type",
    "Theory/Supply",
    "Sem",
    "Subject Code",
    "Subject Name",
    "Total",
    "Pending",
    "Alloc. Date",
    "Last Date",
)

# Columns unique to Phase 1 evaluation-allocation sheets.
_ALLOCATION_ONLY_COLUMNS: tuple[str, ...] = (
    "VCE ID",
    "Exam Type",
    "Theory/Supply",
    "Sem",
    "Subject Code",
    "Subject Name",
    "Total",
    "Pending",
    "Alloc. Date",
    "Last Date",
)

_EMAIL_HEADER_ALIASES = ("faculty mail", "faculty email")
_EMAIL_RE = re.compile(r"^[^@\s]+@[^@\s]+\.[^@\s]+$")


class ExcelValidationError(Exception):
    """Raised when the workbook cannot be read or is missing required columns."""

    def __init__(self, message: str, missing_columns: list[str] | None = None) -> None:
        super().__init__(message)
        self.missing_columns = missing_columns or []


def _normalize_header(value: Any) -> str:
    if value is None:
        return ""
    return " ".join(str(value).strip().split()).lower()


def _is_blank_cell(value: Any) -> bool:
    return value is None or (isinstance(value, str) and value.strip() == "")


def _clean_text(value: Any) -> str:
    if value is None:
        return ""
    return " ".join(str(value).strip().split())


def _serialize_raw(value: Any) -> Any:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.date().isoformat()
    if isinstance(value, date):
        return value.isoformat()
    if isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def _parse_whole_number(value: Any) -> int | None:
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value if value >= 0 else None
    if isinstance(value, float):
        if math.isfinite(value) and value.is_integer() and value >= 0:
            return int(value)
        return None
    if isinstance(value, str):
        text = value.strip()
        if text.isdigit():
            return int(text)
        return None
    return None


def _parse_date(value: Any) -> date | None:
    if isinstance(value, datetime):
        return value.date()
    if isinstance(value, date):
        return value
    if isinstance(value, str):
        text = value.strip()
        try:
            return datetime.strptime(text, "%d.%m.%Y").date()
        except ValueError:
            return None
    return None


def _is_valid_email(email: str) -> bool:
    if not _EMAIL_RE.match(email):
        return False
    if ALLOWED_EMAIL_DOMAINS:
        domain = email.rsplit("@", 1)[1].lower()
        return domain in {d.lower() for d in ALLOWED_EMAIL_DOMAINS}
    return True


def _resolve_columns(
    header_row: tuple[Any, ...],
    force_external: bool = False,
) -> tuple[dict[str, int], list[tuple[str, int]], bool]:
    header_index: dict[str, int] = {}
    detected_columns: list[tuple[str, int]] = []
    for idx, cell_value in enumerate(header_row):
        norm = _normalize_header(cell_value)
        if norm and norm not in header_index:
            header_index[norm] = idx
            display_name = " ".join(str(cell_value).strip().split())
            detected_columns.append((display_name, idx))

    # Accept either "Faculty Mail" or "Faculty Email" (case/whitespace-insensitive).
    email_idx: int | None = None
    for alias in _EMAIL_HEADER_ALIASES:
        if alias in header_index:
            email_idx = header_index[alias]
            break

    is_allocation_sheet = (
        False
        if force_external
        else any(_normalize_header(col) in header_index for col in _ALLOCATION_ONLY_COLUMNS)
    )

    col_map: dict[str, int] = {}
    missing: list[str] = []

    if is_allocation_sheet:
        for col in REQUIRED_COLUMNS:
            if col == "Faculty Mail":
                if email_idx is not None:
                    col_map[col] = email_idx
                else:
                    missing.append(col)
            else:
                norm_col = _normalize_header(col)
                if norm_col in header_index:
                    col_map[col] = header_index[norm_col]
                else:
                    missing.append(col)
    else:
        name_norm = _normalize_header("Faculty Name")
        if name_norm in header_index:
            col_map["Faculty Name"] = header_index[name_norm]
        else:
            missing.append("Faculty Name")

        if email_idx is not None:
            col_map["Faculty Mail"] = email_idx
        else:
            missing.append("Faculty Email")

    if missing:
        raise ExcelValidationError(
            f"Missing required columns: {', '.join(missing)}",
            missing_columns=missing,
        )
    return col_map, detected_columns, is_allocation_sheet


def _merge_faculty_fields(existing: dict[str, str], row_fields: dict[str, str]) -> None:
    """Keep first value, or join distinct non-empty values across rows with ', '."""
    for col_name, value in row_fields.items():
        if not value:
            existing.setdefault(col_name, "")
            continue
        prev = existing.get(col_name, "")
        if not prev:
            existing[col_name] = value
            continue
        parts = [p.strip() for p in prev.split(",")]
        if value not in parts:
            existing[col_name] = f"{prev}, {value}"


def parse_and_group_excel(
    content: bytes,
    today: date | None = None,
    force_external: bool = False,
) -> dict[str, Any]:
    """Parse the first sheet of an .xlsx file, validate rows, and group by faculty email."""
    reference_date = today or date.today()

    try:
        workbook = load_workbook(BytesIO(content), read_only=True, data_only=True)
    except Exception as exc:
        raise ExcelValidationError("Invalid or corrupted .xlsx file.") from exc

    try:
        if not workbook.worksheets:
            raise ExcelValidationError(
                f"Missing required columns: {', '.join(REQUIRED_COLUMNS)}",
                missing_columns=list(REQUIRED_COLUMNS),
            )

        sheet = workbook.worksheets[0]
        rows_iter = sheet.iter_rows(values_only=True)
        header_row = next(rows_iter, None)
        if header_row is None:
            raise ExcelValidationError(
                f"Missing required columns: {', '.join(REQUIRED_COLUMNS)}",
                missing_columns=list(REQUIRED_COLUMNS),
            )

        col_map, detected_columns, is_allocation_sheet = _resolve_columns(
            header_row,
            force_external=force_external,
        )
        required_for_row = REQUIRED_COLUMNS if is_allocation_sheet else ("Faculty Name", "Faculty Mail")

        faculty_groups: dict[str, dict[str, Any]] = {}
        invalid_rows: list[dict[str, Any]] = []
        warnings: list[dict[str, Any]] = []

        email_identity: dict[str, tuple[str, str]] = {}
        vce_to_email: dict[str, str] = {}
        seen_allocations: set[tuple[Any, ...]] = set()
        valid_count = 0

        for row_number, row in enumerate(rows_iter, start=2):
            if all(_is_blank_cell(cell) for cell in row):
                continue

            raw: dict[str, Any] = {}
            for col_name, idx in detected_columns:
                val = row[idx] if idx < len(row) else None
                raw[col_name] = _serialize_raw(val)

            errors: list[str] = []
            values: dict[str, Any] = {}
            for col in required_for_row:
                idx = col_map[col]
                val = row[idx] if idx < len(row) else None
                values[col] = val
                if _is_blank_cell(val):
                    label = (
                        "Faculty Email"
                        if col == "Faculty Mail" and not is_allocation_sheet
                        else col
                    )
                    errors.append(f"{label} is required.")

            name = _clean_text(values["Faculty Name"])
            raw_email = _clean_text(values["Faculty Mail"])
            norm_email = raw_email.lower()
            vce_id = _clean_text(values.get("VCE ID")) if is_allocation_sheet else ""

            if raw_email and not _is_valid_email(norm_email):
                errors.append("Faculty Mail is not a valid email address.")

            total: int | None = None
            pending: int | None = None
            alloc_date: date | None = None
            last_date: date | None = None

            if is_allocation_sheet:
                if not _is_blank_cell(values["Total"]):
                    total = _parse_whole_number(values["Total"])
                    if total is None:
                        errors.append("Total must be a whole number >= 0.")

                if not _is_blank_cell(values["Pending"]):
                    pending = _parse_whole_number(values["Pending"])
                    if pending is None:
                        errors.append("Pending must be a whole number >= 0.")

                if total is not None and pending is not None and pending > total:
                    errors.append("Pending cannot be greater than Total.")

                if not _is_blank_cell(values["Alloc. Date"]):
                    alloc_date = _parse_date(values["Alloc. Date"])
                    if alloc_date is None:
                        errors.append("Alloc. Date must be a valid Excel date or dd.mm.yyyy.")

                if not _is_blank_cell(values["Last Date"]):
                    last_date = _parse_date(values["Last Date"])
                    if last_date is None:
                        errors.append("Last Date must be a valid Excel date or dd.mm.yyyy.")

                if alloc_date is not None and last_date is not None and last_date < alloc_date:
                    errors.append("Last Date cannot be before Alloc. Date.")

            if errors:
                invalid_rows.append(
                    {
                        "row_number": row_number,
                        "errors": errors,
                        "raw": raw,
                    }
                )
                continue

            if is_allocation_sheet:
                assert total is not None and pending is not None
                assert alloc_date is not None and last_date is not None
                exam_type = _clean_text(values["Exam Type"])
                theory_supply = _clean_text(values["Theory/Supply"])
                sem = _clean_text(values["Sem"])
                subject_code = _clean_text(values["Subject Code"])
                subject_name = _clean_text(values["Subject Name"])
                alloc_date_str = alloc_date.isoformat()
                last_date_str = last_date.isoformat()
            else:
                total = 0
                pending = 0
                exam_type = ""
                theory_supply = ""
                sem = ""
                subject_code = ""
                subject_name = ""
                alloc_date_str = ""
                last_date_str = ""

            # Cross-row warnings (row is kept)
            if norm_email in email_identity:
                prev_name, prev_vce_id = email_identity[norm_email]
                if name.lower() != prev_name.lower() or vce_id.lower() != prev_vce_id.lower():
                    warnings.append(
                        {
                            "row_number": row_number,
                            "message": (
                                "Same email appears with a different Faculty Name or VCE ID."
                                if is_allocation_sheet
                                else "Same email appears with a different Faculty Name."
                            ),
                        }
                    )
            else:
                email_identity[norm_email] = (name, vce_id)

            if is_allocation_sheet:
                norm_vce = vce_id.lower()
                if norm_vce in vce_to_email:
                    if vce_to_email[norm_vce] != norm_email:
                        warnings.append(
                            {
                                "row_number": row_number,
                                "message": "Same VCE ID appears with a different email address.",
                            }
                        )
                else:
                    vce_to_email[norm_vce] = norm_email

                alloc_key = (
                    norm_email,
                    exam_type.lower(),
                    theory_supply.lower(),
                    sem.lower(),
                    subject_code.lower(),
                    subject_name.lower(),
                    total,
                    pending,
                    alloc_date_str,
                    last_date_str,
                )
                if alloc_key in seen_allocations:
                    warnings.append(
                        {
                            "row_number": row_number,
                            "message": "Exact duplicate allocation.",
                        }
                    )
                else:
                    seen_allocations.add(alloc_key)

                if last_date is not None and last_date < reference_date:
                    warnings.append(
                        {
                            "row_number": row_number,
                            "message": "Last Date is in the past.",
                        }
                    )

            fields: dict[str, str] = {}
            for col_name, idx in detected_columns:
                raw_val = row[idx] if idx < len(row) else None
                serialized = _serialize_raw(raw_val)
                fields[col_name] = "" if serialized is None else _clean_text(serialized)

            allocation = {
                "row_number": row_number,
                "exam_type": exam_type,
                "theory_supply": theory_supply,
                "sem": sem,
                "subject_code": subject_code,
                "subject_name": subject_name,
                "total": total,
                "pending": pending,
                "alloc_date": alloc_date_str,
                "last_date": last_date_str,
                "fields": fields,
            }

            if norm_email not in faculty_groups:
                faculty_groups[norm_email] = {
                    "email": norm_email,
                    "name": name,
                    "vce_id": vce_id,
                    "total_scripts": 0,
                    "pending_scripts": 0,
                    "allocations": [],
                    "fields": {},
                }

            group = faculty_groups[norm_email]
            group["total_scripts"] += total
            group["pending_scripts"] += pending
            group["allocations"].append(allocation)
            _merge_faculty_fields(group["fields"], fields)
            valid_count += 1
    finally:
        workbook.close()

    faculty_list = list(faculty_groups.values())
    rows_read = valid_count + len(invalid_rows)

    return {
        "columns": [col_name for col_name, _ in detected_columns],
        "summary": {
            "rows_read": rows_read,
            "valid_rows": valid_count,
            "invalid_rows": len(invalid_rows),
            "faculty_count": len(faculty_list),
            "warning_count": len(warnings),
        },
        "faculty": faculty_list,
        "invalid_rows": invalid_rows,
        "warnings": warnings,
    }
