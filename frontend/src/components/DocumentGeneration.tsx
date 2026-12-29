import { useEffect, useMemo, useRef, useState } from "react";
import {
  downloadAllDocumentsZip,
  downloadDocumentDocx,
  renderDocument,
} from "../services/api";
import type {
  CommonField,
  DocumentTemplatesResponse,
  FacultyMember,
  LetterType,
  UploadResponse,
} from "../types/allocation";

interface DocumentGenerationProps {
  result: UploadResponse | null;
  defaultTemplates: DocumentTemplatesResponse | null;
  templates: DocumentTemplatesResponse;
  templatesError: string;
  onTemplateChange: (letterType: LetterType, text: string) => void;
  onResetTemplate: (letterType: LetterType) => void;
  commonFields: CommonField[];
  onCommonFieldsChange: (fields: CommonField[]) => void;
  attachedLetterTypes?: LetterType[];
  onToggleAttachment?: (letterType: LetterType) => void;
  onContinueToSend?: () => void;
  canContinueToSend?: boolean;
}

const LETTER_LABELS: Record<LetterType, string> = {
  requesting_letter: "Requesting Letter",
  inviting_letter: "Inviting Letter",
  relevance_letter: "Relevance Letter",
};

export function buildFacultyData(
  member: FacultyMember,
  commonFields: CommonField[]
): Record<string, string> {
  const data: Record<string, string> = {};
  const seenKeys = new Map<string, string>();

  // Common fields first; Excel values override any matching field name (case-insensitive).
  for (const field of commonFields) {
    const name = field.name.trim();
    if (!name) {
      continue;
    }
    const norm = name.replace(/\s+/g, " ").toLowerCase();
    data[name] = field.value;
    seenKeys.set(norm, name);
  }

  const excelFields: Record<string, string> = member.fields ?? {
    "Faculty Name": member.name,
    "Faculty Mail": member.email,
    "VCE ID": member.vce_id,
  };

  for (const [colName, value] of Object.entries(excelFields)) {
    const norm = colName.trim().replace(/\s+/g, " ").toLowerCase();
    if (!norm) {
      continue;
    }
    const trimmedVal = String(value ?? "").trim();
    if (!trimmedVal && seenKeys.has(norm)) {
      continue;
    }
    const existingKey = seenKeys.get(norm);
    if (existingKey && existingKey !== colName) {
      delete data[existingKey];
    }
    data[colName] = value;
    seenKeys.set(norm, colName);
  }

  return data;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  link.remove();
  URL.revokeObjectURL(url);
}

export function safeFilePart(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9._-]+/g, "_").replace(/^[._-]+|[._-]+$/g, "") || "letter";
}

