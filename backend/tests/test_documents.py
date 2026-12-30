import zipfile
from io import BytesIO

from docx import Document
from fastapi.testclient import TestClient
from openpyxl import Workbook

from app.main import app

client = TestClient(app)


def _make_xlsx(headers: list[str], rows: list[list[object]]) -> bytes:
    wb = Workbook()
    ws = wb.active
    ws.append(headers)
    for row in rows:
        ws.append(row)
    buf = BytesIO()
    wb.save(buf)
    wb.close()
    return buf.getvalue()


def _phase2_sample_bytes() -> bytes:
    headers = [
        "Faculty Name",
        "Faculty Email",
        "College",
        "Department",
        "Subject",
        "Designation",
        "Date of Engagement",
    ]
    rows = [
        ["Ravi", "ravi@vce.ac.in", "VCE", "CSE", "Mathematics", "Professor", "25.12.2026"],
        ["Kumar", "kumar@collegeb.edu", "College B", "ECE", "Physics", "Associate Professor", "26.12.2026"],
        ["Suresh", "suresh@collegec.ac.in", "College C", "EEE", "Chemistry", "Assistant Professor", "27.12.2026"],
    ]
    return _make_xlsx(headers, rows)


def test_phase2_sheet_upload_accepts_external_domains_and_carries_fields() -> None:
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "phase2_faculty.xlsx",
                _phase2_sample_bytes(),
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["summary"] == {
        "rows_read": 3,
        "valid_rows": 3,
        "invalid_rows": 0,
        "faculty_count": 3,
        "warning_count": 0,
    }
    assert body["columns"] == [
        "Faculty Name",
        "Faculty Email",
        "College",
        "Department",
        "Subject",
        "Designation",
        "Date of Engagement",
    ]

    ravi, kumar, suresh = body["faculty"]
    assert ravi["email"] == "ravi@vce.ac.in"
    assert ravi["fields"]["College"] == "VCE"
    assert kumar["email"] == "kumar@collegeb.edu"
    assert kumar["fields"]["Department"] == "ECE"
    assert kumar["fields"]["Designation"] == "Associate Professor"
    assert suresh["email"] == "suresh@collegec.ac.in"
    assert suresh["fields"]["Subject"] == "Chemistry"
    assert suresh["fields"]["Date of Engagement"] == "27.12.2026"


