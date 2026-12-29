import type {
  DocumentTemplatesResponse,
  EmailAttachmentSpec,
  EmailStatusResponse,
  RenderDocumentResponse,
  SendEmailResponse,
  UploadResponse,
} from "../types/allocation";

export type UploadPhase = "uploading" | "processing";

export interface UploadProgress {
  phase: UploadPhase;
  percent: number;
}

const API_BASE_URL = (
  import.meta.env.VITE_API_URL ?? "http://127.0.0.1:8000"
).replace(/\/+$/, "");

function extractErrorMessage(responseText: string, status: number): string {
  try {
    const parsed = JSON.parse(responseText) as { detail?: unknown };
    if (typeof parsed.detail === "string" && parsed.detail.trim()) {
      return parsed.detail;
    }
    if (Array.isArray(parsed.detail) && parsed.detail.length > 0) {
      const first = parsed.detail[0] as { msg?: unknown };
      if (typeof first?.msg === "string" && first.msg.trim()) {
        return first.msg;
      }
    }
  } catch {
    // Non-JSON response body; fall back to status-based message below.
  }

  if (status === 413) {
    return "File exceeds maximum allowed size of 5 MB.";
  }
  if (status === 409) {
    return "This draft is already sending or sent.";
  }
  if (status >= 500) {
    return "Server error while processing the request. Please try again.";
  }
  return `Request failed (HTTP ${status}).`;
}

function uploadExcelToPath(
  path: string,
  file: File,
  onProgress?: (progress: UploadProgress) => void
): Promise<UploadResponse> {
  return new Promise((resolve, reject) => {
    const formData = new FormData();
    formData.append("file", file);

    const xhr = new XMLHttpRequest();
    xhr.open("POST", `${API_BASE_URL}${path}`);

    xhr.upload.addEventListener("progress", (event) => {
      if (!onProgress) {
        return;
      }
      if (event.lengthComputable && event.total > 0) {
        const percent = Math.min(100, Math.round((event.loaded / event.total) * 100));
        onProgress({
          phase: percent >= 100 ? "processing" : "uploading",
          percent,
        });
      } else {
        onProgress({ phase: "uploading", percent: 0 });
      }
    });

    xhr.upload.addEventListener("load", () => {
      onProgress?.({ phase: "processing", percent: 100 });
    });

    xhr.addEventListener("load", () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          const data = JSON.parse(xhr.responseText) as Partial<UploadResponse>;
          if (!data || data.success !== true || !data.summary || !Array.isArray(data.faculty)) {
            reject(new Error("Unexpected response format received from the server."));
            return;
          }
          resolve(data as UploadResponse);
        } catch {
          reject(new Error("Invalid JSON response received from the server."));
        }
        return;
      }

      reject(new Error(extractErrorMessage(xhr.responseText, xhr.status)));
    });

    xhr.addEventListener("error", () => {
      reject(
        new Error(
          `Could not connect to the backend at ${API_BASE_URL}. Ensure the FastAPI server is running.`
        )
      );
    });

    xhr.addEventListener("abort", () => {
      reject(new Error("Upload was cancelled."));
    });

    xhr.send(formData);
  });
}

export function uploadExcelFile(
  file: File,
  onProgress?: (progress: UploadProgress) => void
): Promise<UploadResponse> {
  return uploadExcelToPath("/upload", file, onProgress);
}

export function uploadExternalExcelFile(
  file: File,
  onProgress?: (progress: UploadProgress) => void
): Promise<UploadResponse> {
  return uploadExcelToPath("/external/upload", file, onProgress);
}

export class ApiError extends Error {
  status: number;

  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

export async function getEmailStatus(): Promise<EmailStatusResponse> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/email/status`);
  } catch {
    throw new Error(
      `Could not reach the backend at ${API_BASE_URL} to check SMTP configuration.`
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(
      extractErrorMessage(text, response.status),
      response.status
    );
  }

  try {
    const data = JSON.parse(text) as Partial<EmailStatusResponse>;
    if (typeof data?.configured !== "boolean") {
      throw new Error("Unexpected response format from /email/status.");
    }
    return {
      configured: data.configured,
      sender_email:
        typeof data.sender_email === "string" ? data.sender_email : "",
      auth_method:
        typeof data.auth_method === "string" ? data.auth_method : "none",
    };
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unexpected")) {
      throw error;
    }
    throw new Error("Invalid JSON response from /email/status.");
  }
}

export async function saveEmailConfig(payload: {
  sender_email: string;
  password: string;
  sender_name: string;
  host: string;
  port: number;
  security: "starttls" | "ssl";
}): Promise<EmailStatusResponse> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/email/config`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(
      `Could not connect to the backend at ${API_BASE_URL}. Ensure FastAPI is running.`
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(
      extractErrorMessage(text, response.status),
      response.status
    );
  }

  return JSON.parse(text) as EmailStatusResponse;
}

export async function sendEmail(payload: {
  draft_id: string;
  to: string;
  subject: string;
  body: string;
  attachments?: EmailAttachmentSpec[];
}): Promise<SendEmailResponse> {
  let response: Response;
  try {
    response = await fetch(`${API_BASE_URL}/email/send`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
      },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new Error(
      `Could not connect to the backend at ${API_BASE_URL}. Ensure the FastAPI server is running.`
    );
  }

  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(
      extractErrorMessage(text, response.status),
      response.status
    );
  }

  try {
    const data = JSON.parse(text) as Partial<SendEmailResponse>;
    if (
      typeof data?.draft_id !== "string" ||
      (data.status !== "sent" && data.status !== "failed") ||
      typeof data.message !== "string"
    ) {
      throw new Error("Unexpected response format received from the server.");
    }
    return data as SendEmailResponse;
  } catch (error) {
    if (error instanceof Error && error.message.startsWith("Unexpected")) {
      throw error;
    }
    throw new Error("Invalid JSON response received from the server.");
  }
}

export async function getDocumentTemplates(): Promise<DocumentTemplatesResponse> {
  const response = await fetch(`${API_BASE_URL}/documents/templates`);
  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(extractErrorMessage(text, response.status), response.status);
  }
  return JSON.parse(text) as DocumentTemplatesResponse;
}

export async function renderDocument(payload: {
  template_text: string;
  data: Record<string, string>;
}): Promise<RenderDocumentResponse> {
  const response = await fetch(`${API_BASE_URL}/documents/render`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const text = await response.text();
  if (!response.ok) {
    throw new ApiError(extractErrorMessage(text, response.status), response.status);
  }
  return JSON.parse(text) as RenderDocumentResponse;
}

async function postForBlob(path: string, payload: unknown): Promise<Blob> {
  const response = await fetch(`${API_BASE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const text = await response.text();
    throw new ApiError(extractErrorMessage(text, response.status), response.status);
  }
  return response.blob();
}

export function downloadDocumentDocx(payload: {
  template_text: string;
  data: Record<string, string>;
  filename: string;
}): Promise<Blob> {
  return postForBlob("/documents/docx", payload);
}

export function downloadAllDocumentsZip(payload: {
  letter_type: string;
  template_text: string;
  items: Array<{ faculty_name: string; data: Record<string, string> }>;
}): Promise<Blob> {
  return postForBlob("/documents/docx-zip", payload);
}
