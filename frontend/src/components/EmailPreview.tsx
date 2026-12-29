import { useState } from "react";
import { getEligibleDrafts } from "../services/sendQueue";
import type {
  BulkSendProgress,
  BulkSendSummary,
  EmailDraft,
  EmailStatusResponse,
  ReviewStatus,
  SendState,
  SendStatus,
} from "../types/allocation";

interface EmailPreviewProps {
  drafts: Record<string, EmailDraft>;
  facultyOrder: string[];
  sendStates: Record<string, SendState>;
  emailStatus: EmailStatusResponse | null;
  emailStatusError: string;
  bulkProgress: BulkSendProgress;
  bulkSummary: BulkSendSummary | null;
  onUpdateDraft: (
    email: string,
    updates: { subject?: string; body?: string }
  ) => void;
  onSetReviewStatus: (email: string, reviewStatus: ReviewStatus) => void;
  onResetDraft: (email: string) => void;
  onVerifyAll: () => void;
  onRegenerateAll: () => void;
  onSendDraft: (email: string) => Promise<void>;
  onSendAll: () => Promise<void>;
  onStopBulkSend: () => void;
  attachmentNames?: Record<string, string[]>;
}

type PendingConfirm =
  | { mode: "single"; draft: EmailDraft }
  | { mode: "all"; drafts: EmailDraft[] };

function getSendBadgeMeta(status: SendStatus): {
  label: string;
  className: string;
} {
  switch (status) {
    case "sending":
      return { label: "Sending", className: "badge-warning" };
    case "sent":
      return { label: "Sent", className: "badge-success" };
    case "failed":
      return { label: "Failed", className: "badge-error" };
    default:
      return { label: "Ready", className: "badge-neutral" };
  }
}