def test_phase2_bad_email_missing_email_duplicate_warning_and_multirow_merge() -> None:
    headers = ["Faculty Name", "Faculty Email", "College", "Department", "Subject"]
    rows = [
        # Valid multi-row for Ravi: same College/Dept, different Subject
        ["Ravi", "ravi@vce.ac.in", "VCE", "CSE", "Mathematics"],
        ["Ravi", "RAVI@vce.ac.in", "VCE", "CSE", "Discrete Math"],
        # Same email, different name -> warning (kept)
        ["Ravi Kumar", "ravi@vce.ac.in", "VCE", "CSE", "Linear Algebra"],
        # Bad email format -> invalid_rows
        ["Bad User", "not-an-email", "College B", "ECE", "Physics"],
        # Missing email -> invalid_rows
        ["Empty Email", "", "College C", "EEE", "Chemistry"],
    ]
    resp = client.post(
        "/api/upload",
        files={
            "file": (
                "phase2_edges.xlsx",
                _make_xlsx(headers, rows),
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert resp.status_code == 200
    body = resp.json()
    assert body["summary"] == {
        "rows_read": 5,
        "valid_rows": 3,
        "invalid_rows": 2,
        "faculty_count": 1,
        "warning_count": 1,
    }
    assert [r["row_number"] for r in body["invalid_rows"]] == [5, 6]
    assert body["warnings"][0]["row_number"] == 4
    ravi_fields = body["faculty"][0]["fields"]
    assert ravi_fields["College"] == "VCE"
    assert ravi_fields["Department"] == "CSE"
    assert ravi_fields["Subject"] == "Mathematics, Discrete Math, Linear Algebra"


def test_default_templates_endpoint_and_render_substitution() -> None:
    t_resp = client.get("/api/documents/templates")
    assert t_resp.status_code == 200
    templates = t_resp.json()
    assert "requesting_letter" in templates
    assert "inviting_letter" in templates
    assert "relevance_letter" in templates
    assert "one-day academic engagement" in templates["requesting_letter"]
    assert "pleased to invite you" in templates["inviting_letter"]
    assert "{{Relevance}}" in templates["relevance_letter"]

    # Case-insensitive and whitespace-tolerant placeholder matching + missing reporting
    r_resp = client.post(
        "/api/documents/render",
        json={
            "template_text": (
                "Dear {{  faculty   name }},\n\n"
                "College: {{college}}\n"
                "Missing Field: {{Our College Name}}\n"
                "Empty Field: {{Relevance}}"
            ),
            "data": {
                "Faculty Name": "Kumar",
                "College": "College B",
                "Relevance": "   ",
            },
        },
    )
    assert r_resp.status_code == 200
    body = r_resp.json()
    assert "Dear Kumar," in body["text"]
    assert "College: College B" in body["text"]
    assert "[MISSING: Our College Name]" in body["text"]
    assert "[MISSING: Relevance]" in body["text"]
    assert body["missing"] == ["Our College Name", "Relevance"]


def test_docx_generation_opens_with_python_docx_and_preserves_missing_markers() -> None:
    resp = client.post(
        "/api/documents/docx",
        json={
            "filename": "Requesting Letter Kumar.docx",
            "template_text": (
                "To,\n{{College}}\n\n"
                "Dear {{Faculty Name}}, {{Designation}}.\n\n"
                "Visit Date: {{Date of Engagement}}\n"
                "Signatory: {{Signatory Name}}"
            ),
            "data": {
                "Faculty Name": "Kumar",
                "College": "College B",
                "Designation": "Associate Professor",
                "Date of Engagement": "26.12.2026",
            },
        },
    )
    assert resp.status_code == 200
    assert "attachment;" in resp.headers.get("content-disposition", "")

    doc = Document(BytesIO(resp.content))
    section = doc.sections[0]
    assert round(section.page_width.mm) == 210
    assert round(section.page_height.mm) == 297
    assert doc.styles["Normal"].font.name == "Times New Roman"
    assert doc.styles["Normal"].font.size.pt == 12
    assert len(doc.tables) == 0

    paragraphs = [p.text for p in doc.paragraphs]
    assert paragraphs == [
        "To,\nCollege B",
        "Dear Kumar, Associate Professor.",
        "Visit Date: 26.12.2026\nSignatory: [MISSING: Signatory Name]",
    ]


def test_docx_zip_contains_sanitized_per_faculty_letters() -> None:
    resp = client.post(
        "/api/documents/docx-zip",
        json={
            "letter_type": "Requesting Letter",
            "template_text": "Faculty: {{Faculty Name}}\n\nCollege: {{College}}",
            "items": [
                {"faculty_name": "Ravi", "data": {"Faculty Name": "Ravi", "College": "VCE"}},
                {"faculty_name": "Kumar / B", "data": {"Faculty Name": "Kumar", "College": "College B"}},
            ],
        },
    )
    assert resp.status_code == 200
    assert resp.headers.get("content-type") == "application/zip"

    with zipfile.ZipFile(BytesIO(resp.content), "r") as zf:
        names = zf.namelist()
        assert names == ["requesting_letter_Ravi.docx", "requesting_letter_Kumar_B.docx"]
        ravi_doc = Document(BytesIO(zf.read(names[0])))
        kumar_doc = Document(BytesIO(zf.read(names[1])))
        assert "Faculty: Ravi" in ravi_doc.paragraphs[0].text
        assert "College: VCE" in ravi_doc.paragraphs[1].text
        assert "Faculty: Kumar" in kumar_doc.paragraphs[0].text
        assert "College: College B" in kumar_doc.paragraphs[1].text


def test_documents_input_size_limits() -> None:
    oversized = client.post(
        "/api/documents/render",
        json={"template_text": "x" * 50_001, "data": {}},
    )
    assert oversized.status_code == 422


def test_external_upload_endpoint_forces_external_mode_even_with_phase1_headers() -> None:
    # Contains "Sem" and "Subject Name" (Phase 1 header names) without Total/Pending/dates.
    headers = ["Faculty Name", "Faculty Email", "College", "Sem", "Subject Name"]
    rows = [
        ["Ravi", "ravi@vce.ac.in", "VCE", "IV", "Mathematics"],
        ["Kumar", "kumar@collegeb.edu", "College B", "VI", "Physics"],
    ]
    data = _make_xlsx(headers, rows)

    # Phase 2 /external/upload accepts it cleanly.
    ext_resp = client.post(
        "/api/external/upload",
        files={
            "file": (
                "external_mixed.xlsx",
                data,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert ext_resp.status_code == 200
    body = ext_resp.json()
    assert body["summary"] == {
        "rows_read": 2,
        "valid_rows": 2,
        "invalid_rows": 0,
        "faculty_count": 2,
        "warning_count": 0,
    }
    assert body["columns"] == headers
    assert body["faculty"][1]["email"] == "kumar@collegeb.edu"
    assert body["faculty"][1]["fields"]["Subject Name"] == "Physics"

    # Phase 1 /upload still enforces allocation columns when those headers are present.
    p1_resp = client.post(
        "/api/upload",
        files={
            "file": (
                "external_mixed.xlsx",
                data,
                "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
            )
        },
    )
    assert p1_resp.status_code == 400
    assert "Total" in p1_resp.json()["detail"]


def test_send_email_attaches_generated_docx_letter(monkeypatch) -> None:
    from app.routers import email as email_router
    from app.services import email_sender

    captured = []

    class CapturingSMTP:
        def __init__(self, *args, **kwargs):
            pass

        def ehlo(self):
            pass

        def noop(self):
            return 250, b"OK"

        def send_message(self, msg):
            captured.append(msg)

        def quit(self):
            pass

    monkeypatch.setenv("SMTP_HOST", "127.0.0.1")
    monkeypatch.setenv("SMTP_PORT", "1025")
    monkeypatch.setenv("SMTP_SECURITY", "none")
    monkeypatch.setenv("SMTP_AUTH_METHOD", "none")
    monkeypatch.setenv("SENDER_EMAIL", "coe@vardhaman.org")
    monkeypatch.setenv("SMTP_MIN_SEND_INTERVAL_SECONDS", "0")
    email_sender.close_smtp_connection()
    with email_router._state_lock:
        email_router._draft_states.clear()
    monkeypatch.setattr(email_sender.smtplib, "SMTP", CapturingSMTP)

    try:
        resp = client.post(
            "/api/email/send",
            json={
                "draft_id": "ext:kumar@collegeb.edu:att1",
                "to": "kumar@collegeb.edu",
                "subject": "Invitation",
                "body": "Please find the invitation letter attached.",
                "attachments": [
                    {
                        "filename": "inviting_letter_Kumar.docx",
                        "template_text": "Dear {{Faculty Name}},\n\nCollege: {{College}}",
                        "data": {"Faculty Name": "Kumar", "College": "College B"},
                    }
                ],
            },
        )
        assert resp.status_code == 200
        assert resp.json()["status"] == "sent"
        assert len(captured) == 1
        attachments = list(captured[0].iter_attachments())
        assert len(attachments) == 1
        assert attachments[0].get_filename() == "inviting_letter_Kumar.docx"
        doc = Document(BytesIO(attachments[0].get_payload(decode=True)))
        assert [p.text for p in doc.paragraphs] == ["Dear Kumar,", "College: College B"]
    finally:
        email_sender.close_smtp_connection()
        with email_router._state_lock:
            email_router._draft_states.clear()
