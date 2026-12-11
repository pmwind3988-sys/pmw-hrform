import type { WorkflowEmailAttachment } from "./formBuilderSP";

// The finished PDF rides on the submitter's outcome email as an attachment.
// Above this size only the link is sent: /api/send-email runs on a Vercel
// function whose request body caps at ~4.5 MB, and base64 grows a file by a third.
export const MAX_ATTACHED_PDF_BYTES = 3 * 1024 * 1024;

/** The PDF as an email attachment, or undefined when missing or too large. */
export async function pdfAttachment(
  blob: Blob | undefined,
  formTitle: string,
  responseItemId: number,
): Promise<WorkflowEmailAttachment | undefined> {
  if (!blob || blob.size === 0 || blob.size > MAX_ATTACHED_PDF_BYTES) return undefined;
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = "";
  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }
  const safeTitle = formTitle.replace(/[^a-zA-Z0-9_-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 80) || "submission";
  return { name: `${safeTitle}_${responseItemId}.pdf`, contentType: "application/pdf", contentBytes: btoa(binary) };
}