export function EmailPreview({
  drafts,
  facultyOrder,
  sendStates,
  emailStatus,
  emailStatusError,
  bulkProgress,
  bulkSummary,
  onUpdateDraft,
  onSetReviewStatus,
  onResetDraft,
  onVerifyAll,
  onRegenerateAll,
  onSendDraft,
  onSendAll,
  onStopBulkSend,
  attachmentNames,
}: EmailPreviewProps) {
  const [selectedEmail, setSelectedEmail] = useState<string>(
    facultyOrder[0] ?? ""
  );
  const [isBulkMode, setIsBulkMode] = useState<boolean>(false);
  const [isEditing, setIsEditing] = useState<boolean>(false);
  const [pendingConfirm, setPendingConfirm] = useState<PendingConfirm | null>(
    null
  );

  const orderedDrafts = facultyOrder
    .map((email) => drafts[email])
    .filter((draft): draft is EmailDraft => Boolean(draft));

  const activeIndex = Math.max(
    0,
    orderedDrafts.findIndex((draft) => draft.email === selectedEmail)
  );
  const activeDraft = orderedDrafts[activeIndex] ?? null;

  const eligibleDrafts = getEligibleDrafts(orderedDrafts, sendStates);
  const sentCount = orderedDrafts.filter(
    (d) => sendStates[d.email]?.status === "sent"
  ).length;
  const failedCount = orderedDrafts.filter(
    (d) => sendStates[d.email]?.status === "failed"
  ).length;
  const editedCount = orderedDrafts.filter((d) => d.isEdited).length;
  const reviewedCount = orderedDrafts.filter(
    (d) => d.reviewStatus === "reviewed"
  ).length;
  const unreviewedCount = orderedDrafts.length - reviewedCount;
  const allVerified = orderedDrafts.length > 0 && unreviewedCount === 0;
  const anySending =
    bulkProgress.active ||
    orderedDrafts.some((d) => sendStates[d.email]?.status === "sending");
  const smtpConfigured = Boolean(emailStatus?.configured);

  const handleSelectDraft = (email: string, editMode = false) => {
    setSelectedEmail(email);
    setIsBulkMode(false);
    setIsEditing(editMode);
  };

  const handlePrev = () => {
    if (activeIndex > 0) {
      setSelectedEmail(orderedDrafts[activeIndex - 1].email);
      setIsEditing(false);
    }
  };

  const handleNext = () => {
    if (activeIndex < orderedDrafts.length - 1) {
      setSelectedEmail(orderedDrafts[activeIndex + 1].email);
      setIsEditing(false);
    }
  };

  const handleConfirmSend = () => {
    if (!pendingConfirm || anySending || !smtpConfigured) {
      return;
    }
    const target = pendingConfirm;
    setPendingConfirm(null);
    setIsEditing(false);

    if (target.mode === "single") {
      void onSendDraft(target.draft.email);
      return;
    }

    void onSendAll();
  };

  if (orderedDrafts.length === 0) {
    return (
      <section className="panel">
        <div className="empty-state">
          No email drafts are currently available. Upload a valid workbook and
          generate drafts from the Results tab.
        </div>
      </section>
    );
  }

  const activeSendState: SendState = activeDraft
    ? (sendStates[activeDraft.email] ?? { status: "ready" })
    : { status: "ready" };
  const activeSendBadge = getSendBadgeMeta(activeSendState.status);
  const activeSendDisabled =
    !smtpConfigured ||
    anySending ||
    activeSendState.status === "sending" ||
    activeSendState.status === "sent" ||
    !activeDraft?.subject.trim() ||
    !activeDraft?.body.trim();
  const activeEditLocked =
    bulkProgress.active || activeSendState.status === "sending";

  return (
    <div className="email-view">
      <div className="notice notice-neutral" role="note">
        Sent means accepted by the mail server — inbox delivery is not guaranteed.
      </div>

      {!smtpConfigured ? (
        <div className="notice notice-warning" role="alert">
          {emailStatusError
            ? `SMTP unavailable: ${emailStatusError}`
            : "Configure SMTP in backend/.env and restart the backend to enable sending."}
        </div>
      ) : null}

      <section className="panel toolbar-panel">
        <div className="email-toolbar">
          <div className="toolbar-stats tabular-nums">
            <span>
              <strong>{orderedDrafts.length}</strong> drafts
            </span>
            <span className="stat-sep">/</span>
            <span>
              <strong>{editedCount}</strong> edited
            </span>
            <span className="stat-sep">/</span>
            <span>
              <strong>{reviewedCount}</strong> verified
            </span>
            <span className="stat-sep">/</span>
            <span>
              <strong>{sentCount}</strong> sent
            </span>
            {failedCount > 0 ? (
              <>
                <span className="stat-sep">/</span>
                <span className="text-error">
                  <strong>{failedCount}</strong> failed
                </span>
              </>
            ) : null}
          </div>
          <div className="header-actions">
            {bulkProgress.active ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onStopBulkSend}
                disabled={bulkProgress.stopRequested}
              >
                {bulkProgress.stopRequested
                  ? "Stopping After Current..."
                  : "Stop"}
              </button>
            ) : (
              <>
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() =>
                    setPendingConfirm({
                      mode: "all",
                      drafts: eligibleDrafts,
                    })
                  }
                  disabled={
                    !smtpConfigured || eligibleDrafts.length === 0 || anySending
                  }
                >
                  Send All ({eligibleDrafts.length})
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onVerifyAll}
                  disabled={allVerified}
                >
                  {allVerified ? "All Verified" : "Verify All"}
                </button>
                <button
                  type="button"
                  className="btn btn-secondary"
                  onClick={onRegenerateAll}
                  disabled={anySending}
                >
                  Regenerate
                </button>
              </>
            )}
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => setIsBulkMode((prev) => !prev)}
            >
              {isBulkMode ? "Single View" : "Bulk Preview"}
            </button>
          </div>
        </div>

        {bulkProgress.active ? (
          <div className="progress-block" aria-live="polite">
            <div className="progress-label">
              <span>
                Sending {bulkProgress.currentIndex} of {bulkProgress.total} —{" "}
                <span className="mono">{bulkProgress.currentRecipient}</span>
              </span>
              {bulkProgress.stopRequested ? (
                <span>Stopping after current email</span>
              ) : null}
            </div>
            <div
              className="progress-track"
              role="progressbar"
              aria-valuenow={bulkProgress.currentIndex}
              aria-valuemin={0}
              aria-valuemax={bulkProgress.total}
              aria-label="Bulk email sending progress"
            >
              <div
                className="progress-fill"
                style={{
                  width: `${
                    bulkProgress.total > 0
                      ? Math.round(
                          (bulkProgress.currentIndex / bulkProgress.total) * 100
                        )
                      : 0
                  }%`,
                }}
              />
            </div>
          </div>
        ) : null}

        {bulkSummary ? (
          <div
            className={`notice ${
              bulkSummary.failed > 0 ? "notice-error" : "notice-success"
            }`}
            role="status"
            aria-live="polite"
          >
            Bulk send finished — Sent: {bulkSummary.sent}, Failed:{" "}
            {bulkSummary.failed}
            {bulkSummary.stoppedRemaining > 0
              ? `, Stopped: ${bulkSummary.stoppedRemaining}`
              : ""}
            .
          </div>
        ) : null}
      </section>

      {isBulkMode ? (
        <section className="bulk-preview" aria-label="Bulk email preview">
          {orderedDrafts.map((draft, index) => {
            const state = sendStates[draft.email] ?? { status: "ready" };
            const sendBadge = getSendBadgeMeta(state.status);
            const editLocked =
              bulkProgress.active || state.status === "sending";
            const sendDisabled =
              !smtpConfigured ||
              anySending ||
              state.status === "sending" ||
              state.status === "sent" ||
              !draft.subject.trim() ||
              !draft.body.trim();

            return (
              <article key={draft.email} className="panel bulk-draft-item">
                <div className="bulk-draft-header">
                  <div>
                    <div className="bulk-draft-title">
                      <span className="tabular-nums meta-secondary">
                        {index + 1}.
                      </span>{" "}
                      {draft.facultyName}{" "}
                      <span className="mono meta-secondary">
                        ({draft.vceId})
                      </span>
                    </div>
                    <div className="mono meta-secondary">To: {draft.email}</div>
                  </div>
                  <div className="header-actions">
                    <span
                      className={`badge ${
                        draft.isEdited ? "badge-warning" : "badge-neutral"
                      }`}
                    >
                      {draft.isEdited ? "Edited" : "Generated"}
                    </span>
                    <span
                      className={`badge ${
                        draft.reviewStatus === "reviewed"
                          ? "badge-success"
                          : "badge-neutral"
                      }`}
                    >
                      {draft.reviewStatus === "reviewed"
                        ? "Verified"
                        : "Unverified"}
                    </span>
                    <span className={`badge ${sendBadge.className}`}>
                      {sendBadge.label}
                    </span>
                    <button
                      type="button"
                      className="btn btn-secondary btn-sm"
                      onClick={() => handleSelectDraft(draft.email, true)}
                      disabled={editLocked}
                    >
                      Edit
                    </button>
                    <button
                      type="button"
                      className="btn btn-primary btn-sm"
                      onClick={() =>
                        setPendingConfirm({ mode: "single", draft })
                      }
                      disabled={sendDisabled}
                    >
                      {state.status === "sent" ? "Sent" : "Send"}
                    </button>
                  </div>
                </div>
                {state.status === "failed" && state.error ? (
                  <div className="notice notice-error" role="alert">
                    {state.error}
                  </div>
                ) : null}
                <div className="preview-subject">
                  <span className="meta-label">Subject:</span> {draft.subject}
                </div>
                <pre className="preview-body">{draft.body}</pre>
              </article>
            );
          })}
        </section>
      ) : activeDraft ? (
        <div className="email-workspace">
          <aside className="faculty-rail panel" aria-label="Faculty draft list">
            <h3 className="rail-title">Faculty Recipients</h3>
            <ul className="rail-list">
              {orderedDrafts.map((draft) => {
                const isActive = draft.email === activeDraft.email;
                const state = sendStates[draft.email] ?? { status: "ready" };
                const sendBadge = getSendBadgeMeta(state.status);
                return (
                  <li key={draft.email}>
                    <button
                      type="button"
                      className={`rail-item${
                        isActive ? " rail-item-active" : ""
                      }`}
                      onClick={() => handleSelectDraft(draft.email)}
                      aria-current={isActive ? "true" : undefined}
                    >
                      <div className="rail-item-name">{draft.facultyName}</div>
                      <div className="rail-item-meta mono">{draft.email}</div>
                      <div className="rail-item-meta mono">{draft.vceId}</div>
                      <div className="rail-badges">
                        <span
                          className={`badge ${
                            draft.isEdited ? "badge-warning" : "badge-neutral"
                          }`}
                        >
                          {draft.isEdited ? "Edited" : "Generated"}
                        </span>
                        <span
                          className={`badge ${
                            draft.reviewStatus === "reviewed"
                              ? "badge-success"
                              : "badge-neutral"
                          }`}
                        >
                          {draft.reviewStatus === "reviewed"
                            ? "Verified"
                            : "Unverified"}
                        </span>
                        <span className={`badge ${sendBadge.className}`}>
                          {sendBadge.label}
                        </span>
                      </div>
                    </button>
                  </li>
                );
              })}
            </ul>
          </aside>

          <section
            className="draft-pane panel"
            aria-label={`Email draft for ${activeDraft.facultyName}`}
          >
            <div className="draft-pane-header">
              <div>
                <h2 className="section-title">{activeDraft.facultyName}</h2>
                <div className="draft-status-row">
                  <span
                    className={`badge ${
                      activeDraft.isEdited ? "badge-warning" : "badge-neutral"
                    }`}
                  >
                    {activeDraft.isEdited ? "Edited" : "Generated"}
                  </span>
                  <span
                    className={`badge ${
                      activeDraft.reviewStatus === "reviewed"
                        ? "badge-success"
                        : "badge-neutral"
                    }`}
                  >
                    {activeDraft.reviewStatus === "reviewed"
                      ? "Verified"
                      : "Unverified"}
                  </span>
                  <span className={`badge ${activeSendBadge.className}`}>
                    {activeSendBadge.label}
                  </span>
                  <span className="meta-secondary tabular-nums">
                    {activeIndex + 1} of {orderedDrafts.length}
                  </span>
                </div>
              </div>

              <div className="header-actions">
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handlePrev}
                  disabled={activeIndex === 0}
                >
                  Previous
                </button>
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={handleNext}
                  disabled={activeIndex === orderedDrafts.length - 1}
                >
                  Next
                </button>
              </div>
            </div>

            {activeSendState.error ? (
              <div
                className={`notice ${
                  activeSendState.status === "failed"
                    ? "notice-error"
                    : "notice-warning"
                }`}
                role="alert"
              >
                {activeSendState.error}
              </div>
            ) : null}

            {isEditing && !activeEditLocked ? (
              <div className="draft-form">
                <div className="form-field">
                  <label className="form-label" htmlFor="draft-subject">
                    Subject
                  </label>
                  <input
                    id="draft-subject"
                    type="text"
                    className="form-input"
                    value={activeDraft.subject}
                    onChange={(event) =>
                      onUpdateDraft(activeDraft.email, {
                        subject: event.target.value,
                      })
                    }
                  />
                </div>

                <div className="form-field">
                  <label className="form-label" htmlFor="draft-body">
                    Body
                  </label>
                  <textarea
                    id="draft-body"
                    className="form-textarea"
                    rows={18}
                    value={activeDraft.body}
                    onChange={(event) =>
                      onUpdateDraft(activeDraft.email, {
                        body: event.target.value,
                      })
                    }
                  />
                </div>
              </div>
            ) : (
              <div className="simple-preview" aria-label="Email preview">
                <div className="preview-meta">
                  <div>
                    <span className="meta-label">To:</span>{" "}
                    <span className="mono">{activeDraft.email}</span>
                  </div>
                  <div>
                    <span className="meta-label">Subject:</span>{" "}
                    <span>{activeDraft.subject}</span>
                  </div>
                  {attachmentNames?.[activeDraft.email]?.length ? (
                    <div>
                      <span className="meta-label">Attachments:</span>{" "}
                      <span className="mono">
                        {attachmentNames[activeDraft.email].join(", ")}
                      </span>
                    </div>
                  ) : null}
                </div>
                <pre className="preview-body">{activeDraft.body}</pre>
              </div>
            )}

            <div className="draft-actions-bar">
              <button
                type="button"
                className="btn btn-primary"
                onClick={() =>
                  setPendingConfirm({ mode: "single", draft: activeDraft })
                }
                disabled={activeSendDisabled}
              >
                {activeSendState.status === "sending"
                  ? "Sending..."
                  : activeSendState.status === "sent"
                    ? "Sent"
                    : "Send"}
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={() =>
                  onSetReviewStatus(
                    activeDraft.email,
                    activeDraft.reviewStatus === "reviewed"
                      ? "unreviewed"
                      : "reviewed"
                  )
                }
                disabled={activeSendState.status === "sending"}
              >
                {activeDraft.reviewStatus === "reviewed"
                  ? "Mark Unverified"
                  : "Mark Verified"}
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setIsEditing((prev) => !prev)}
                disabled={activeEditLocked}
              >
                {isEditing ? "Preview" : "Edit"}
              </button>

              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => onResetDraft(activeDraft.email)}
                disabled={!activeDraft.isEdited || activeEditLocked}
              >
                Reset
              </button>
            </div>
          </section>
        </div>
      ) : null}

      {pendingConfirm ? (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="confirm-send-title"
        >
          <div className="modal-dialog">
            <h3 id="confirm-send-title" className="panel-title">
              {pendingConfirm.mode === "single"
                ? "Confirm Email Send"
                : `Confirm Send All (${pendingConfirm.drafts.length} emails)`}
            </h3>

            {pendingConfirm.mode === "single" ? (
              <div className="confirm-list">
                <div className="confirm-item">
                  <div className="confirm-item-header">
                    <strong>{pendingConfirm.draft.facultyName}</strong>
                    <span className="mono meta-secondary">
                      {pendingConfirm.draft.email}
                    </span>
                  </div>
                  <div className="confirm-item-subject">
                    <span className="meta-label">Subject:</span>{" "}
                    {pendingConfirm.draft.subject}
                  </div>
                  {attachmentNames?.[pendingConfirm.draft.email]?.length ? (
                    <div className="confirm-item-subject">
                      <span className="meta-label">Attachments:</span>{" "}
                      <span className="mono">
                        {attachmentNames[pendingConfirm.draft.email].join(", ")}
                      </span>
                    </div>
                  ) : null}
                  <pre className="confirm-item-body">
                    {pendingConfirm.draft.body}
                  </pre>
                </div>
              </div>
            ) : (
              <div className="confirm-list">
                <p className="section-subtitle">
                  Sending {pendingConfirm.drafts.length}{" "}
                  {pendingConfirm.drafts.length === 1 ? "email" : "emails"}{" "}
                  sequentially to:
                </p>
                <ul className="issue-list">
                  {pendingConfirm.drafts.map((draft, idx) => (
                    <li key={draft.email} className="confirm-item">
                      <span className="tabular-nums meta-secondary">
                        {idx + 1}.
                      </span>{" "}
                      <strong>{draft.facultyName}</strong>{" "}
                      <span className="mono meta-secondary">{draft.email}</span>
                      {attachmentNames?.[draft.email]?.length ? (
                        <div className="mono meta-secondary">
                          Attachments: {attachmentNames[draft.email].join(", ")}
                        </div>
                      ) : null}
                    </li>
                  ))}
                </ul>
              </div>
            )}

            <div className="modal-actions">
              <button
                type="button"
                className="btn btn-secondary"
                onClick={() => setPendingConfirm(null)}
                disabled={anySending}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleConfirmSend}
                disabled={anySending}
              >
                Confirm
              </button>
            </div>
          </div>
        </div>
      ) : null}
    </div>
  );
}
