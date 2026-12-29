import { useEffect, useMemo, useRef, useState } from "react";
import { EmailPreview } from "./components/EmailPreview";
import { ExternalModule } from "./components/ExternalModule";
import { FileUpload } from "./components/FileUpload";
import { ResultsDashboard } from "./components/ResultsDashboard";
import {
  ApiError,
  getEmailStatus,
  saveEmailConfig,
  sendEmail,
} from "./services/api";
import {
  DEFAULT_TEMPLATE_BODY,
  DEFAULT_TEMPLATE_SUBJECT,
  findInvalidPlaceholders,
  generateAllEmailDrafts,
  normalizeFacultyEmail,
  resetEmailDraft,
  setDraftReviewStatus,
  updateEmailDraft,
} from "./services/emailGenerator";
import {
  getEligibleDrafts,
  runSequentialSendQueue,
} from "./services/sendQueue";
import type {
  BulkSendProgress,
  BulkSendSummary,
  EmailDraft,
  EmailStatusResponse,
  ReviewStatus,
  SendState,
  UploadResponse,
} from "./types/allocation";

type AppModule = "internal" | "external";
type ViewTab = "upload" | "results" | "emails";

const IDLE_BULK_PROGRESS: BulkSendProgress = {
  active: false,
  currentIndex: 0,
  total: 0,
  currentRecipient: "",
  stopRequested: false,
};

function createDraftIds(
  nextDrafts: Record<string, EmailDraft>
): Record<string, string> {
  const ids: Record<string, string> = {};
  const batchToken =
    typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
      ? crypto.randomUUID().slice(0, 8)
      : String(Date.now());
  for (const email of Object.keys(nextDrafts)) {
    ids[email] = `${email}:${batchToken}`;
  }
  return ids;
}

