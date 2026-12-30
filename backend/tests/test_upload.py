from datetime import date, datetime, timedelta
from io import BytesIO

from fastapi.testclient import TestClient
from openpyxl import Workbook

from app.main import app
from app.services import excel_parser
from app.services.excel_parser import REQUIRED_COLUMNS, parse_and_group_excel

client = TestClient(app)


def _make_xlsx(
    headers: list[str],
    rows: list[list[object]],
    extra_sheet_rows: list[list[object]] | None = None,
) -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.title = "Allocations"
    ws.append(headers)
    for row in rows:
        ws.append(row)

    if extra_sheet_rows is not None:
        ws2 = wb.create_sheet("SecondSheet")
        for row in extra_sheet_rows:
            ws2.append(row)

    buf = BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()


def _future_dates() -> tuple[date, date]:
    today = date.today()
    return today + timedelta(days=1), today + timedelta(days=5)


def test_rejects_xls_and_other_extensions() -> None:
    resp = client.post(
        "/api/upload",
        files={"file": ("legacy.xls", b"dummy", "application/vnd.ms-excel")},
    )
    assert resp.status_code == 400
    assert ".xlsx" in resp.json()["detail"]


def test_rejects_empty_file() -> None:
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "empty.xlsx",
                b"",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 400


def test_rejects_file_over_5mb() -> None:
    oversized = b"x" * (5 * 1024 * 1024 + 1)
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "huge.xlsx",
                oversized,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 413


def test_rejects_corrupt_xlsx() -> None:
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "corrupt.xlsx",
                b"not-a-zip-xlsx",
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 400


def test_missing_columns_returns_400_listing_them() -> None:
    headers = [c for c in REQUIRED_COLUMNS if c not in ("VCE ID", "Last Date")]
    data = _make_xlsx(headers, [])
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "missing.xlsx",
                data,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 400
    detail = resp.json()["detail"]
    assert "VCE ID" in detail
    assert "Last Date" in detail


def test_header_matching_reordered_case_whitespace_extra_blank_and_first_sheet() -> None:
    alloc_d, last_d = _future_dates()
    headers = [
        "  last   date ",
        "Extra Column",
        "faculty name",
        "VCE ID",
        "FACULTY MAIL",
        "Exam Type",
        "Theory/Supply",
        "Sem",
        "Subject Code",
        "Subject Name",
        "Total",
        "Pending",
        "alloc. date",
    ]
    rows = [
        [None] * len(headers),  # blank row 2 -> skipped
        [
            last_d.strftime("%d.%m.%Y"),
            "ignored",
            "Dr. Alice",
            "VCE01",
            "  ALICE@Example.com ",
            "Mid",
            "Theory",
            "IV",
            "CS401",
            "Algorithms",
            30,
            10,
            datetime(alloc_d.year, alloc_d.month, alloc_d.day),
        ],
    ]
    data = _make_xlsx(headers, rows, extra_sheet_rows=[["ShouldBeIgnored"]])
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "valid.xlsx",
                data,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["success"] is True
    assert body["filename"] == "valid.xlsx"
    assert "message" not in body
    assert body["summary"] == {
        "rows_read": 1,
        "valid_rows": 1,
        "invalid_rows": 0,
        "faculty_count": 1,
        "warning_count": 0,
    }
    fac = body["faculty"][0]
    assert fac["email"] == "alice@example.com"
    assert fac["name"] == "Dr. Alice"
    assert fac["vce_id"] == "VCE01"
    assert fac["total_scripts"] == 30
    assert fac["pending_scripts"] == 10
    assert fac["allocations"][0]["row_number"] == 3
    assert fac["allocations"][0]["alloc_date"] == alloc_d.isoformat()
    assert fac["allocations"][0]["last_date"] == last_d.isoformat()


def test_blocking_errors_go_to_invalid_rows() -> None:
    alloc_d, last_d = _future_dates()
    headers = list(REQUIRED_COLUMNS)
    rows = [
        # Row 2: empty field + invalid email
        ["", "VCE01", "not-an-email", "End", "Theory", "II", "CS101", "C", 10, 5, alloc_d, last_d],
        # Row 3: negative Total, decimal Pending
        ["Bob", "VCE02", "bob@example.com", "End", "Theory", "II", "CS102", "DS", -1, 1.5, alloc_d, last_d],
        # Row 4: Pending > Total
        ["Bob", "VCE02", "bob@example.com", "End", "Theory", "II", "CS102", "DS", 10, 12, alloc_d, last_d],
        # Row 5: unparseable date
        ["Bob", "VCE02", "bob@example.com", "End", "Theory", "II", "CS102", "DS", 10, 2, "2026-99-99", last_d],
        # Row 6: Last Date before Alloc. Date
        ["Bob", "VCE02", "bob@example.com", "End", "Theory", "II", "CS102", "DS", 10, 2, last_d, alloc_d],
    ]
    result = parse_and_group_excel(_make_xlsx(headers, rows), today=date.today())
    assert result["summary"]["rows_read"] == 5
    assert result["summary"]["valid_rows"] == 0
    assert result["summary"]["invalid_rows"] == 5
    assert result["summary"]["faculty_count"] == 0
    assert [r["row_number"] for r in result["invalid_rows"]] == [2, 3, 4, 5, 6]
    assert result["faculty"] == []


