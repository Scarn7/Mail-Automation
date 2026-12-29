from __future__ import annotations

import re
from io import BytesIO

from docx import Document
from docx.shared import Mm, Pt

# NOTE: Draft templates for institutional approval only.
# Edit wording in the UI or confirm final text, signatories, and layout with the college.

REQUESTING_LETTER_TEMPLATE = """To,
The Principal / Head of the Department,
{{College}}

Subject: Request for permission for one-day academic engagement of {{Faculty Name}}

Sir / Madam,

We request permission for {{Faculty Name}}, {{Designation}}, Department of {{Department}}, {{College}}, to visit {{Our College Name}} for a one-day academic engagement on {{Date of Engagement}}.

Purpose of Visit: {{Purpose of Visit}}
Academic Activity: {{Academic Activity}}
Subject: {{Subject}}

We would be grateful if permission could be granted for this engagement.

Yours faithfully,

{{Signatory Name}}
{{Signatory Designation}}
{{Our College Name}}"""

INVITING_LETTER_TEMPLATE = """To,
{{Faculty Name}},
{{Designation}},
Department of {{Department}},
{{College}}

Subject: Invitation for one-day academic engagement on {{Date of Engagement}}

Dear {{Faculty Name}},

We are pleased to invite you to visit {{Our College Name}} for a one-day academic engagement on {{Date of Engagement}}.

Purpose of Visit: {{Purpose of Visit}}
Academic Activity: {{Academic Activity}}
Subject: {{Subject}}

We kindly request your confirmation of availability for this engagement.

Yours sincerely,

{{Signatory Name}}
{{Signatory Designation}}
{{Our College Name}}"""

RELEVANCE_LETTER_TEMPLATE = """RELEVANCE LETTER

Faculty Name: {{Faculty Name}}
Designation: {{Designation}}
Institution: {{College}}
Department: {{Department}}
Subject: {{Subject}}
Purpose of Visit: {{Purpose of Visit}}
Date of Engagement: {{Date of Engagement}}
Academic Activity: {{Academic Activity}}

Academic Relevance:
{{Relevance}}

Issued for institutional reference by {{Our College Name}}.

{{Signatory Name}}
{{Signatory Designation}}
{{Our College Name}}"""

DEFAULT_DOCUMENT_TEMPLATES: dict[str, str] = {
    "requesting_letter": REQUESTING_LETTER_TEMPLATE,
    "inviting_letter": INVITING_LETTER_TEMPLATE,
    "relevance_letter": RELEVANCE_LETTER_TEMPLATE,
}

# Same placeholder syntax and matching rules as frontend/src/services/emailGenerator.ts
_PLACEHOLDER_RE = re.compile(r"\{\{\s*([^{}]+?)\s*\}\}")
_SAFE_FILENAME_RE = re.compile(r"[^A-Za-z0-9._-]+")


def _normalize_key(name: str) -> str:
    return " ".join(name.strip().split()).lower()


def sanitize_filename(name: str, fallback: str = "document") -> str:
    cleaned = _SAFE_FILENAME_RE.sub("_", name.strip()).strip("._-")
    return cleaned[:100] or fallback


def render_template(
    template_text: str,
    data: dict[str, str],
) -> tuple[str, list[str]]:
    """Substitute {{Column Name}} placeholders (case/whitespace insensitive).

    Missing or empty placeholders are preserved visibly as [MISSING: Column Name]
    and returned in `missing` (unique, in order of appearance).
    """
    normalized_data: dict[str, str] = {}
    for key, value in data.items():
        norm = _normalize_key(str(key))
        if norm:
            normalized_data[norm] = "" if value is None else str(value).strip()

    missing: list[str] = []
    seen_missing: set[str] = set()

    def _replace(match: re.Match[str]) -> str:
        raw_name = " ".join(match.group(1).strip().split())
        norm = raw_name.lower()
        value = normalized_data.get(norm, "")
        if not value:
            if norm not in seen_missing:
                seen_missing.add(norm)
                missing.append(raw_name)
            return f"[MISSING: {raw_name}]"
        return value

    rendered = _PLACEHOLDER_RE.sub(_replace, template_text)
    return rendered, missing


def build_docx_bytes(template_text: str, data: dict[str, str]) -> bytes:
    """Build a plain A4 Times New Roman 12pt .docx file from rendered template text."""
    rendered_text, _ = render_template(template_text, data)

    doc = Document()
    section = doc.sections[0]
    # A4 page with normal (25.4 mm / 1 inch) margins
    section.page_width = Mm(210)
    section.page_height = Mm(297)
    section.top_margin = Mm(25.4)
    section.bottom_margin = Mm(25.4)
    section.left_margin = Mm(25.4)
    section.right_margin = Mm(25.4)

    normal_style = doc.styles["Normal"]
    normal_style.font.name = "Times New Roman"
    normal_style.font.size = Pt(12)

    normalized_text = rendered_text.replace("\r\n", "\n").replace("\r", "\n")
    blocks = [block.strip() for block in re.split(r"\n\s*\n", normalized_text) if block.strip()]
    for block in blocks:
        paragraph = doc.add_paragraph()
        run = paragraph.add_run(block)
        run.font.name = "Times New Roman"
        run.font.size = Pt(12)

    buffer = BytesIO()
    doc.save(buffer)
    return buffer.getvalue()
