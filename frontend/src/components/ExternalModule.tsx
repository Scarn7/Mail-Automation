import { useEffect, useMemo, useRef, useState } from "react";
import {
  ApiError,
  getDocumentTemplates,
  sendEmail,
  uploadExternalExcelFile,
} from "../services/api";
import {
  findInvalidPlaceholders,
  generateAllExternalEmailDrafts,
  normalizeFacultyEmail,
  resetEmailDraft,
  setDraftReviewStatus,
  updateEmailDraft,
} from "../services/emailGenerator";
import {
  getEligibleDrafts,
  runSequentialSendQueue,
} from "../services/sendQueue";
import type {
  BulkSendProgress,
  BulkSendSummary,
  CommonField,
  DocumentTemplatesResponse,
  EmailAttachmentSpec,
  EmailDraft,
  EmailStatusResponse,
  LetterType,
  ReviewStatus,
  SendState,
  UploadResponse,
} from "../types/allocation";
import {
  buildFacultyData,
  DocumentGeneration,
  safeFilePart,
} from "./DocumentGeneration";
import { EmailPreview } from "./EmailPreview";
import { FileUpload } from "./FileUpload";

type ExternalTab = "upload" | "editor" | "preview" | "letters";

interface ExternalModuleProps {
  emailStatus: EmailStatusResponse | null;
  emailStatusError: string;
  onRefreshEmailStatus: () => Promise<void>;
}

const DEFAULT_EXT_SUBJECT =
  "Invitation for One-Day Academic Engagement - {{Faculty Name}}";
const DEFAULT_EXT_BODY = [
  "Dear {{Faculty Name}},",
  "",
  "This is to invite you for a one-day academic engagement.",
  "",
  "Regards,",
].join("\n");

const IDLE_BULK_PROGRESS: BulkSendProgress = {
  active: false,
  currentIndex: 0,
  total: 0,
  currentRecipient: "",
  stopRequested: false,
};

function createExternalDraftIds(
  nextDrafts: Record<string, EmailDraft>
): Record<string, string> {
  const ids: Record<string, string> = {};
  const batchToken =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : String(Date.now());
  for (const email of Object.keys(nextDrafts)) {
    // Prefix with "ext:" so Phase 2 IDs never collide with Phase 1 in backend _draft_states.
    ids[email] = `ext:${email}:${batchToken}`;
  }
  return ids;
}

