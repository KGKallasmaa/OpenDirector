export const XLSX_MIME = "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet";
export const CHAT_DOCUMENT_MAX_BYTES = 8 * 1024 * 1024;

export function chatDocumentFormat(name: string) {
  return /^.+\.(docx|xlsx)$/i.exec(name)?.[1]?.toLowerCase();
}

export function chatDocumentSizeError(name: string) {
  return chatDocumentFormat(name) === "xlsx"
    ? "errors.read.xlsxLimit"
    : "errors.upload.docxSize";
}