export function App() {
  const [activeModule, setActiveModule] = useState<AppModule>("internal");
  const [activeTab, setActiveTab] = useState<ViewTab>("upload");
  const [uploadResult, setUploadResult] = useState<UploadResponse | null>(null);
  // All drafts, edits, and send statuses live in temporary React state only.
  // No database, localStorage, sessionStorage, or sent-email history is used.
  const [drafts, setDrafts] = useState<Record<string, EmailDraft>>({});
  const [draftIds, setDraftIds] = useState<Record<string, string>>({});
  const [sendStates, setSendStates] = useState<Record<string, SendState>>({});
  const [emailStatus, setEmailStatus] = useState<EmailStatusResponse | null>(
    null
  );
  const [emailStatusError, setEmailStatusError] = useState<string>("");
  const [showSenderDialog, setShowSenderDialog] = useState<boolean>(false);
  const [senderEmailInput, setSenderEmailInput] = useState<string>("");
  const [senderPasswordInput, setSenderPasswordInput] = useState<string>("");
  const [senderNameInput, setSenderNameInput] = useState<string>(
    "Controller of Examinations"
  );
  const [smtpHostInput, setSmtpHostInput] = useState<string>("smtp.gmail.com");
  const [smtpPortInput, setSmtpPortInput] = useState<string>("587");
  const [smtpSecurityInput, setSmtpSecurityInput] = useState<
    "starttls" | "ssl"
  >("starttls");
  const [senderSaving, setSenderSaving] = useState<boolean>(false);
  const [senderSaveError, setSenderSaveError] = useState<string>("");
  const [bulkProgress, setBulkProgress] =
    useState<BulkSendProgress>(IDLE_BULK_PROGRESS);
  const [bulkSummary, setBulkSummary] = useState<BulkSendSummary | null>(null);
  const [subjectTemplate, setSubjectTemplate] = useState<string>(
    DEFAULT_TEMPLATE_SUBJECT
  );
  const [bodyTemplate, setBodyTemplate] = useState<string>(
    DEFAULT_TEMPLATE_BODY
  );

  const inFlightRef = useRef<Set<string>>(new Set());
  const bulkActiveRef = useRef<boolean>(false);
  const stopBulkRef = useRef<boolean>(false);

  const refreshEmailStatus = async () => {
    try {
      const status = await getEmailStatus();
      setEmailStatus(status);
      setEmailStatusError("");
    } catch (error) {
      setEmailStatus(null);
      setEmailStatusError(
        error instanceof Error
          ? error.message
          : "Could not check SMTP configuration status."
      );
    }
  };

  useEffect(() => {
    void refreshEmailStatus();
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

  const handleUploadSuccess = (result: UploadResponse) => {
    stopBulkRef.current = true;
    setUploadResult(result);
    setDrafts({});
    setDraftIds({});
    setSendStates({});
    setBulkProgress(IDLE_BULK_PROGRESS);
    setBulkSummary(null);
    setActiveTab("results");
  };

  const handleGenerateDrafts = () => {
    if (!uploadResult || uploadResult.faculty.length === 0) {
      return;
    }

    if (bulkActiveRef.current) {
      return;
    }

    const hasSent = Object.values(sendStates).some(
      (state) => state.status === "sent"
    );

    if (
      (hasEditedDrafts || hasSent) &&
      !window.confirm(
        "Regenerating will replace all drafts with freshly generated content and reset session send statuses. Continue?"
      )
    ) {
      return;
    }

    const detectedColumns = uploadResult.columns ?? [];
    const invalidPlaceholders =
      detectedColumns.length > 0
        ? findInvalidPlaceholders(subjectTemplate, bodyTemplate, detectedColumns)
        : [];

    if (
      invalidPlaceholders.length > 0 &&
      !window.confirm(
        `These placeholders do not match any detected Excel column and will stay unchanged: ${invalidPlaceholders
          .map((name) => `{{${name}}}`)
          .join(", ")}. Generate drafts anyway?`
      )
    ) {
      return;
    }

    const generated = generateAllEmailDrafts(
      uploadResult.faculty,
      { subject: subjectTemplate, body: bodyTemplate },
      detectedColumns.length > 0 ? detectedColumns : undefined
    );
    setDrafts(generated);
    setDraftIds(createDraftIds(generated));
    setSendStates({});
    setBulkSummary(null);
    setActiveTab("emails");
    void refreshEmailStatus();
  };

  const handleUpdateDraft = (
    email: string,
    updates: { subject?: string; body?: string }
  ) => {
    const status = sendStates[email]?.status ?? "ready";
    if (status === "sending" || bulkActiveRef.current) {
      return;
    }
    // Editing a draft after it is Sent does NOT trigger resending.
    setDrafts((prev) => {
      const existing = prev[email];
      if (!existing) {
        return prev;
      }
      return {
        ...prev,
        [email]: updateEmailDraft(existing, updates),
      };
    });
  };

  const handleSetReviewStatus = (email: string, reviewStatus: ReviewStatus) => {
    setDrafts((prev) => {
      const existing = prev[email];
      if (!existing) {
        return prev;
      }
      return {
        ...prev,
        [email]: setDraftReviewStatus(existing, reviewStatus),
      };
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
      return {
        ...prev,
        [email]: resetEmailDraft(existing),
      };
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

  const deliverDraft = async (draft: EmailDraft): Promise<void> => {
    const draftId = draftIds[draft.email] ?? draft.email;
    const response = await sendEmail({
      draft_id: draftId,
      to: draft.email,
      subject: draft.subject,
      body: draft.body,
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
    setSendStates((prev) => ({
      ...prev,
      [email]: { status: "sending" },
    }));

    try {
      await deliverDraft(draft);
      setSendStates((prev) => ({
        ...prev,
        [email]: { status: "sent" },
      }));
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        setSendStates((prev) => ({
          ...prev,
          [email]: {
            status: "sent",
            error: error.message,
          },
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

  const openSenderDialog = () => {
    setSenderEmailInput(emailStatus?.sender_email ?? "");
    setSenderPasswordInput("");
    setSenderSaveError("");
    setShowSenderDialog(true);
  };

  const handleSaveSenderConfig = async () => {
    if (senderSaving) {
      return;
    }
    setSenderSaving(true);
    setSenderSaveError("");
    try {
      const updated = await saveEmailConfig({
        sender_email: senderEmailInput,
        password: senderPasswordInput,
        sender_name: senderNameInput,
        host: smtpHostInput,
        port: Number(smtpPortInput),
        security: smtpSecurityInput,
      });
      setEmailStatus(updated);
      setEmailStatusError("");
      // Clear password from memory immediately after saving to backend/.env.
      setSenderPasswordInput("");
      setShowSenderDialog(false);
    } catch (error) {
      setSenderSaveError(
        error instanceof Error ? error.message : "Failed to save sender config."
      );
    } finally {
      setSenderSaving(false);
    }
  };

  const handleStopBulkSend = () => {
    stopBulkRef.current = true;
    setBulkProgress((prev) =>
      prev.active ? { ...prev, stopRequested: true } : prev
    );
  };

  return (
    <div className="app-shell">
      <header className="app-header">
        <div className="app-header-inner">
          <div className="brand-block">
            <h1 className="app-title">Faculty Mail Automation</h1>
          </div>

          <div className="header-actions">
            <nav className="module-nav" aria-label="Application modules">
              <button
                type="button"
                className={`module-tab${activeModule === "internal" ? " module-tab-active" : ""}`}
                onClick={() => setActiveModule("internal")}
                aria-current={activeModule === "internal" ? "page" : undefined}
              >
                Internal Evaluation
              </button>
              <button
                type="button"
                className={`module-tab${activeModule === "external" ? " module-tab-active" : ""}`}
                onClick={() => setActiveModule("external")}
                aria-current={activeModule === "external" ? "page" : undefined}
              >
                External Communication
              </button>
            </nav>
            <button
              type="button"
              className="module-tab"
              style={{
                border: "1px solid rgba(255,255,255,0.28)",
                background: "rgba(255,255,255,0.08)",
              }}
              onClick={openSenderDialog}
              title={
                emailStatus?.sender_email
                  ? `Sender: ${emailStatus.sender_email}`
                  : "Configure sender email"
              }
            >
              Sender Setup
            </button>
          </div>
        </div>
      </header>

      <main className="app-main">
        <div hidden={activeModule !== "internal"} className="dashboard-view">
          <nav className="sub-nav" aria-label="Internal Evaluation steps">
            <button
              type="button"
              className={`nav-tab${activeTab === "upload" ? " nav-tab-active" : ""}`}
              onClick={() => setActiveTab("upload")}
              aria-current={activeTab === "upload" ? "page" : undefined}
            >
              1. Upload
            </button>
            <button
              type="button"
              className={`nav-tab${activeTab === "results" ? " nav-tab-active" : ""}`}
              onClick={() => setActiveTab("results")}
              disabled={!uploadResult}
              aria-current={activeTab === "results" ? "page" : undefined}
            >
              2. Results
            </button>
            <button
              type="button"
              className={`nav-tab${activeTab === "emails" ? " nav-tab-active" : ""}`}
              onClick={() => setActiveTab("emails")}
              disabled={!hasDrafts}
              aria-current={activeTab === "emails" ? "page" : undefined}
            >
              3. Email Drafts
              {hasDrafts ? ` (${draftCount})` : ""}
            </button>
          </nav>

          {activeTab === "upload" ? (
            <FileUpload
              onUploadSuccess={handleUploadSuccess}
              hasEditedDrafts={hasEditedDrafts}
              currentFilename={uploadResult?.filename ?? null}
            />
          ) : null}

          {activeTab === "results" && uploadResult ? (
            <ResultsDashboard
              result={uploadResult}
              hasDrafts={hasDrafts}
              subjectTemplate={subjectTemplate}
              bodyTemplate={bodyTemplate}
              onSubjectTemplateChange={setSubjectTemplate}
              onBodyTemplateChange={setBodyTemplate}
              onResetTemplate={() => {
                setSubjectTemplate(DEFAULT_TEMPLATE_SUBJECT);
                setBodyTemplate(DEFAULT_TEMPLATE_BODY);
              }}
              onGenerateDrafts={handleGenerateDrafts}
              onViewDrafts={() => setActiveTab("emails")}
            />
          ) : null}

          {activeTab === "emails" && hasDrafts ? (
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
              onRegenerateAll={handleGenerateDrafts}
              onSendDraft={handleSendSingleDraft}
              onSendAll={handleSendAllDrafts}
              onStopBulkSend={handleStopBulkSend}
            />
          ) : null}
        </div>

        <div hidden={activeModule !== "external"}>
          <ExternalModule
            emailStatus={emailStatus}
            emailStatusError={emailStatusError}
            onRefreshEmailStatus={refreshEmailStatus}
          />
        </div>
      </main>

      {showSenderDialog ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="sender-setup-title"
        >
          <div className="modal-dialog" style={{ maxWidth: "460px" }}>
            <h3 id="sender-setup-title" className="panel-title">
              Sender Email Setup
            </h3>
            <p className="section-subtitle">
              Saves to <span className="mono">backend/.env</span> on this PC
              only. Password is never returned or logged.
            </p>

            <div className="draft-form" style={{ marginTop: "4px" }}>
              <div className="form-field">
                <label className="form-label" htmlFor="cfg-sender-email">
                  Sender Email
                </label>
                <input
                  id="cfg-sender-email"
                  type="email"
                  className="form-input"
                  placeholder="example@gmail.com"
                  value={senderEmailInput}
                  onChange={(e) => setSenderEmailInput(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="cfg-password">
                  App Password / SMTP Password
                </label>
                <input
                  id="cfg-password"
                  type="password"
                  className="form-input"
                  placeholder="16-char app password"
                  autoComplete="new-password"
                  value={senderPasswordInput}
                  onChange={(e) => setSenderPasswordInput(e.target.value)}
                />
              </div>

              <div className="form-field">
                <label className="form-label" htmlFor="cfg-sender-name">
                  Sender Name
                </label>
                <input
                  id="cfg-sender-name"
                  type="text"
                  className="form-input"
                  value={senderNameInput}
                  onChange={(e) => setSenderNameInput(e.target.value)}
                />
              </div>

              <div style={{ display: "grid", gridTemplateColumns: "1fr 84px 104px", gap: "8px" }}>
                <div className="form-field">
                  <label className="form-label" htmlFor="cfg-host">
                    SMTP Host
                  </label>
                  <input
                    id="cfg-host"
                    type="text"
                    className="form-input"
                    value={smtpHostInput}
                    onChange={(e) => setSmtpHostInput(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="cfg-port">
                    Port
                  </label>
                  <input
                    id="cfg-port"
                    type="number"
                    className="form-input"
                    value={smtpPortInput}
                    onChange={(e) => setSmtpPortInput(e.target.value)}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label" htmlFor="cfg-security">
                    Security
                  </label>
                  <select
                    id="cfg-security"
                    className="form-input"
                    value={smtpSecurityInput}
                    onChange={(e) =>
                      setSmtpSecurityInput(e.target.value as "starttls" | "ssl")
                    }
                  >
                    <option value="starttls">starttls</option>
                    <option value="ssl">ssl</option>
                  </select>
                </div>
              </div>
            </div>

            {senderSaveError ? (
              <div className="notice notice-error" role="alert">
                {senderSaveError}
              </div>
            ) : null}

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => {
                  setSenderPasswordInput("");
                  setShowSenderDialog(false);
                }}
                disabled={senderSaving}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => void handleSaveSenderConfig()}
                disabled={
                  senderSaving ||
                  !senderEmailInput.trim() ||
                  !senderPasswordInput.trim()
                }
              >
                {senderSaving ? "Saving..." : "Save"}
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export default App;