export function ExternalModule({
  emailStatus,
  emailStatusError,
  onRefreshEmailStatus,
}: ExternalModuleProps) {
  const [activeTab, setActiveTab] = useState<ExternalTab>("upload");
  const [uploadResult, setUploadResult] = useState<UploadResponse | null>(null);
  const [subjectTemplate, setSubjectTemplate] =
    useState<string>(DEFAULT_EXT_SUBJECT);
  const [bodyTemplate, setBodyTemplate] = useState<string>(DEFAULT_EXT_BODY);
  const [activeField, setActiveField] = useState<"subject" | "body">("body");
  const [drafts, setDrafts] = useState<Record<string, EmailDraft>>({});
  const [draftIds, setDraftIds] = useState<Record<string, string>>({});
  const [sendStates, setSendStates] = useState<Record<string, SendState>>({});
  const [bulkProgress, setBulkProgress] =
    useState<BulkSendProgress>(IDLE_BULK_PROGRESS);
  const [bulkSummary, setBulkSummary] = useState<BulkSendSummary | null>(null);

  const [defaultDocTemplates, setDefaultDocTemplates] =
    useState<DocumentTemplatesResponse | null>(null);
  const [docTemplates, setDocTemplates] = useState<DocumentTemplatesResponse>({
    requesting_letter: "",
    inviting_letter: "",
    relevance_letter: "",
  });
  const [docTemplatesError, setDocTemplatesError] = useState<string>("");
  const [commonFields, setCommonFields] = useState<CommonField[]>([]);
  const [attachedLetterTypes, setAttachedLetterTypes] = useState<LetterType[]>([
    "inviting_letter",
  ]);

  const subjectInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);
  const inFlightRef = useRef<Set<string>>(new Set());
  const bulkActiveRef = useRef<boolean>(false);
  const stopBulkRef = useRef<boolean>(false);

  useEffect(() => {
    void getDocumentTemplates()
      .then((defaults) => {
        setDefaultDocTemplates(defaults);
        setDocTemplates(defaults);
        setDocTemplatesError("");
      })
      .catch((error) => {
        setDocTemplatesError(
          error instanceof Error
            ? error.message
            : "Could not load default document templates."
        );
      });
  }, []);

  const facultyOrder = useMemo(() => {
    if (!uploadResult) {
      return [];
    }
    return uploadResult.faculty.map((member) =>
      normalizeFacultyEmail(member.email)
    );
  }, [uploadResult]);

  const draftCount = Object.keys(drafts).length;
  const hasDrafts = draftCount > 0;
  const hasEditedDrafts = useMemo(
    () => Object.values(drafts).some((draft) => draft.isEdited),
    [drafts]
  );

  const detectedColumns = uploadResult?.columns ?? [];
  const invalidPlaceholders = useMemo(
    () =>
      detectedColumns.length > 0
        ? findInvalidPlaceholders(subjectTemplate, bodyTemplate, detectedColumns)
        : [],
    [subjectTemplate, bodyTemplate, detectedColumns]
  );

  const insertPlaceholder = (colName: string) => {
    const token = `{{${colName}}}`;
    if (activeField === "subject") {
      const el = subjectInputRef.current;
      const start = el?.selectionStart ?? subjectTemplate.length;
      const end = el?.selectionEnd ?? subjectTemplate.length;
      setSubjectTemplate(
        subjectTemplate.slice(0, start) + token + subjectTemplate.slice(end)
      );
      const nextCursor = start + token.length;
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(nextCursor, nextCursor);
      });
      return;
    }

    const el = bodyTextareaRef.current;
    const start = el?.selectionStart ?? bodyTemplate.length;
    const end = el?.selectionEnd ?? bodyTemplate.length;
    setBodyTemplate(
      bodyTemplate.slice(0, start) + token + bodyTemplate.slice(end)
    );
    const nextCursor = start + token.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handleUploadSuccess = (result: UploadResponse) => {
    stopBulkRef.current = true;
    setUploadResult(result);
    setDrafts({});
    setDraftIds({});
    setSendStates({});
    setBulkProgress(IDLE_BULK_PROGRESS);
    setBulkSummary(null);
    setActiveTab("editor");
  };

  const handleGenerateEmails = () => {
    if (!uploadResult || uploadResult.faculty.length === 0 || bulkActiveRef.current) {
      return;
    }

    if (
      invalidPlaceholders.length > 0 &&
      !window.confirm(
        `These placeholders do not match any detected Excel column and will stay unchanged: ${invalidPlaceholders
          .map((name) => `{{${name}}}`)
          .join(", ")}. Generate emails anyway?`
      )
    ) {
      return;
    }

    const hasSent = Object.values(sendStates).some((s) => s.status === "sent");
    if (
      (hasEditedDrafts || hasSent) &&
      !window.confirm(
        "Regenerating will replace all external drafts and reset session send statuses. Continue?"
      )
    ) {
      return;
    }

    const generated = generateAllExternalEmailDrafts(
      uploadResult.faculty,
      { subject: subjectTemplate, body: bodyTemplate },
      detectedColumns.length > 0 ? detectedColumns : undefined
    );
    setDrafts(generated);
    setDraftIds(createExternalDraftIds(generated));
    setSendStates({});
    setBulkSummary(null);
    setActiveTab("letters");
    void onRefreshEmailStatus();
  };

  const handleUpdateDraft = (
    email: string,
    updates: { subject?: string; body?: string }
  ) => {
    const status = sendStates[email]?.status ?? "ready";
    if (status === "sending" || bulkActiveRef.current) {
      return;
    }
    setDrafts((prev) => {
      const existing = prev[email];
      if (!existing) {
        return prev;
      }
      return { ...prev, [email]: updateEmailDraft(existing, updates) };
    });
  };

  const handleSetReviewStatus = (email: string, reviewStatus: ReviewStatus) => {
    setDrafts((prev) => {
      const existing = prev[email];
      if (!existing) {
        return prev;
      }
      return { ...prev, [email]: setDraftReviewStatus(existing, reviewStatus) };
    });
  };

  const handleResetDraft = (email: string) => {
    const status = sendStates[email]?.status ?? "ready";
    if (status === "sending" || bulkActiveRef.current) {
      return;
    }
    setDrafts((prev) => {
      const existing = prev[email];
      if (!existing) {
        return prev;
      }
      return { ...prev, [email]: resetEmailDraft(existing) };
    });
  };

  const handleVerifyAllDrafts = () => {
    setDrafts((prev) => {
      const next: Record<string, EmailDraft> = {};
      for (const [email, draft] of Object.entries(prev)) {
        next[email] = setDraftReviewStatus(draft, "reviewed");
      }
      return next;
    });
  };

  const buildAttachmentsForEmail = (email: string): EmailAttachmentSpec[] => {
    const member = uploadResult?.faculty.find(
      (f) => normalizeFacultyEmail(f.email) === email
    );
    if (!member || attachedLetterTypes.length === 0) {
      return [];
    }
    const data = buildFacultyData(member, commonFields);
    return attachedLetterTypes
      .filter((type) => docTemplates[type]?.trim())
      .map((type) => ({
        filename: `${safeFilePart(type)}_${safeFilePart(member.name)}.docx`,
        template_text: docTemplates[type],
        data,
      }));
  };

  const attachmentNames = useMemo(() => {
    const map: Record<string, string[]> = {};
    for (const member of uploadResult?.faculty ?? []) {
      const email = normalizeFacultyEmail(member.email);
      map[email] = attachedLetterTypes
        .filter((type) => docTemplates[type]?.trim())
        .map((type) => `${safeFilePart(type)}_${safeFilePart(member.name)}.docx`);
    }
    return map;
  }, [uploadResult?.faculty, attachedLetterTypes, docTemplates]);

  const handleToggleAttachment = (type: LetterType) => {
    setAttachedLetterTypes((prev) =>
      prev.includes(type) ? prev.filter((item) => item !== type) : [...prev, type]
    );
  };

  const deliverDraft = async (draft: EmailDraft): Promise<void> => {
    const draftId = draftIds[draft.email] ?? `ext:${draft.email}`;
    const attachments = buildAttachmentsForEmail(draft.email);
    const response = await sendEmail({
      draft_id: draftId,
      to: draft.email,
      subject: draft.subject,
      body: draft.body,
      ...(attachments.length > 0 ? { attachments } : {}),
    });
    if (response.status !== "sent") {
      throw new Error(response.message || "Failed to send email.");
    }
  };

  const handleSendSingleDraft = async (email: string) => {
    const draft = drafts[email];
    if (!draft || !emailStatus?.configured) {
      return;
    }
    const currentStatus = sendStates[email]?.status ?? "ready";
    if (
      bulkActiveRef.current ||
      inFlightRef.current.has(email) ||
      currentStatus === "sending" ||
      currentStatus === "sent"
    ) {
      return;
    }

    inFlightRef.current.add(email);
    setBulkSummary(null);
    setSendStates((prev) => ({ ...prev, [email]: { status: "sending" } }));

    try {
      await deliverDraft(draft);
      setSendStates((prev) => ({ ...prev, [email]: { status: "sent" } }));
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setSendStates((prev) => ({
          ...prev,
          [email]: { status: "sent", error: error.message },
        }));
        return;
      }
      const message =
        error instanceof Error ? error.message : "Failed to send email.";
      setSendStates((prev) => ({
        ...prev,
        [email]: { status: "failed", error: message },
      }));
    } finally {
      inFlightRef.current.delete(email);
    }
  };

  const handleSendAllDrafts = async () => {
    if (
      !emailStatus?.configured ||
      bulkActiveRef.current ||
      inFlightRef.current.size > 0
    ) {
      return;
    }

    const orderedDrafts = facultyOrder
      .map((email) => drafts[email])
      .filter((draft): draft is EmailDraft => Boolean(draft));
    const queue = getEligibleDrafts(orderedDrafts, sendStates);
    if (queue.length === 0) {
      return;
    }

    bulkActiveRef.current = true;
    stopBulkRef.current = false;
    setBulkSummary(null);
    setBulkProgress({
      active: true,
      currentIndex: 0,
      total: queue.length,
      currentRecipient: queue[0].email,
      stopRequested: false,
    });

    try {
      const summary = await runSequentialSendQueue({
        queue,
        shouldStop: () => stopBulkRef.current,
        sendOne: async (draft) => {
          inFlightRef.current.add(draft.email);
          try {
            await deliverDraft(draft);
          } finally {
            inFlightRef.current.delete(draft.email);
          }
        },
        onStartItem: (draft, index, total) => {
          setBulkProgress({
            active: true,
            currentIndex: index + 1,
            total,
            currentRecipient: draft.email,
            stopRequested: stopBulkRef.current,
          });
          setSendStates((prev) => ({
            ...prev,
            [draft.email]: { status: "sending" },
          }));
        },
        onItemSuccess: (draft) => {
          setSendStates((prev) => ({
            ...prev,
            [draft.email]: { status: "sent" },
          }));
        },
        onItemFailure: (draft, errorMessage) => {
          setSendStates((prev) => ({
            ...prev,
            [draft.email]: { status: "failed", error: errorMessage },
          }));
        },
      });
      setBulkSummary(summary);
    } finally {
      bulkActiveRef.current = false;
      stopBulkRef.current = false;
      setBulkProgress(IDLE_BULK_PROGRESS);
    }
  };

  const handleStopBulkSend = () => {
    stopBulkRef.current = true;
    setBulkProgress((prev) =>
      prev.active ? { ...prev, stopRequested: true } : prev
    );
  };

  return (
    <div className="dashboard-view">
      <nav className="sub-nav" aria-label="External Faculty Communication steps">
        <button
          type="button"
          className={`nav-tab${activeTab === "upload" ? " nav-tab-active" : ""}`}
          onClick={() => setActiveTab("upload")}
        >
          1. Upload
        </button>
        <button
          type="button"
          className={`nav-tab${activeTab === "editor" ? " nav-tab-active" : ""}`}
          onClick={() => setActiveTab("editor")}
          disabled={!uploadResult}
        >
          2. Email Editor
        </button>
        <button
          type="button"
          className={`nav-tab${activeTab === "letters" ? " nav-tab-active" : ""}`}
          onClick={() => setActiveTab("letters")}
          disabled={!uploadResult}
        >
          3. Letters
        </button>
        <button
          type="button"
          className={`nav-tab${activeTab === "preview" ? " nav-tab-active" : ""}`}
          onClick={() => setActiveTab("preview")}
          disabled={!hasDrafts}
        >
          4. Preview &amp; Send{hasDrafts ? ` (${draftCount})` : ""}
        </button>
      </nav>

      {activeTab === "upload" ? (
        <FileUpload
          uploadFn={uploadExternalExcelFile}
          title="Upload External Faculty Sheet"
          description="Choose an external faculty workbook (.xlsx, max 5 MB)."
          onUploadSuccess={handleUploadSuccess}
          hasEditedDrafts={hasEditedDrafts}
          currentFilename={uploadResult?.filename ?? null}
        />
      ) : null}

      {activeTab === "editor" && uploadResult ? (
        <div className="dashboard-view">
          <section className="panel">
            <div className="section-header">
              <div>
                <h2 className="section-title">Summary</h2>
                <p className="section-subtitle mono">{uploadResult.filename}</p>
              </div>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleGenerateEmails}
                disabled={uploadResult.faculty.length === 0}
              >
                {hasDrafts ? "Regenerate Emails" : "Generate Emails"}
              </button>
            </div>

            <dl className="metrics-strip">
              <div className="metric-item">
                <dt className="metric-label">Total Faculty</dt>
                <dd className="metric-value tabular-nums">
                  {uploadResult.summary.faculty_count}
                </dd>
              </div>
              <div className="metric-item">
                <dt className="metric-label">Rows Read</dt>
                <dd className="metric-value tabular-nums">
                  {uploadResult.summary.rows_read}
                </dd>
              </div>
              <div className="metric-item">
                <dt className="metric-label">Valid Rows</dt>
                <dd className="metric-value tabular-nums text-success">
                  {uploadResult.summary.valid_rows}
                </dd>
              </div>
              <div className="metric-item">
                <dt className="metric-label">Invalid Rows</dt>
                <dd
                  className={`metric-value tabular-nums${
                    uploadResult.summary.invalid_rows > 0 ? " text-error" : ""
                  }`}
                >
                  {uploadResult.summary.invalid_rows}
                </dd>
              </div>
              <div className="metric-item">
                <dt className="metric-label">Warnings</dt>
                <dd
                  className={`metric-value tabular-nums${
                    uploadResult.summary.warning_count > 0 ? " text-warning" : ""
                  }`}
                >
                  {uploadResult.summary.warning_count}
                </dd>
              </div>
            </dl>
          </section>

          <section className="panel">
            <div className="section-header">
              <div>
                <h3 className="panel-title">Email Editor</h3>
                <p className="section-subtitle">
                  Click a field to insert it at the cursor.
                </p>
              </div>
            </div>

            <div className="field-buttons" aria-label="Available Excel fields">
              {detectedColumns.map((col) => (
                <button
                  key={col}
                  type="button"
                  className="field-chip"
                  title={`Insert {{${col}}}`}
                  onClick={() => insertPlaceholder(col)}
                >
                  {col}
                </button>
              ))}
            </div>

            <div className="draft-form">
              <div className="form-field">
                <label className="form-label" htmlFor="ext-email-subject">
                  Email Subject
                </label>
                <input
                  ref={subjectInputRef}
                  id="ext-email-subject"
                  type="text"
                  className="form-input"
                  value={subjectTemplate}
                  onFocus={() => setActiveField("subject")}
                  onChange={(event) => setSubjectTemplate(event.target.value)}
                />
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="ext-email-body">
                  Email Body
                </label>
                <textarea
                  ref={bodyTextareaRef}
                  id="ext-email-body"
                  className="form-textarea"
                  rows={10}
                  value={bodyTemplate}
                  onFocus={() => setActiveField("body")}
                  onChange={(event) => setBodyTemplate(event.target.value)}
                />
              </div>
            </div>

            {invalidPlaceholders.length > 0 ? (
              <div className="notice notice-warning" role="alert">
                Unknown placeholders (do not match any detected Excel column):{" "}
                <span className="mono">
                  {invalidPlaceholders.map((p) => `{{${p}}}`).join(", ")}
                </span>
              </div>
            ) : null}
          </section>

          <section className="panel">
            <h3 className="panel-title">External Faculty Records</h3>
            {uploadResult.faculty.length === 0 ? (
              <div className="empty-state">
                No valid faculty rows found in this workbook.
              </div>
            ) : (
              <div className="table-wrap" style={{ marginTop: "12px" }}>
                <table className="data-table">
                  <thead>
                    <tr>
                      {detectedColumns.map((col) => (
                        <th key={col} scope="col">
                          {col}
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {uploadResult.faculty.map((member) => (
                      <tr key={member.email}>
                        {detectedColumns.map((col) => (
                          <td key={col}>{member.fields?.[col] ?? ""}</td>
                        ))}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>

          <div className="issues-grid">
            <section className="panel">
              <h3 className="panel-title">
                Validation Errors ({uploadResult.invalid_rows.length})
              </h3>
              {uploadResult.invalid_rows.length === 0 ? (
                <div className="empty-state">No validation errors.</div>
              ) : (
                <ul className="issue-list">
                  {uploadResult.invalid_rows.map((item) => (
                    <li key={item.row_number} className="issue-item issue-error">
                      <div className="issue-header">
                        <span className="badge badge-error">
                          Row {item.row_number}
                        </span>
                        <span className="issue-errors">
                          {item.errors.join(" ")}
                        </span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
            <section className="panel">
              <h3 className="panel-title">
                Warnings ({uploadResult.warnings.length})
              </h3>
              {uploadResult.warnings.length === 0 ? (
                <div className="empty-state">No warnings.</div>
              ) : (
                <ul className="issue-list">
                  {uploadResult.warnings.map((w, idx) => (
                    <li
                      key={`${w.row_number}-${idx}`}
                      className="issue-item issue-warning"
                    >
                      <div className="issue-header">
                        <span className="badge badge-warning">
                          Row {w.row_number}
                        </span>
                        <span>{w.message}</span>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </section>
          </div>
        </div>
      ) : null}

      {activeTab === "preview" && hasDrafts ? (
        <EmailPreview
          drafts={drafts}
          facultyOrder={facultyOrder}
          sendStates={sendStates}
          emailStatus={emailStatus}
          emailStatusError={emailStatusError}
          bulkProgress={bulkProgress}
          bulkSummary={bulkSummary}
          onUpdateDraft={handleUpdateDraft}
          onSetReviewStatus={handleSetReviewStatus}
          onResetDraft={handleResetDraft}
          onVerifyAll={handleVerifyAllDrafts}
          onRegenerateAll={handleGenerateEmails}
          onSendDraft={handleSendSingleDraft}
          onSendAll={handleSendAllDrafts}
          onStopBulkSend={handleStopBulkSend}
          attachmentNames={attachmentNames}
        />
      ) : null}

      {activeTab === "letters" ? (
        <DocumentGeneration
          result={uploadResult}
          defaultTemplates={defaultDocTemplates}
          templates={docTemplates}
          templatesError={docTemplatesError}
          onTemplateChange={(type: LetterType, text: string) =>
            setDocTemplates((prev) => ({ ...prev, [type]: text }))
          }
          onResetTemplate={(type: LetterType) => {
            if (!defaultDocTemplates) {
              return;
            }
            setDocTemplates((prev) => ({
              ...prev,
              [type]: defaultDocTemplates[type],
            }));
          }}
          commonFields={commonFields}
          onCommonFieldsChange={setCommonFields}
          attachedLetterTypes={attachedLetterTypes}
          onToggleAttachment={handleToggleAttachment}
          onContinueToSend={() => setActiveTab("preview")}
          canContinueToSend={hasDrafts}
        />
      ) : null}
    </div>
  );
}