export function DocumentGeneration({
  result,
  defaultTemplates,
  templates,
  templatesError,
  onTemplateChange,
  onResetTemplate,
  commonFields,
  onCommonFieldsChange,
  attachedLetterTypes,
  onToggleAttachment,
  onContinueToSend,
  canContinueToSend = false,
}: DocumentGenerationProps) {
  const [letterType, setLetterType] = useState<LetterType>("requesting_letter");
  const [selectedEmail, setSelectedEmail] = useState<string>("");
  const [previewText, setPreviewText] = useState<string>("");
  const [missingPlaceholders, setMissingPlaceholders] = useState<string[]>([]);
  const [renderError, setRenderError] = useState<string>("");
  const [downloading, setDownloading] = useState<boolean>(false);
  const [downloadError, setDownloadError] = useState<string>("");
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  const faculty = result?.faculty ?? [];
  const activeMember =
    faculty.find((m) => m.email === selectedEmail) ?? faculty[0] ?? null;
  const activeTemplate = templates[letterType] ?? "";

  const availablePlaceholders = useMemo(() => {
    const names: string[] = [];
    const seen = new Set<string>();
    const add = (raw: string) => {
      const clean = raw.trim().replace(/\s+/g, " ");
      const norm = clean.toLowerCase();
      if (clean && !seen.has(norm)) {
        seen.add(norm);
        names.push(clean);
      }
    };
    for (const col of result?.columns ?? []) {
      add(col);
    }
    for (const field of commonFields) {
      add(field.name);
    }
    return names;
  }, [result?.columns, commonFields]);

  const activeData = useMemo(() => {
    if (!activeMember) {
      return {};
    }
    return buildFacultyData(activeMember, commonFields);
  }, [activeMember, commonFields]);

  useEffect(() => {
    if (!activeMember || !activeTemplate.trim()) {
      setPreviewText("");
      setMissingPlaceholders([]);
      setRenderError("");
      return;
    }

    let cancelled = false;
    void renderDocument({
      template_text: activeTemplate,
      data: activeData,
    })
      .then((res) => {
        if (!cancelled) {
          setPreviewText(res.text);
          setMissingPlaceholders(res.missing);
          setRenderError("");
        }
      })
      .catch((error) => {
        if (!cancelled) {
          setRenderError(
            error instanceof Error ? error.message : "Failed to render preview."
          );
        }
      });

    return () => {
      cancelled = true;
    };
  }, [activeMember, activeTemplate, activeData]);

  if (!result || faculty.length === 0) {
    return (
      <section className="panel" aria-labelledby="documents-heading">
        <h2 id="documents-heading" className="section-title">
          Document Generation
        </h2>
        <div className="empty-state">
          Upload an external faculty sheet first.
        </div>
      </section>
    );
  }

  const insertPlaceholder = (name: string) => {
    const token = `{{${name}}}`;
    const el = textareaRef.current;
    const start = el?.selectionStart ?? activeTemplate.length;
    const end = el?.selectionEnd ?? activeTemplate.length;
    const next =
      activeTemplate.slice(0, start) + token + activeTemplate.slice(end);
    onTemplateChange(letterType, next);
    const nextCursor = start + token.length;
    requestAnimationFrame(() => {
      el?.focus();
      el?.setSelectionRange(nextCursor, nextCursor);
    });
  };

  const handleAddCommonField = () => {
    const id = String(Date.now() + Math.random());
    onCommonFieldsChange([...commonFields, { id, name: "", value: "" }]);
  };

  const handleUpdateCommonField = (
    id: string,
    patch: Partial<Pick<CommonField, "name" | "value">>
  ) => {
    onCommonFieldsChange(
      commonFields.map((field) =>
        field.id === id ? { ...field, ...patch } : field
      )
    );
  };

  const handleRemoveCommonField = (id: string) => {
    onCommonFieldsChange(commonFields.filter((field) => field.id !== id));
  };

  const handleDownloadOne = async () => {
    if (!activeMember || !activeTemplate.trim() || downloading) {
      return;
    }
    setDownloading(true);
    setDownloadError("");
    try {
      const filename = `${safeFilePart(letterType)}_${safeFilePart(activeMember.name)}.docx`;
      const blob = await downloadDocumentDocx({
        template_text: activeTemplate,
        data: activeData,
        filename,
      });
      triggerBlobDownload(blob, filename);
    } catch (error) {
      setDownloadError(
        error instanceof Error ? error.message : "Failed to download DOCX."
      );
    } finally {
      setDownloading(false);
    }
  };

  const handleDownloadAllZip = async () => {
    if (faculty.length === 0 || !activeTemplate.trim() || downloading) {
      return;
    }
    setDownloading(true);
    setDownloadError("");
    try {
      const items = faculty.map((member) => ({
        faculty_name: member.name,
        data: buildFacultyData(member, commonFields),
      }));
      const blob = await downloadAllDocumentsZip({
        letter_type: letterType,
        template_text: activeTemplate,
        items,
      });
      triggerBlobDownload(blob, `${safeFilePart(letterType)}_letters.zip`);
    } catch (error) {
      setDownloadError(
        error instanceof Error ? error.message : "Failed to download ZIP."
      );
    } finally {
      setDownloading(false);
    }
  };

  return (
    <div className="dashboard-view">
      <section className="panel" aria-labelledby="documents-heading">
        <div className="section-header">
          <div>
            <h2 id="documents-heading" className="section-title">
              Letters
            </h2>
            <p className="section-subtitle">
              Click a field to insert it. Missing values show{" "}
              <span className="mono">[MISSING: Field]</span>.
            </p>
          </div>
          <div className="header-actions">
            <label className="meta-label" htmlFor="letter-type-select">
              Letter Type:
            </label>
            <select
              id="letter-type-select"
              className="form-input"
              style={{ width: "auto" }}
              value={letterType}
              onChange={(event) =>
                setLetterType(event.target.value as LetterType)
              }
            >
              <option value="requesting_letter">Requesting Letter</option>
              <option value="inviting_letter">Inviting Letter</option>
              <option value="relevance_letter">Relevance Letter</option>
            </select>
            <button
              type="button"
              className="btn btn-secondary btn-sm"
              onClick={() => onResetTemplate(letterType)}
              disabled={!defaultTemplates}
            >
              Reset to default
            </button>
          </div>
        </div>

        {onToggleAttachment && attachedLetterTypes ? (
          <div className="field-buttons" style={{ marginBottom: "14px", alignItems: "center" }}>
            <span className="form-label" style={{ marginRight: "6px" }}>
              Attach to email:
            </span>
            {(Object.keys(LETTER_LABELS) as LetterType[]).map((type) => (
              <label
                key={type}
                style={{
                  display: "inline-flex",
                  alignItems: "center",
                  gap: "6px",
                  fontSize: "0.8125rem",
                  cursor: "pointer",
                  marginRight: "10px",
                }}
              >
                <input
                  type="checkbox"
                  checked={attachedLetterTypes.includes(type)}
                  onChange={() => onToggleAttachment(type)}
                />
                {LETTER_LABELS[type]}
              </label>
            ))}
            {onContinueToSend ? (
              <button
                type="button"
                className="btn btn-primary btn-sm"
                style={{ marginLeft: "auto" }}
                onClick={onContinueToSend}
                disabled={!canContinueToSend}
              >
                Continue to Preview &amp; Send
              </button>
            ) : null}
          </div>
        ) : null}

        {templatesError ? (
          <div className="notice notice-error" role="alert">
            {templatesError}
          </div>
        ) : null}

        <div className="field-buttons" aria-label="Available placeholders">
          {availablePlaceholders.map((name) => (
            <button
              key={name}
              type="button"
              className="field-chip"
              title={`Insert {{${name}}}`}
              onClick={() => insertPlaceholder(name)}
            >
              {name}
            </button>
          ))}
        </div>

        <div className="draft-form">
          <div className="form-field">
            <label className="form-label" htmlFor="doc-template-textarea">
              Template Text (blank line starts a new paragraph)
            </label>
            <textarea
              ref={textareaRef}
              id="doc-template-textarea"
              className="form-textarea"
              rows={14}
              value={activeTemplate}
              onChange={(event) =>
                onTemplateChange(letterType, event.target.value)
              }
            />
          </div>
        </div>
      </section>

      <section className="panel" aria-labelledby="common-fields-heading">
        <div className="section-header">
          <div>
            <h3 id="common-fields-heading" className="panel-title">
              Common Fields
            </h3>
            <p className="section-subtitle">
              Shared values for all letters. Excel values override matches.
            </p>
          </div>
          <button
            type="button"
            className="btn btn-secondary btn-sm"
            onClick={handleAddCommonField}
          >
            Add Field
          </button>
        </div>

        {commonFields.length === 0 ? (
          <div className="empty-state">None added.</div>
        ) : (
          <div className="draft-form">
            {commonFields.map((field) => (
              <div
                key={field.id}
                style={{ display: "flex", gap: "8px", alignItems: "center" }}
              >
                <input
                  type="text"
                  className="form-input"
                  placeholder="Field name (e.g. Our College Name)"
                  value={field.name}
                  aria-label="Common field name"
                  onChange={(event) =>
                    handleUpdateCommonField(field.id, {
                      name: event.target.value,
                    })
                  }
                />
                <input
                  type="text"
                  className="form-input"
                  placeholder="Value"
                  value={field.value}
                  aria-label="Common field value"
                  onChange={(event) =>
                    handleUpdateCommonField(field.id, {
                      value: event.target.value,
                    })
                  }
                />
                <button
                  type="button"
                  className="btn btn-secondary btn-sm"
                  onClick={() => handleRemoveCommonField(field.id)}
                >
                  Remove
                </button>
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="panel" aria-labelledby="doc-preview-heading">
        <div className="section-header">
          <div className="header-actions">
            <h3 id="doc-preview-heading" className="panel-title">
              Preview
            </h3>
            <label className="meta-label" htmlFor="doc-faculty-select">
              Faculty:
            </label>
            <select
              id="doc-faculty-select"
              className="form-input"
              style={{ width: "auto" }}
              value={activeMember?.email ?? ""}
              onChange={(event) => setSelectedEmail(event.target.value)}
            >
              {faculty.map((member) => (
                <option key={member.email} value={member.email}>
                  {member.name} ({member.email})
                </option>
              ))}
            </select>
          </div>
          <div className="header-actions">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void handleDownloadOne()}
              disabled={downloading || !activeMember || !activeTemplate.trim()}
            >
              Download DOCX
            </button>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={() => void handleDownloadAllZip()}
              disabled={downloading || !activeTemplate.trim()}
            >
              Download all (ZIP)
            </button>
          </div>
        </div>

        {missingPlaceholders.length > 0 ? (
          <div className="notice notice-warning" role="alert">
            Missing placeholders for {activeMember?.name}:{" "}
            <span className="mono">
              {missingPlaceholders.map((p) => `{{${p}}}`).join(", ")}
            </span>
          </div>
        ) : null}

        {renderError ? (
          <div className="notice notice-error" role="alert">
            {renderError}
          </div>
        ) : null}

        {downloadError ? (
          <div className="notice notice-error" role="alert">
            {downloadError}
          </div>
        ) : null}

        <pre className="preview-body">{previewText}</pre>
      </section>
    </div>
  );
}
