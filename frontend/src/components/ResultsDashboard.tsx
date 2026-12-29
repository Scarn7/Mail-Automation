import { Fragment, useRef, useState } from "react";
import { findInvalidPlaceholders } from "../services/emailGenerator";
import type { UploadResponse } from "../types/allocation";

interface ResultsDashboardProps {
  result: UploadResponse;
  hasDrafts: boolean;
  subjectTemplate: string;
  bodyTemplate: string;
  onSubjectTemplateChange: (value: string) => void;
  onBodyTemplateChange: (value: string) => void;
  onResetTemplate: () => void;
  onGenerateDrafts: () => void;
  onViewDrafts: () => void;
}

function formatRawSummary(raw: Record<string, unknown>): string {
  const entries = Object.entries(raw)
    .filter(([, value]) => value !== null && value !== undefined && value !== "")
    .map(([key, value]) => `${key}: ${String(value)}`);
  return entries.length > 0 ? entries.join(" | ") : "No cell values recorded";
}

export function ResultsDashboard({
  result,
  hasDrafts,
  subjectTemplate,
  bodyTemplate,
  onSubjectTemplateChange,
  onBodyTemplateChange,
  onResetTemplate,
  onGenerateDrafts,
  onViewDrafts,
}: ResultsDashboardProps) {
  const [expandedEmails, setExpandedEmails] = useState<Record<string, boolean>>(
    {}
  );
  const [activeField, setActiveField] = useState<"subject" | "body">("body");
  const subjectInputRef = useRef<HTMLInputElement>(null);
  const bodyTextareaRef = useRef<HTMLTextAreaElement>(null);

  const { summary, faculty, invalid_rows, warnings, filename } = result;
  const detectedColumns = result.columns ?? [];
  const invalidPlaceholders =
    detectedColumns.length > 0
      ? findInvalidPlaceholders(subjectTemplate, bodyTemplate, detectedColumns)
      : [];
  const allExpanded =
    faculty.length > 0 && faculty.every((member) => expandedEmails[member.email]);

  const insertPlaceholder = (columnName: string) => {
    const token = `{{${columnName}}}`;
    if (activeField === "subject") {
      const el = subjectInputRef.current;
      const start = el?.selectionStart ?? subjectTemplate.length;
      const end = el?.selectionEnd ?? subjectTemplate.length;
      const next =
        subjectTemplate.slice(0, start) + token + subjectTemplate.slice(end);
      onSubjectTemplateChange(next);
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
    const next = bodyTemplate.slice(0, start) + token + bodyTemplate.slice(end);
    onBodyTemplateChange(next);
    const nextCursor = start + token.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const toggleFacultyRow = (email: string) => {
    setExpandedEmails((prev) => ({
      ...prev,
      [email]: !prev[email],
    }));
  };

  const handleToggleAll = () => {
    if (allExpanded) {
      setExpandedEmails({});
      return;
    }
    const next: Record<string, boolean> = {};
    for (const member of faculty) {
      next[member.email] = true;
    }
    setExpandedEmails(next);
  };

  return (
    <div className="dashboard-view">
      <section className="panel" aria-labelledby="results-heading">
        <div className="section-header">
          <div>
            <h2 id="results-heading" className="section-title">
              Results
            </h2>
            <p className="section-subtitle mono">{filename}</p>
          </div>
          <div className="header-actions">
            {hasDrafts ? (
              <button
                type="button"
                className="btn btn-secondary"
                onClick={onViewDrafts}
              >
                Open Email Drafts
              </button>
            ) : null}
            <button
              type="button"
              className="btn btn-primary"
              onClick={onGenerateDrafts}
              disabled={faculty.length === 0}
            >
              {hasDrafts ? "Regenerate Email Drafts" : "Generate Email Drafts"}
            </button>
          </div>
        </div>

        <dl className="metrics-strip">
          <div className="metric-item">
            <dt className="metric-label">Total Faculty</dt>
            <dd className="metric-value tabular-nums">
              {summary.faculty_count}
            </dd>
          </div>
          <div className="metric-item">
            <dt className="metric-label">Total Rows</dt>
            <dd className="metric-value tabular-nums">{summary.rows_read}</dd>
          </div>
          <div className="metric-item">
            <dt className="metric-label">Valid Rows</dt>
            <dd className="metric-value tabular-nums text-success">
              {summary.valid_rows}
            </dd>
          </div>
          <div className="metric-item">
            <dt className="metric-label">Invalid Rows</dt>
            <dd
              className={`metric-value tabular-nums${
                summary.invalid_rows > 0 ? " text-error" : ""
              }`}
            >
              {summary.invalid_rows}
            </dd>
          </div>
          <div className="metric-item">
            <dt className="metric-label">Warnings</dt>
            <dd
              className={`metric-value tabular-nums${
                summary.warning_count > 0 ? " text-warning" : ""
              }`}
            >
              {summary.warning_count}
            </dd>
          </div>
        </dl>
      </section>

      <section className="panel" aria-labelledby="template-heading">
        <div className="section-header">
          <div>
            <h3 id="template-heading" className="panel-title">
              Email Template
            </h3>
            <p className="section-subtitle">
              Click a field to insert it at the cursor.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={onResetTemplate}
          >
            Reset Default
          </button>
        </div>

        {detectedColumns.length > 0 ? (
          <div className="field-buttons" aria-label="Detected Excel columns">
            {detectedColumns.map((colName) => (
              <button
                key={colName}
                type="button"
                className="field-chip"
                title={`Insert {{${colName}}}`}
                onClick={() => insertPlaceholder(colName)}
              >
                {colName}
              </button>
            ))}
          </div>
        ) : null}

        <div className="draft-form">
          <div className="form-field">
            <label className="form-label" htmlFor="template-subject">
              Subject Template
            </label>
            <input
              ref={subjectInputRef}
              id="template-subject"
              type="text"
              className="form-input"
              value={subjectTemplate}
              onFocus={() => setActiveField("subject")}
              onChange={(event) => onSubjectTemplateChange(event.target.value)}
            />
          </div>

          <div className="form-field">
            <label className="form-label" htmlFor="template-body">
              Body Template
            </label>
            <textarea
              ref={bodyTextareaRef}
              id="template-body"
              className="form-textarea"
              rows={12}
              value={bodyTemplate}
              onFocus={() => setActiveField("body")}
              onChange={(event) => onBodyTemplateChange(event.target.value)}
            />
          </div>
        </div>

        {invalidPlaceholders.length > 0 ? (
          <div className="notice notice-warning" role="alert">
            Unknown placeholders (do not match any detected Excel column):{" "}
            <span className="mono">
              {invalidPlaceholders.map((name) => `{{${name}}}`).join(", ")}
            </span>
          </div>
        ) : null}
      </section>

      <section className="panel" aria-labelledby="faculty-table-heading">
        <div className="section-header">
          <div>
            <h3 id="faculty-table-heading" className="panel-title">
              Faculty ({faculty.length})
            </h3>
          </div>
          {faculty.length > 0 ? (
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={handleToggleAll}
            >
              {allExpanded ? "Collapse All" : "Expand All"}
            </button>
          ) : null}
        </div>

        {faculty.length === 0 ? (
          <div className="empty-state">
            No valid faculty allocations were found in this workbook. Review the
            validation errors below and upload a corrected file.
          </div>
        ) : (
          <div className="table-wrap">
            <table className="data-table">
              <thead>
                <tr>
                  <th scope="col">Faculty Name</th>
                  <th scope="col">Email</th>
                  <th scope="col">VCE ID</th>
                  <th scope="col" className="num-col">
                    Allocations
                  </th>
                  <th scope="col" className="num-col">
                    Total Scripts
                  </th>
                  <th scope="col" className="num-col">
                    Pending Scripts
                  </th>
                  <th scope="col" className="action-col">
                    Details
                  </th>
                </tr>
              </thead>
              <tbody>
                {faculty.map((member) => {
                  const isExpanded = Boolean(expandedEmails[member.email]);
                  return (
                    <Fragment key={member.email}>
                      <tr
                        className={isExpanded ? "row-expanded" : undefined}
                      >
                        <td className="font-medium">{member.name}</td>
                        <td className="mono">{member.email}</td>
                        <td className="mono">{member.vce_id}</td>
                        <td className="num-col tabular-nums">
                          {member.allocations.length}
                        </td>
                        <td className="num-col tabular-nums">
                          {member.total_scripts}
                        </td>
                        <td className="num-col tabular-nums">
                          {member.pending_scripts}
                        </td>
                        <td className="action-col">
                          <button
                            type="button"
                            className="btn-link"
                            aria-expanded={isExpanded}
                            onClick={() => toggleFacultyRow(member.email)}
                          >
                            {isExpanded ? "Hide" : "View"}
                          </button>
                        </td>
                      </tr>
                      {isExpanded ? (
                        <tr className="detail-row">
                          <td colSpan={7}>
                            <div className="detail-wrap">
                              <table className="data-table nested-table">
                                <thead>
                                  <tr>
                                    <th scope="col" className="num-col">
                                      Row
                                    </th>
                                    <th scope="col">Exam Type</th>
                                    <th scope="col">Theory/Supply</th>
                                    <th scope="col">Sem</th>
                                    <th scope="col">Subject Code</th>
                                    <th scope="col">Subject Name</th>
                                    <th scope="col" className="num-col">
                                      Total
                                    </th>
                                    <th scope="col" className="num-col">
                                      Pending
                                    </th>
                                    <th scope="col">Alloc. Date</th>
                                    <th scope="col">Last Date</th>
                                  </tr>
                                </thead>
                                <tbody>
                                  {member.allocations.map((allocation) => (
                                    <tr key={allocation.row_number}>
                                      <td className="num-col tabular-nums">
                                        {allocation.row_number}
                                      </td>
                                      <td>{allocation.exam_type}</td>
                                      <td>{allocation.theory_supply}</td>
                                      <td>{allocation.sem}</td>
                                      <td className="mono">
                                        {allocation.subject_code}
                                      </td>
                                      <td>{allocation.subject_name}</td>
                                      <td className="num-col tabular-nums">
                                        {allocation.total}
                                      </td>
                                      <td className="num-col tabular-nums">
                                        {allocation.pending}
                                      </td>
                                      <td className="tabular-nums nowrap">
                                        {allocation.alloc_date}
                                      </td>
                                      <td className="tabular-nums nowrap">
                                        {allocation.last_date}
                                      </td>
                                    </tr>
                                  ))}
                                </tbody>
                              </table>
                            </div>
                          </td>
                        </tr>
                      ) : null}
                    </Fragment>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>

      <div className="issues-grid">
        <section className="panel" aria-labelledby="errors-heading">
          <h3 id="errors-heading" className="panel-title">
            Validation Errors ({invalid_rows.length})
          </h3>
          {invalid_rows.length === 0 ? (
            <div className="empty-state">No errors.</div>
          ) : (
            <ul className="issue-list">
              {invalid_rows.map((item) => (
                <li key={item.row_number} className="issue-item issue-error">
                  <div className="issue-header">
                    <span className="badge badge-error">
                      Row {item.row_number}
                    </span>
                    <span className="issue-errors">
                      {item.errors.join(" ")}
                    </span>
                  </div>
                  <div className="issue-raw mono">
                    {formatRawSummary(item.raw)}
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>

        <section className="panel" aria-labelledby="warnings-heading">
          <h3 id="warnings-heading" className="panel-title">
            Warnings ({warnings.length})
          </h3>
          {warnings.length === 0 ? (
            <div className="empty-state">No warnings.</div>
          ) : (
            <ul className="issue-list">
              {warnings.map((warning, idx) => (
                <li
                  key={`${warning.row_number}-${idx}`}
                  className="issue-item issue-warning"
                >
                  <div className="issue-header">
                    <span className="badge badge-warning">
                      Row {warning.row_number}
                    </span>
                    <span>{warning.message}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
    </div>
  );
}
