import type {
  Allocation,
  EmailDraft,
  FacultyMember,
  ReviewStatus,
} from "../types/allocation";

export interface EmailTemplate {
  subject: string;
  body: string;
}

export const DEFAULT_TEMPLATE_SUBJECT =
  "Answer Script Evaluation Allocation - {{VCE ID}}";

export const DEFAULT_TEMPLATE_BODY = [
  "CONTROLLER OF EXAMINATIONS",
  "",
  "To,",
  "",
  "{{Faculty Name}}, {{VCE ID}}",
  "{{Faculty Mail}}",
  "",
  "",
  "Dear {{Faculty Name}} & {{VCE ID}},",
  "",
  "This is to inform you that the following answer scripts are allocated for evaluation. You are requested to review the details and complete the evaluation of the Allocated / Pending scripts .",
  "",
  "Exam Type : {{Exam Type}} . {{Theory/Supply}}",
  "Semester : {{Sem}}",
  "Subject Code : {{Subject Code}}",
  "Subject Name : {{Subject Name}}",
  "Total Scripts Allocated : {{Total}}",
  "Allocated / Pending Scripts : {{Pending}}",
  "Allocation Date : {{Alloc. Date}}",
  "Last Date : {{Last Date}}",
  "",
  "",
  "NOTE: The Evaluation ERP will be active every day from 9:00 AM to 4:20 PM only. Kindly ensure that all evaluation activities are completed within this time window",
  "",
  "",
  "*As per the guidelines of JNTUH, we are required to complete all E1, E2, and E3 evaluations, process the result and submit the results within 28 days *",
  "",
  "",
  "Your prompt attention and cooperation are highly appreciated.",
  "",
  "Regards,",
  "",
  "Controller of Examinations",
  "",
  "Vardhaman College of Engineering",
  "",
  "Hyderabad.",
].join("\n");

const PLACEHOLDER_RE = /\{\{\s*([^{}]+?)\s*\}\}/g;
const FACULTY_LEVEL_KEYS = new Set([
  "faculty name",
  "vce id",
  "faculty mail",
]);

function normalizeKey(name: string): string {
  return name.trim().replace(/\s+/g, " ").toLowerCase();
}

export function normalizeFacultyEmail(email: string): string {
  return email.trim().toLowerCase();
}

function formatDate(isoDate: string): string {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(isoDate.trim());
  if (!match) {
    return isoDate;
  }
  return `${match[3]}.${match[2]}.${match[1]}`;
}

export function extractPlaceholders(text: string): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  for (const match of text.matchAll(PLACEHOLDER_RE)) {
    const rawName = match[1].trim().replace(/\s+/g, " ");
    const norm = rawName.toLowerCase();
    if (rawName && !seen.has(norm)) {
      seen.add(norm);
      found.push(rawName);
    }
  }
  return found;
}

export function findInvalidPlaceholders(
  subjectTemplate: string,
  bodyTemplate: string,
  availableColumns: string[]
): string[] {
  const validKeys = new Set(availableColumns.map(normalizeKey));
  const used = extractPlaceholders(`${subjectTemplate}\n${bodyTemplate}`);
  return used.filter((name) => !validKeys.has(normalizeKey(name)));
}

function buildLookupMap(
  faculty: FacultyMember,
  allocation?: Allocation
): Map<string, string> {
  const map = new Map<string, string>();
  const email = normalizeFacultyEmail(faculty.email);

  // Standard fallback values (always available even if allocation.fields is omitted)
  map.set("faculty name", faculty.name);
  map.set("vce id", faculty.vce_id);
  map.set("faculty mail", email);

  if (allocation) {
    map.set("exam type", allocation.exam_type);
    map.set("theory/supply", allocation.theory_supply);
    map.set("sem", allocation.sem);
    map.set("subject code", allocation.subject_code);
    map.set("subject name", allocation.subject_name);
    map.set("total", String(allocation.total));
    map.set("pending", String(allocation.pending));
    map.set("alloc. date", formatDate(allocation.alloc_date));
    map.set("last date", formatDate(allocation.last_date));

    if (allocation.fields) {
      for (const [colName, value] of Object.entries(allocation.fields)) {
        const key = normalizeKey(colName);
        if (key === "faculty mail") {
          map.set(key, email);
        } else if (key === "alloc. date" || key === "last date") {
          map.set(key, formatDate(value));
        } else {
          map.set(key, value);
        }
      }
    }
  }

  return map;
}

function replacePlaceholders(
  text: string,
  lookup: Map<string, string>,
  validColumns?: Set<string>
): string {
  return text.replace(PLACEHOLDER_RE, (fullMatch, rawName: string) => {
    const key = normalizeKey(rawName);
    if (lookup.has(key)) {
      return lookup.get(key) ?? "";
    }
    if (validColumns && validColumns.has(key)) {
      return "";
    }
    return fullMatch;
  });
}

function hasAllocationPlaceholder(line: string): boolean {
  const keys = extractPlaceholders(line).map(normalizeKey);
  return keys.some((key) => !FACULTY_LEVEL_KEYS.has(key));
}

