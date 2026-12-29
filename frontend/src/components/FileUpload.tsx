import { useRef, useState, type ChangeEvent, type DragEvent } from "react";
import { uploadExcelFile, type UploadProgress } from "../services/api";
import type { UploadResponse } from "../types/allocation";

const MAX_UPLOAD_SIZE_BYTES = 5 * 1024 * 1024; // 5 MB

type UploadStatus =
  | "Waiting for file"
  | "Uploading"
  | "Processing"
  | "Upload successful"
  | "Upload failed";

interface FileUploadProps {
  onUploadSuccess: (result: UploadResponse) => void;
  hasEditedDrafts: boolean;
  currentFilename: string | null;
  uploadFn?: (
    file: File,
    onProgress?: (progress: UploadProgress) => void
  ) => Promise<UploadResponse>;
  title?: string;
  description?: string;
}

function isXlsxFile(filename: string): boolean {
  return filename.toLowerCase().endsWith(".xlsx");
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) {
    return `${bytes} B`;
  }
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(1)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

export function FileUpload({
  onUploadSuccess,
  hasEditedDrafts,
  currentFilename,
  uploadFn = uploadExcelFile,
  title = "Upload Excel",
  description = "Choose your allocation sheet (.xlsx, max 5 MB).",
}: FileUploadProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const isUploadingRef = useRef<boolean>(false);

  const [selectedFile, setSelectedFile] = useState<File | null>(null);
  const [status, setStatus] = useState<UploadStatus>("Waiting for file");
  const [progress, setProgress] = useState<UploadProgress | null>(null);
  const [errorMessage, setErrorMessage] = useState<string>("");
  const [isDragging, setIsDragging] = useState<boolean>(false);

  const isBusy = status === "Uploading" || status === "Processing";

  const handleFileSelection = (file: File | null) => {
    if (!file || isBusy) {
      return;
    }

    if (!isXlsxFile(file.name)) {
      setSelectedFile(null);
      setProgress(null);
      setStatus("Upload failed");
      setErrorMessage(
        "Invalid file format. Only .xlsx files are accepted (.xls is not supported)."
      );
      return;
    }

    if (file.size === 0) {
      setSelectedFile(null);
      setProgress(null);
      setStatus("Upload failed");
      setErrorMessage("The selected file is empty.");
      return;
    }

    if (file.size > MAX_UPLOAD_SIZE_BYTES) {
      setSelectedFile(null);
      setProgress(null);
      setStatus("Upload failed");
      setErrorMessage("File exceeds the maximum allowed size of 5 MB.");
      return;
    }

    setSelectedFile(file);
    setProgress(null);
    setStatus("Waiting for file");
    setErrorMessage("");
  };

  const handleInputChange = (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0] ?? null;
    handleFileSelection(file);
    event.target.value = "";
  };

  const handleDragOver = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    if (!isBusy) {
      setIsDragging(true);
    }
  };

  const handleDragLeave = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
  };

  const handleDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    setIsDragging(false);
    const file = event.dataTransfer.files?.[0] ?? null;
    handleFileSelection(file);
  };

  const handleBrowseClick = () => {
    fileInputRef.current?.click();
  };

  const handleUpload = async () => {
    if (!selectedFile || isUploadingRef.current) {
      return;
    }

    if (
      hasEditedDrafts &&
      !window.confirm(
        "Uploading a new workbook will replace the current results and discard your edited email drafts. Continue?"
      )
    ) {
      return;
    }

    isUploadingRef.current = true;
    setStatus("Uploading");
    setProgress({ phase: "uploading", percent: 0 });
    setErrorMessage("");

    try {
      const result = await uploadFn(selectedFile, (nextProgress) => {
        setProgress(nextProgress);
        if (nextProgress.phase === "processing") {
          setStatus("Processing");
        }
      });
      setStatus("Upload successful");
      setProgress({ phase: "processing", percent: 100 });
      onUploadSuccess(result);
    } catch (error) {
      setStatus("Upload failed");
      setProgress(null);
      setErrorMessage(
        error instanceof Error ? error.message : "Upload failed."
      );
    } finally {
      isUploadingRef.current = false;
    }
  };

  const progressPercent = progress?.percent ?? 0;

  return (
    <section className="upload-panel" aria-labelledby="upload-heading">
      <div className="section-header">
        <div>
          <h2 id="upload-heading" className="section-title">
            {title}
          </h2>
          <p className="section-subtitle">{description}</p>
        </div>
        {currentFilename ? (
          <div className="current-file-note">
            Loaded: <span className="mono">{currentFilename}</span>
          </div>
        ) : null}
      </div>

      <div
        className={`dropzone${isDragging ? " dropzone-active" : ""}${
          isBusy ? " dropzone-disabled" : ""
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        <p className="dropzone-text">Drop .xlsx file here</p>
        <button
          type="button"
          className="btn btn-secondary"
          onClick={handleBrowseClick}
          disabled={isBusy}
        >
          Browse Files
        </button>
        <input
          ref={fileInputRef}
          type="file"
          accept=".xlsx,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
          onChange={handleInputChange}
          className="file-input-hidden"
          aria-label="Select Excel .xlsx file"
          disabled={isBusy}
        />
        <p className="file-hint">.xlsx only · Max 5 MB</p>
      </div>

      <div className="upload-meta-row">
        <div>
          <span className="meta-label">Selected file:</span>{" "}
          <span className="meta-value">
            {selectedFile ? selectedFile.name : "None"}
          </span>
        </div>
        {selectedFile ? (
          <div className="tabular-nums meta-secondary">
            {formatFileSize(selectedFile.size)}
          </div>
        ) : null}
      </div>

      <div className="upload-actions-row">
        <button
          type="button"
          className="btn btn-primary"
          onClick={handleUpload}
          disabled={!selectedFile || isBusy}
        >
          {status === "Uploading"
            ? "Uploading..."
            : status === "Processing"
              ? "Processing..."
              : "Upload"}
        </button>

        <div className="status-inline" aria-live="polite">
          <span className="meta-label">Status:</span>{" "}
          <span
            className={`status-text${
              status === "Upload successful"
                ? " text-success"
                : status === "Upload failed"
                  ? " text-error"
                  : ""
            }`}
          >
            {status}
          </span>
        </div>
      </div>

      {isBusy && progress ? (
        <div className="progress-block" aria-live="polite">
          <div className="progress-label">
            <span>
              {progress.phase === "processing"
                ? "Processing workbook on server..."
                : "Uploading file..."}
            </span>
            <span className="tabular-nums">{progressPercent}%</span>
          </div>
          <div
            className="progress-track"
            role="progressbar"
            aria-valuenow={progressPercent}
            aria-valuemin={0}
            aria-valuemax={100}
            aria-label="Upload progress"
          >
            <div
              className="progress-fill"
              style={{ width: `${progressPercent}%` }}
            />
          </div>
        </div>
      ) : null}

      {errorMessage ? (
        <div className="notice notice-error" role="alert">
          {errorMessage}
        </div>
      ) : null}
    </section>
  );
}
