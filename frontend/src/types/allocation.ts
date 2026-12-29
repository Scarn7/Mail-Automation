export interface Allocation {
  row_number: number;
  exam_type: string;
  theory_supply: string;
  sem: string;
  subject_code: string;
  subject_name: string;
  total: number;
  pending: number;
  alloc_date: string;
  last_date: string;
  fields?: Record<string, string>;
}

export interface FacultyMember {
  email: string;
  name: string;
  vce_id: string;
  total_scripts: number;
  pending_scripts: number;
  allocations: Allocation[];
  fields?: Record<string, string>;
}

export interface UploadSummary {
  rows_read: number;
  valid_rows: number;
  invalid_rows: number;
  faculty_count: number;
  warning_count: number;
}

export interface InvalidRow {
  row_number: number;
  errors: string[];
  raw: Record<string, unknown>;
}

export interface WarningItem {
  row_number: number;
  message: string;
}

export interface UploadResponse {
  success: boolean;
  filename: string;
  columns?: string[];
  summary: UploadSummary;
  faculty: FacultyMember[];
  invalid_rows: InvalidRow[];
  warnings: WarningItem[];
}

export type ReviewStatus = "unreviewed" | "reviewed";

export interface EmailDraft {
  email: string;
  facultyName: string;
  vceId: string;
  subject: string;
  body: string;
  originalSubject: string;
  originalBody: string;
  isEdited: boolean;
  reviewStatus: ReviewStatus;
}

export type SendStatus = "ready" | "sending" | "sent" | "failed";

export interface SendState {
  status: SendStatus;
  error?: string;
}

export interface EmailStatusResponse {
  configured: boolean;
  sender_email: string;
  auth_method: string;
}

export interface SendEmailResponse {
  draft_id: string;
  status: "sent" | "failed";
  message: string;
}

export interface BulkSendProgress {
  active: boolean;
  currentIndex: number;
  total: number;
  currentRecipient: string;
  stopRequested: boolean;
}

export interface BulkSendSummary {
  sent: number;
  failed: number;
  stoppedRemaining: number;
}

export type LetterType =
  | "requesting_letter"
  | "inviting_letter"
  | "relevance_letter";

export interface DocumentTemplatesResponse {
  requesting_letter: string;
  inviting_letter: string;
  relevance_letter: string;
}

export interface EmailAttachmentSpec {
  filename: string;
  template_text: string;
  data: Record<string, string>;
}

export interface RenderDocumentResponse {
  text: string;
  missing: string[];
}

export interface CommonField {
  id: string;
  name: string;
  value: string;
}