function renderBodyWithTemplate(
  bodyTemplate: string,
  faculty: FacultyMember,
  validColumns?: Set<string>
): string {
  const allocations = faculty.allocations;
  const firstLookup = buildLookupMap(faculty, allocations[0]);

  if (allocations.length <= 1) {
    return replacePlaceholders(bodyTemplate, firstLookup, validColumns);
  }

  // Repeat contiguous lines that contain allocation-level placeholders once per allocation.
  const lines = bodyTemplate.split("\n");
  const firstAllocLine = lines.findIndex(hasAllocationPlaceholder);
  if (firstAllocLine === -1) {
    return replacePlaceholders(bodyTemplate, firstLookup, validColumns);
  }

  let lastAllocLine = firstAllocLine;
  for (let i = firstAllocLine + 1; i < lines.length; i += 1) {
    if (hasAllocationPlaceholder(lines[i])) {
      lastAllocLine = i;
    } else if (lines[i].trim() === "") {
      break;
    } else {
      break;
    }
  }

  const beforeBlock = lines.slice(0, firstAllocLine).join("\n");
  const blockTemplate = lines.slice(firstAllocLine, lastAllocLine + 1).join("\n");
  const afterBlock = lines.slice(lastAllocLine + 1).join("\n");

  const renderedBlocks = allocations.map((allocation) =>
    replacePlaceholders(
      blockTemplate,
      buildLookupMap(faculty, allocation),
      validColumns
    )
  );

  const parts: string[] = [];
  if (lines.slice(0, firstAllocLine).length > 0) {
    parts.push(replacePlaceholders(beforeBlock, firstLookup, validColumns));
  }
  parts.push(renderedBlocks.join("\n\n"));
  if (lines.slice(lastAllocLine + 1).length > 0) {
    parts.push(replacePlaceholders(afterBlock, firstLookup, validColumns));
  }
  return parts.join("\n");
}

export function generateEmailDraft(
  faculty: FacultyMember,
  template?: EmailTemplate,
  availableColumns?: string[]
): EmailDraft {
  const email = normalizeFacultyEmail(faculty.email);
  const subjectTemplate = template?.subject ?? DEFAULT_TEMPLATE_SUBJECT;
  const bodyTemplate = template?.body ?? DEFAULT_TEMPLATE_BODY;
  const validColumns = availableColumns
    ? new Set(availableColumns.map(normalizeKey))
    : undefined;

  const firstLookup = buildLookupMap(faculty, faculty.allocations[0]);
  const subject = replacePlaceholders(
    subjectTemplate,
    firstLookup,
    validColumns
  );
  const body = renderBodyWithTemplate(bodyTemplate, faculty, validColumns);

  return {
    email,
    facultyName: faculty.name,
    vceId: faculty.vce_id,
    subject,
    body,
    originalSubject: subject,
    originalBody: body,
    isEdited: false,
    reviewStatus: "unreviewed",
  };
}

export function generateAllEmailDrafts(
  facultyList: FacultyMember[],
  template?: EmailTemplate,
  availableColumns?: string[]
): Record<string, EmailDraft> {
  const drafts: Record<string, EmailDraft> = {};
  for (const faculty of facultyList) {
    const draft = generateEmailDraft(faculty, template, availableColumns);
    drafts[draft.email] = draft;
  }
  return drafts;
}

export function generateExternalEmailDraft(
  faculty: FacultyMember,
  template: EmailTemplate,
  availableColumns?: string[]
): EmailDraft {
  const email = normalizeFacultyEmail(faculty.email);
  const validColumns = availableColumns
    ? new Set(availableColumns.map(normalizeKey))
    : undefined;

  // Build flat lookup from merged faculty.fields (distinct multi-row values joined with ", ").
  const lookup = buildLookupMap(faculty, faculty.allocations[0]);
  if (faculty.fields) {
    for (const [colName, value] of Object.entries(faculty.fields)) {
      const key = normalizeKey(colName);
      if (key === "faculty mail" || key === "faculty email") {
        lookup.set(key, email);
      } else {
        lookup.set(key, value);
      }
    }
  }

  const subject = replacePlaceholders(template.subject, lookup, validColumns);
  const body = replacePlaceholders(template.body, lookup, validColumns);

  return {
    email,
    facultyName: faculty.name,
    vceId: faculty.fields?.College || faculty.vce_id || "",
    subject,
    body,
    originalSubject: subject,
    originalBody: body,
    isEdited: false,
    reviewStatus: "unreviewed",
  };
}

export function generateAllExternalEmailDrafts(
  facultyList: FacultyMember[],
  template: EmailTemplate,
  availableColumns?: string[]
): Record<string, EmailDraft> {
  const drafts: Record<string, EmailDraft> = {};
  for (const faculty of facultyList) {
    const draft = generateExternalEmailDraft(faculty, template, availableColumns);
    drafts[draft.email] = draft;
  }
  return drafts;
}

export function updateEmailDraft(
  draft: EmailDraft,
  updates: { subject?: string; body?: string }
): EmailDraft {
  const subject = updates.subject ?? draft.subject;
  const body = updates.body ?? draft.body;
  const isEdited =
    subject !== draft.originalSubject || body !== draft.originalBody;

  return {
    ...draft,
    subject,
    body,
    isEdited,
    reviewStatus: "unreviewed",
  };
}

export function setDraftReviewStatus(
  draft: EmailDraft,
  reviewStatus: ReviewStatus
): EmailDraft {
  return {
    ...draft,
    reviewStatus,
  };
}

export function resetEmailDraft(draft: EmailDraft): EmailDraft {
  return {
    ...draft,
    subject: draft.originalSubject,
    body: draft.originalBody,
    isEdited: false,
    reviewStatus: "unreviewed",
  };
}
