import assert from "node:assert/strict";
import test from "node:test";
import { RULE_FACTS } from "../../../apps/web/src/contracts/ruleFacts.generated.ts";
import type { CanvasNode } from "../../../apps/web/src/features/providers/model.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { classifyImportFile } from "../../../apps/web/src/features/media-tools/editorMedia.ts";
import {
  uploadAccept,
  uploadIssue,
  type UploadIntent,
} from "../../../apps/web/src/features/library/uploadPolicy.ts";

function accepts(accept: string, format: (typeof RULE_FACTS.uploadFormats)[number]) {
  if (!accept) return true;
  const tokens = accept.split(",");
  return (
    tokens.includes(`.${format.extension}`) ||
    tokens.includes(`${format.kind}/*`) ||
    tokens.includes(format.mimeType)
  );
}

test("file replacement mismatch uses localized kind labels", () => {
  try {
    setActiveLocale("zh-CN");
    assert.match(uploadIssue("image", "replace", "file")!, /仅支持文件素材/);
    setActiveLocale("en-US");
    assert.match(uploadIssue("image", "replace", "file")!, /only accepts file media/);
  } finally {
    setActiveLocale("zh-CN");
  }
});

test("entry accept filters follow upload policy for every shared format", () => {
  const cases: { intent: UploadIntent; targetKind?: CanvasNode["type"] }[] = [
    { intent: "create" },
    { intent: "reference" },
    { intent: "timeline" },
    { intent: "result" },
    { intent: "subject-main" },
    { intent: "subject-auxiliary" },
    { intent: "subject-voice" },
    ...(["image", "video", "audio", "text"] as const).map((targetKind) => ({
      intent: "replace" as const,
      targetKind,
    })),
  ];
  for (const { intent, targetKind } of cases) {
    const accept = uploadAccept(intent, { targetKind });
    for (const format of RULE_FACTS.uploadFormats) {
      assert.equal(
        accepts(accept, format),
        uploadIssue(format.kind, intent, targetKind) === null,
        `${intent}:${targetKind ?? ""}:${format.extension}`,
      );
    }
  }
  assert.equal(uploadIssue("file", "replace", "file"), null);
  assert.ok(uploadIssue("image", "replace", "file"));
  assert.equal(uploadAccept("replace", { targetKind: "file" }), "");
  assert.equal(uploadAccept("replace", { targetKind: "video" }), "video/*,.mkv");
  assert.equal(
    uploadAccept("replace", { targetKind: "text" }),
    ".txt,.md,.markdown,.srt",
  );
  assert.equal(
    uploadAccept("replace", { targetKind: "image" }),
    "image/*,.heic,.heif",
  );
  assert.equal(
    uploadAccept("timeline"),
    "image/*,.heic,.heif,video/*,.mkv,audio/*",
  );
  assert.equal(uploadAccept("create"), "");
});

test("chat document accept tokens overlay reference uploads only when enabled", () => {
  const reference = uploadAccept("reference");
  assert.equal(
    reference,
    "image/*,.heic,.heif,video/*,.mkv,audio/*,.txt,.md,.markdown,.srt",
  );
  assert.doesNotMatch(reference, /\.docx/);
  const chat = uploadAccept("reference", { chatDocuments: true });
  for (const token of [".docx", ".xlsx", ".csv"])
    assert.ok(chat.split(",").includes(token), token);
  assert.ok(chat.includes("image/*"));
  assert.ok(chat.includes(".srt"));
  assert.equal(chat.split(",").slice(reference.split(",").length).join(","),
    ".docx,.xlsx,.csv,application/vnd.openxmlformats-officedocument.spreadsheetml.sheet,application/vnd.openxmlformats-officedocument.wordprocessingml.document");
});

test("text accept lists only shared text extensions and rejects unknown text MIME", () => {
  for (const accept of [
    uploadAccept("reference"),
    uploadAccept("reference", { chatDocuments: true }),
    uploadAccept("replace", { targetKind: "text" }),
  ]) {
    assert.ok(!accept.includes("text/*"));
    assert.ok(!accept.includes(".vtt"));
    assert.ok(accept.includes(".srt"));
  }
  assert.deepEqual(
    classifyImportFile({ name: "notes.vtt", type: "text/vtt" }),
    { kind: "file", mimeType: "text/vtt" },
  );
  assert.ok(uploadIssue("file", "reference"));
  assert.equal(uploadAccept("timeline"), "image/*,.heic,.heif,video/*,.mkv,audio/*");
  assert.equal(uploadAccept("result"), "image/*,.heic,.heif,video/*,.mkv,audio/*");
});