def test_warnings_and_multi_row_grouping() -> None:
    today = date(2026, 12, 21)
    past_alloc = date(2026, 12, 1)
    past_last = date(2026, 12, 10)
    fut_alloc = date(2026, 12, 22)
    fut_last = date(2026, 12, 28)

    headers = list(REQUIRED_COLUMNS)
    rows = [
        # Row 2: Alice first allocation (future)
        ["Alice", "VCE01", "alice@example.com", "End", "Theory", "IV", "CS401", "Algo", 20, 5, fut_alloc, fut_last],
        # Row 3: Alice second allocation (different subject -> valid multi-row)
        ["Alice", "VCE01", "ALICE@example.com", "End", "Supply", "IV", "CS402", "OS", 15, 3, fut_alloc, fut_last],
        # Row 4: Exact duplicate of Row 2 -> warning
        ["Alice", "VCE01", "alice@example.com", "End", "Theory", "IV", "CS401", "Algo", 20, 5, fut_alloc, fut_last],
        # Row 5: Same email as Alice, different name/VCE ID -> warning
        ["Alice B.", "VCE99", "alice@example.com", "Mid", "Theory", "VI", "CS601", "AI", 10, 0, fut_alloc, fut_last],
        # Row 6: Same VCE ID as VCE01, different email + Last Date in the past -> 2 warnings
        ["Carol", "VCE01", "carol@example.com", "Mid", "Theory", "VI", "CS602", "ML", 12, 4, past_alloc, past_last],
    ]
    result = parse_and_group_excel(_make_xlsx(headers, rows), today=today)
    assert result["summary"] == {
        "rows_read": 5,
        "valid_rows": 5,
        "invalid_rows": 0,
        "faculty_count": 2,
        "warning_count": 4,
    }

    alice = result["faculty"][0]
    assert alice["email"] == "alice@example.com"
    assert alice["total_scripts"] == 65
    assert alice["pending_scripts"] == 13
    assert len(alice["allocations"]) == 4

    carol = result["faculty"][1]
    assert carol["email"] == "carol@example.com"
    assert carol["total_scripts"] == 12
    assert carol["pending_scripts"] == 4


def test_allowed_email_domains_constant(monkeypatch) -> None:
    alloc_d, last_d = _future_dates()
    monkeypatch.setattr(excel_parser, "ALLOWED_EMAIL_DOMAINS", ("vce.ac.in",))
    data = _make_xlsx(
        list(REQUIRED_COLUMNS),
        [["Alice", "VCE01", "alice@gmail.com", "End", "Theory", "IV", "CS401", "Algo", 10, 2, alloc_d, last_d]],
    )
    result = parse_and_group_excel(data)
    assert result["summary"]["invalid_rows"] == 1
    assert "Faculty Mail is not a valid email address." in result["invalid_rows"][0]["errors"]


def test_detects_dynamic_optional_columns_and_preserves_empty_values() -> None:
    alloc_d, last_d = _future_dates()
    headers = list(REQUIRED_COLUMNS) + ["Department Name", "Room Number"]
    rows = [
        ["Alice", "VCE01", "alice@example.com", "End", "Theory", "IV", "CS401", "Algo", 10, 2, alloc_d, last_d, "CSE", "B-204"],
        ["Bob", "VCE02", "bob@example.com", "End", "Theory", "II", "EC201", "Signals", 12, 4, alloc_d, last_d, "ECE", None],
    ]
    result = parse_and_group_excel(_make_xlsx(headers, rows), today=date.today())
    assert "Department Name" in result["columns"]
    assert "Room Number" in result["columns"]
    assert len(result["columns"]) == 14
    alice_fields = result["faculty"][0]["allocations"][0]["fields"]
    bob_fields = result["faculty"][1]["allocations"][0]["fields"]
    assert alice_fields["Department Name"] == "CSE"
    assert alice_fields["Room Number"] == "B-204"
    assert bob_fields["Department Name"] == "ECE"
    assert bob_fields["Room Number"] == ""
