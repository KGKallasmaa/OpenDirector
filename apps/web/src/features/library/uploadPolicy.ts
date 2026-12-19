import { RULE_FACTS, referenceByteLimit } from "../../contracts/ruleFacts.generated.ts";
import type { CanvasNode, CanvasResource } from "../providers/model.ts";
import { tNow } from "../../i18n/messages.ts";
import { XLSX_MIME } from "./chatDocuments.ts";
import type { MessageKey } from "../../i18n/types.ts";

export type UploadIntent =
  | "create"
  | "replace"
  | "reference"
  | "timeline"
  | "result"
  | "subject-main"
  | "subject-auxiliary"
  | "subject-voice";
const labels: Record<string, MessageKey> = {
  image: "errors.upload.kindImage",
  video: "errors.upload.kindVideo",
  audio: "errors.upload.kindAudio",
  text: "errors.upload.kindText",
  file: "errors.upload.kindFile",
};
const formats = new Map<string, (typeof RULE_FACTS.uploadFormats)[number]>(
  RULE_FACTS.uploadFormats.map((format) => [format.extension, format]),
);
const CHAT_DOCUMENT_ACCEPT = [
  ".docx",
  ".xlsx",
  ".csv",
  XLSX_MIME,
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
] as const;

export function uploadFormat(extension: string) {
  return formats.get(extension.toLowerCase().replace(/^\./, "")) ?? null;
}

export function uploadAllowedKinds(
  intent: UploadIntent,
  targetKind?: CanvasNode["type"],
): readonly CanvasResource["kind"][] {
  if (intent === "replace")
    return targetKind ? [targetKind as CanvasResource["kind"]] : [];
  return RULE_FACTS.uploadIntentKinds[intent];
}

function acceptTokens(kind: string) {
  if (kind === "file") return [];
  const explicit = RULE_FACTS.uploadFormats
    .filter((format) => format.kind === kind && format.picker)
    .map((format) => `.${format.extension}`);
  return kind === "text" ? explicit : [`${kind}/*`, ...explicit];
}

export function uploadAccept(
  intent: UploadIntent,
  options: { targetKind?: CanvasNode["type"]; chatDocuments?: boolean } = {},
): string {
  const kinds = uploadAllowedKinds(intent, options.targetKind);
  if (kinds.includes("file")) return "";
  const tokens = kinds.flatMap((kind) => acceptTokens(kind));
  if (options.chatDocuments) tokens.push(...CHAT_DOCUMENT_ACCEPT);
  return [...new Set(tokens)].join(",");
}

export function uploadIssue(
  kind: CanvasResource["kind"],
  intent: UploadIntent,
  targetKind?: CanvasNode["type"],
): string | null {
  const allowed = uploadAllowedKinds(intent, targetKind);
  const labelKey = labels[targetKind ?? ""];
  return allowed.includes(kind)
    ? null
    : intent === "replace"
      ? tNow("errors.upload.kindMismatch", {
          kind: labelKey ? tNow(labelKey) : (targetKind ?? ""),
        })
      : tNow("errors.upload.unsupported");
}
export function assertUpload(
  kind: CanvasResource["kind"],
  intent: UploadIntent,
  targetKind?: CanvasNode["type"],
) {
  const reason = uploadIssue(kind, intent, targetKind);
  if (reason) throw new Error(reason);
}
export function assertReferenceSize(
  kind: string,
  size: number,
  imageBytes: number | null = null,
) {
  const maximum = referenceByteLimit({ kind, imageBytes });
  if (size > maximum)
    throw new Error(
      tNow("errors.upload.size", { kib: Math.round(maximum / 1024) }),
    );
}

export function nodeByteSize(node: CanvasNode): number {
  if (node.data.byteSize !== undefined) return node.data.byteSize;
  if (node.type === "text")
    return new TextEncoder().encode(node.data.text ?? "").length;
  const src = node.data.src ?? "";
  const comma = src.indexOf(",");
  return src.startsWith("data:") && comma >= 0
    ? Math.max(
        0,
        Math.floor(((src.length - comma - 1) * 3) / 4) -
          (src.endsWith("==") ? 2 : src.endsWith("=") ? 1 : 0),
      )
    : 0;
}
