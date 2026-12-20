import test from "node:test";
import assert from "node:assert/strict";
import {
  blankContent,
  contentText,
  referenceContent,
  referencedCanvasNodeIds,
  referenceIds,
  type ReferenceAsset,
  type ReferenceContent,
} from "../../../apps/web/src/features/assistant/chatReferenceContent.ts";
import { editContent, editingText, readDOM } from "../../../apps/web/src/features/assistant/chatReferenceDOM.ts";
import {
  referenceInsertion,
  CHAT_REFERENCE_RULES,
} from "../../../apps/web/src/features/assistant/chatReferenceInsertion.ts";
import { editPromptMentions } from "../../../apps/web/src/features/canvas/promptMentions.ts";
import {
  createDocument,
  createNode,
  applyCommand,
  DEFAULT_SETTINGS,
} from "../../../apps/web/src/features/providers/model.ts";
import { serializeDocument, parseDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import { copySelection, pasteFragment } from "../../../apps/web/src/features/canvas/operations.ts";
import {
  imagePresetsFromFields,
  presetImageTitles,
  presetPart,
  presetSkillText,
  promptWithPreset,
  supportsFaceEmphasis,
  withPresetPart,
  type PromptSkillPreset,
} from "../../../apps/web/src/features/assistant/promptSkill.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { referenceContentCommand } from "../../../apps/web/src/features/canvas/generationReferenceEdit.ts";
import { presetReferenceSources } from "../../../apps/web/src/features/canvas/workspaceInteraction.ts";
import { fingerprint } from "../../../apps/web/src/backend/generation.ts";
import { uploadReferenceFile } from "../../../apps/web/src/backend/referenceUploads.ts";
import {
  CHAT_DOCUMENT_MAX_BYTES,
  chatDocumentFormat,
} from "../../../apps/web/src/features/library/chatDocuments.ts";
import { classifyImportFile } from "../../../apps/web/src/features/media-tools/editorMedia.ts";
import { uploadIssue } from "../../../apps/web/src/features/library/uploadPolicy.ts";
import { assetDisplayName } from "../../../apps/web/src/features/library/assetNames.ts";
import { assistantToolText } from "../../../apps/web/src/features/assistant/assistantToolText.ts";
import { ApiError, setRequestLocale } from "../../../apps/web/src/backend/api.ts";

// Chat Reference Content
const a: ReferenceAsset = {
  id: "a",
  name: "Same.png",
  type: "image/png",
  fingerprint: "fp-a",
  size: 50,
};
const b: ReferenceAsset = { ...a, id: "b", fingerprint: "fp-b" };
const rules = {
  allowedKinds: ["image", "video", "audio", "text"],
  maxImages: 64,
  imageBytes: 32 * 1024 * 1024,
};

test("Chat Reference Content — references are atomic editing units interleaved with text, independent of labels", () => {
  // references are atomic editing units interleaved with text, independent of labels
  {
    const initial: ReferenceContent = [{ type: "text", text: "before after" }];
    const inserted = referenceInsertion(
      initial,
      { start: 7, end: 7 },
      [a, b],
      [],
      rules,
    );
    assert.equal(editingText(inserted.content), "before \ufffc\ufffcafter");
    assert.deepEqual(referenceIds(inserted.content), ["a", "b"]);
    assert.equal(
      contentText(inserted.content),
      "before ［参考1：Same.png］［参考2：Same.png］after",
    );
    assert.deepEqual(inserted.caret, { start: 9, end: 9 });
    const removed = editContent(inserted.content, { start: 8, end: 9 }, []);
    assert.deepEqual(referenceIds(removed), ["a"]);
    assert.equal(editingText(removed), "before \ufffcafter");
    assert.equal(editingText(initial), "before after");
  }
  // unique assets retain first-mention order, repeated mentions remain individually positioned
  {
    const positioned = referenceInsertion(
      [{ type: "text", text: "@" }],
      { start: 0, end: 1 },
      [b, a, b],
      [],
      rules,
    ).content;
    assert.deepEqual(referenceIds(positioned), ["b", "a"]);
    assert.equal(
      contentText(positioned),
      "［参考1：Same.png］［参考2：Same.png］［参考1：Same.png］",
    );
    assert.deepEqual(
      referenceContent("ignored", ["b", "a"], [a, b], positioned),
      positioned,
    );
    assert.deepEqual(
      referenceInsertion(
        positioned,
        { start: 3, end: 3 },
        [a],
        [a, b],
        rules,
        true,
      ).content,
      positioned,
    );
  }
  // legacy attachment-only drafts migrate inside the body without losing text or assets
  {
    const body = referenceContent("story", ["b", "a", "b"], [a, b]);
    assert.equal(editingText(body), "\ufffc \ufffc\nstory");
    assert.deepEqual(referenceIds(body), ["b", "a"]);
    assert.deepEqual(
      referenceContent(contentText(body), ["b", "a"], [a, b], body),
      body,
    );
  }
  // over-limit and mismatched-version insertions reject the entire batch
  {
    const body = referenceInsertion(
      [],
      { start: 0, end: 0 },
      [a],
      [],
      rules,
    ).content;
    assert.throws(
      () =>
        referenceInsertion(
          body,
          { start: 1, end: 1 },
          [{ ...a, fingerprint: "changed" }],
          [a],
          rules,
        ),
      /版本不同/,
    );
    assert.throws(
      () =>
        referenceInsertion(
          body,
          { start: 1, end: 1 },
          Array.from({ length: 64 }, (_, i) => ({ ...b, id: `asset-${i}` })),
          [a],
          rules,
        ),
      /整批未插入/,
    );
    assert.throws(
      () =>
        referenceInsertion(
          [{ type: "text", text: "x".repeat(19990) }],
          { start: 0, end: 0 },
          [a],
          [],
          rules,
        ),
      /整批未插入/,
    );
    assert.deepEqual(referenceIds(body), ["a"]);
  }
  // draft references resolve to their canvas source through the catalog
  {
    const canvasPart: ReferenceContent = [
      { type: "reference", assetId: "c", nodeId: "node-canvas", name: "C.png" },
      { type: "reference", assetId: "d", binding: "asset", name: "D.png" },
      { type: "reference", assetId: "missing", name: "Gone.png" },
      { type: "text", text: "caption" },
    ];
    const assets: ReferenceAsset[] = [
      { ...a, id: "c", nodeId: "node-canvas", logicalNodeId: "node-catalog" },
      {
        ...a,
        id: "d",
        nodeId: "node-pinned-current",
        logicalNodeId: "node-pinned-logical",
      },
    ];
    assert.deepEqual(
      [...referencedCanvasNodeIds(canvasPart, assets)].sort(),
      ["node-canvas", "node-pinned-logical"],
    );
    assert.equal(referencedCanvasNodeIds(undefined, assets).size, 0);
    assert.equal(referencedCanvasNodeIds([], assets).size, 0);
  }
});

test("line breaks and spaces left by deletion keep the editor empty", () => {
  assert.equal(blankContent([]), true);
  assert.equal(blankContent([{ type: "text", text: "\n" }]), true);
  assert.equal(blankContent([{ type: "text", text: " \n\t\u200b" }]), true);
  assert.equal(blankContent([{ type: "text", text: "第一行\n第二行" }]), false);
  assert.equal(
    blankContent([
      { type: "text", text: "\n" },
      { type: "reference", assetId: "a", name: "Same.png", fingerprint: null },
    ]),
    false,
  );
});

// Chat Reference DOM
test("Chat Reference DOM — a browser's lone empty line is empty content, while real line breaks remain", async () => {
  // a browser's lone empty line is empty content, while real line breaks remain
  {
    const previousElement = globalThis.HTMLElement;
    const previousNode = globalThis.Node;
    class Element {
      dataset = {};
      nodeType = 1;
      nodeName: string;
      childNodes: object[];
      constructor(nodeName: string, childNodes: object[] = []) {
        this.nodeName = nodeName;
        this.childNodes = childNodes;
      }
      get firstChild() {
        return this.childNodes[0];
      }
    }
    globalThis.HTMLElement = Element as unknown as typeof HTMLElement;
    globalThis.Node = { TEXT_NODE: 3 } as typeof Node;
    const br = new Element("BR");
    const text = (textContent: string) => ({ nodeType: 3, nodeName: "#text", textContent });
    try {
      assert.deepEqual(readDOM(new Element("DIV", [br]) as unknown as HTMLElement), []);
      assert.deepEqual(
        readDOM(new Element("DIV", [text("first"), br, text("second")]) as unknown as HTMLElement),
        [{ type: "text", text: "first\nsecond" }],
      );
    } finally {
      globalThis.HTMLElement = previousElement;
      globalThis.Node = previousNode;
    }
  }
  // consuming a skill command preserves references and surrounding text
  {
    const reference = {type: "reference" as const, assetId: "asset", name: "source.mp4", fingerprint: "source"};
    const content = [reference, {type: "text" as const, text: " /skill 保留正文"}];
    assert.deepEqual(editContent(content, {start: 2, end: 8}, []), [reference, {type: "text", text: "  保留正文"}]);
  }
  // skill tokens retain their document position and occupy one editing unit
  {
    const { editingText } = await import("../../../apps/web/src/features/assistant/chatReferenceDOM.ts");
    const { contentText, referenceIds, validContent } = await import("../../../apps/web/src/features/assistant/chatReferenceContent.ts");
    const reference = {type: "reference" as const, assetId: "image", name: "source.png", fingerprint: null};
    const content = [reference, {type: "text" as const, text: " /skill trailing"}];
    const inserted = editContent(content, {start: 2, end: 8}, [{type: "skill", name: "character-replacement"}]);
    assert.deepEqual(inserted, [reference, {type: "text", text: " "}, {type: "skill", name: "character-replacement"}, {type: "text", text: " trailing"}]);
    assert.equal(editingText(inserted), "\ufffc \ufffc trailing");
    assert.deepEqual(referenceIds(inserted), ["image"]);
    assert.match(contentText(inserted), /\/character-replacement trailing$/);
    assert.deepEqual(editContent(inserted, {start: 2, end: 3}, []), [reference, {type: "text", text: "  trailing"}]);
    assert.equal(validContent([{type: "skill", name: "first"}, {type: "skill", name: "second"}]), false);
  }
  // the caret after a preset chip lands before the summary note
  {
    const { select } = await import("../../../apps/web/src/features/assistant/chatReferenceDOM.ts");
    class Element {
      dataset: Record<string, string> = {};
      nodeType = 1;
      nodeName: string;
      childNodes: object[];
      constructor(nodeName: string, childNodes: object[] = []) {
        this.nodeName = nodeName;
        this.childNodes = childNodes;
      }
    }
    const text = (textContent: string) => ({ nodeType: 3, nodeName: "#text", textContent });
    const previous = {
      HTMLElement: globalThis.HTMLElement,
      Node: globalThis.Node,
      document: globalThis.document,
      window: globalThis.window,
    };
    globalThis.HTMLElement = Element as unknown as typeof HTMLElement;
    globalThis.Node = { TEXT_NODE: 3 } as typeof Node;
    const chip = new Element("SPAN", [new Element("BUTTON", [text("人物四视图")])]);
    chip.dataset.preset = "four-view";
    const anchor = text("\u200b");
    const note = new Element("SPAN", [anchor]);
    note.dataset.presetNote = "直接基于当前图像生成";
    const root = new Element("DIV", [chip, note, text("\u200b")]) as unknown as HTMLElement;
    const range = {
      start: null as null | [object, number],
      setStart(node: object, offset: number) {
        this.start = [node, offset];
      },
      setEnd() {},
    };
    globalThis.document = { createRange: () => range } as unknown as Document;
    globalThis.window = {
      getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    } as unknown as Window & typeof globalThis;
    try {
      select(root, { start: 1, end: 1 });
      assert.equal(range.start?.[0], anchor);
      assert.equal(range.start?.[1], 1);
      anchor.textContent += "正文";
      assert.deepEqual(readDOM(root), [
        { type: "skill", name: "", preset: "four-view" },
        { type: "text", text: "正文" },
      ]);
    } finally {
      globalThis.HTMLElement = previous.HTMLElement;
      globalThis.Node = previous.Node;
      globalThis.document = previous.document;
      globalThis.window = previous.window;
    }
  }
});

// Prompt Mentions
test("chosen mentions retain source identity through edits before them and disappear when edited", () => {
  const first = editPromptMentions("Use @", "Use @Same name ", [], {
    id: "source-a",
    start: 4,
    end: 14,
  });
  assert.deepEqual(first, [{ sourceNodeId: "source-a", start: 4, end: 14 }]);
  const shifted = editPromptMentions(
    "Use @Same name ",
    "Please use @Same name ",
    first,
  );
  assert.deepEqual(shifted, [{ sourceNodeId: "source-a", start: 11, end: 21 }]);
  assert.deepEqual(
    editPromptMentions(
      "Please use @Same name ",
      "Please use @Other name ",
      shifted,
    ),
    [],
  );
  assert.deepEqual(editPromptMentions("", "@Same name", []), []); // Typed names never invent an identity.
});

test("text mentioning two equally named sources keeps distinct IDs through storage and duplication", () => {
  const doc = createDocument();
  const a = createNode(
    "text",
    { x: 0, y: 0 },
    { title: "Same name", text: "first" },
  );
  const b = createNode(
    "text",
    { x: 300, y: 0 },
    { title: "Same name", text: "second" },
  );
  const target = createNode(
    "text",
    { x: 600, y: 0 },
    {
      prompt: "@Same name @Same name",
      promptMentions: [
        {
          sourceNodeId: a.id,
          referenceId: crypto.randomUUID(),
          start: 0,
          end: 10,
        },
        { sourceNodeId: b.id, start: 11, end: 21 },
      ],
    },
  );
  doc.nodes = [a, b, target];
  const saved = serializeDocument(doc);
  assert.ok(saved.ok);
  if (!saved.ok) return;
  const parsed = parseDocument(saved.value);
  assert.ok(parsed.ok);
  if (!parsed.ok) return;
  assert.deepEqual(
    parsed.value.nodes[2]!.data.promptMentions,
    target.data.promptMentions,
  );
  const fragment = copySelection(doc, [a.id, b.id, target.id]);
  const pasted = pasteFragment(doc, fragment, { x: 50, y: 50 });
  const copies = pasted.document.nodes.slice(-3);
  assert.deepEqual(
    copies[2]!.data.promptMentions?.map((mention) => mention.sourceNodeId),
    [copies[0]!.id, copies[1]!.id],
  );
  assert.ok(
    copies[2]!.data.promptMentions?.every(
      (mention) => mention.referenceId === undefined,
    ),
  );
});

// Prompt Skill
const face: PromptSkillPreset = {
  value: "face-three-view",
  label: "面部三视图",
  prompts: ["以参考图人物的面部为唯一身份依据。"],
};
const four: PromptSkillPreset = {
  value: "four-view",
  label: "人物四视图",
  prompts: ["生成四视图。"],
  textPrompts: ["按文字描述生成四视图。"],
  faceEmphasisPrompt: "四视图并突出脸部。",
  faceEmphasisTextPrompt: "按文字描述生成并突出脸部。",
};
const board: PromptSkillPreset = {
  value: "storyboard",
  label: "连续分镜图",
  prompts: ["远景建立镜头", "中景镜头", "近景镜头", "特写镜头"],
  textPrompts: ["按文字设计远景", "同一场景中景", "同一场景近景", "同一场景特写"],
};

const atom = (value: string, name = "人物四视图", emphasis = false) =>
  ({
    type: "skill" as const,
    name,
    preset: value,
    ...(emphasis ? { faceEmphasis: true } : {}),
  });

test("Prompt Skill — a preset is an atom at the front of the prompt", () => {
  // a preset is an atom at the front of the prompt
  {
    const content: ReferenceContent = [{ type: "text", text: "一只猫" }];
    const next = withPresetPart(content, atom("four-view"));
    assert.deepEqual(next[0], atom("four-view"));
    assert.equal(presetPart(next)?.preset, "four-view");
    assert.equal(next.at(-1)?.type, "text");
  }
  // prompt edits save preset changes with the node and keep the chip out of the stored prompt
  {
    const node = createNode("image", undefined, { settings: { ...DEFAULT_SETTINGS } });
    let doc = createDocument();
    doc = { ...doc, nodes: [node] };
    const content = [{ type: "text" as const, text: "Same subject." }];
    doc = applyCommand(doc, referenceContentCommand(doc, node.id, withPresetPart(content, atom("four-view", undefined, true)), [], true));
    assert.equal(doc.nodes[0]?.data.settings?.imagePreset, "four-view");
    assert.equal(doc.nodes[0]?.data.settings?.faceEmphasis, true);
    assert.deepEqual(doc.nodes[0]?.data.promptContent, content);
    doc = applyCommand(doc, referenceContentCommand(doc, node.id, [{ type: "text", text: "New subject." }]));
    assert.equal(doc.nodes[0]?.data.settings?.imagePreset, "four-view");
    doc = applyCommand(doc, referenceContentCommand(doc, node.id, content, [], true));
    assert.equal(doc.nodes[0]?.data.settings?.imagePreset, "none");
    assert.equal(doc.nodes[0]?.data.settings?.faceEmphasis, false);
  }
  // selecting another preset replaces the first, never stacking
  {
    const once = withPresetPart([], atom("four-view"));
    const twice = withPresetPart(once, atom("face-three-view", "面部三视图"));
    assert.equal(twice.filter((part) => part.type === "skill").length, 1);
    assert.equal(presetPart(twice)?.preset, "face-three-view");
  }
  // removing the chip leaves the user's own text
  {
    const withUserText = withPresetPart(
      [{ type: "text", text: "一只猫" }],
      atom("four-view"),
    );
    const cleared = withPresetPart(withUserText, null);
    assert.equal(presetPart(cleared), undefined);
    assert.equal(
      cleared.map((part) => (part.type === "text" ? part.text : "")).join(""),
      "一只猫",
    );
  }
  // the skill text carries no preset heading
  {
    setActiveLocale("zh-CN");
    const skill = presetSkillText(face, []);
    assert.doesNotMatch(skill, /预设[:：]/);
    assert.match(skill, /以参考图人物的面部/);
    assert.equal(promptWithPreset("一只猫", skill), `${skill}\n\n一只猫`);
    assert.equal(promptWithPreset("一只猫", undefined), "一只猫");
  }
});

test("Prompt Skill — multiple reference images are numbered in the skill", () => {
  // multiple reference images are numbered in the skill
  {
    setActiveLocale("zh-CN");
    const text = presetSkillText(face, ["徐骁", "王府门口"]);
    assert.match(text, /参考1（徐骁）/);
    assert.match(text, /参考2（王府门口）/);
    assert.match(text, /2 张参考图/);
    assert.doesNotMatch(presetSkillText(face, ["徐骁"]), /张参考图/);
  }
  // multi-step instructions keep the provider's wording and order in English UI
  {
    setActiveLocale("en-US");
    const text = presetSkillText(board, []);
    assert.match(text, /按以下顺序逐张生成/);
    assert.match(text, /1\. 按文字设计远景[\s\S]*2\. 同一场景中景[\s\S]*4\. 同一场景特写/);
    const withImage = presetSkillText(board, ["场景图.png"]);
    assert.match(withImage, /1\. 远景建立镜头[\s\S]*2\. 中景镜头[\s\S]*4\. 特写镜头/);
  }
  // face emphasis swaps in the alternate framing
  {
    setActiveLocale("zh-CN");
    assert.equal(supportsFaceEmphasis(four), true);
    assert.equal(supportsFaceEmphasis(face), false);
    assert.equal(presetSkillText(four, ["人物.png"], true), four.faceEmphasisPrompt);
    assert.equal(presetSkillText(four, [], true), four.faceEmphasisTextPrompt);
    assert.equal(presetSkillText(four, ["人物.png"]), four.prompts[0]);
    assert.equal(presetSkillText(four, []), four.textPrompts?.[0]);
  }
  // the preset preview counts each image asset once and keeps its first title
  {
    const images = [
      createNode("image", undefined, { title: "First", backendAssetId: "shared", src: "first.png" }),
      createNode("image", undefined, { title: "Second", backendAssetId: "other", src: "second.png" }),
      createNode("image", undefined, { title: "Duplicate", backendAssetId: "shared", src: "copy.png" }),
    ];
    assert.deepEqual(presetImageTitles(DEFAULT_SETTINGS, images), ["First", "Second"]);
  }
  // the preset preview numbers pinned and followed images in prompt order
  {
    const followed = createNode("image", undefined, {
      title: "Canvas title", backendAssetId: "followed", src: "followed.png",
    });
    const node = createNode("image", undefined, { promptContent: [
      { type: "reference", binding: "asset", assetId: "fixed", name: "Chip label" },
      { type: "reference", assetId: "followed", name: "Canvas title", nodeId: followed.id },
    ] });
    const sources = presetReferenceSources({
      node,
      incoming: [followed],
      assets: [{ id: "fixed", kind: "image", name: "Original filename.png" }],
    });
    assert.deepEqual(presetImageTitles(DEFAULT_SETTINGS, sources), ["Original filename.png", "Canvas title"]);
  }
});

test("presets are read from the catalog and only with instructions", () => {
  assert.deepEqual(
    imagePresetsFromFields([
      { key: "preset", options: [{ value: "none", label: "自由创作" }] },
    ]),
    [],
  );
  const found = imagePresetsFromFields([
    {
      key: "preset",
      options: [
        {
          value: "four-view",
          label: "人物四视图",
          prompts: ["生成四视图"],
          textPrompts: ["按文字生成"],
          textPrompt: "旧版单条提示词",
          faceEmphasisPrompt: "突出脸部",
          faceEmphasisTextPrompt: "按文字突出脸部",
        },
        { value: 7, label: "数字", prompts: ["x"] },
      ],
    },
  ]);
  assert.equal(found[0]?.value, "four-view");
  assert.equal(found[0]?.faceEmphasisPrompt, "突出脸部");
  assert.deepEqual(found[0]?.textPrompts, ["按文字生成"]);
  assert.equal(found[0]?.faceEmphasisTextPrompt, "按文字突出脸部");
  assert.equal(found[1]?.value, "7");
  assert.deepEqual(imagePresetsFromFields(undefined), []);
});

// Chat Docx
const DOCX_MIME =
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document";

test("chat documents recognize DOCX, XLSX and CSV case-insensitively as file assets without opening other files", () => {
  assert.equal(chatDocumentFormat("留灯.DOCX"), "docx");
  assert.equal(chatDocumentFormat("留灯.docx"), "docx");
  assert.equal(chatDocumentFormat("留灯.doc"), undefined);
  assert.equal(chatDocumentFormat("留灯.docx.bak"), undefined);
  assert.equal(chatDocumentFormat("分镜.XLSX"), "xlsx");
  assert.equal(chatDocumentFormat("声音.CSV"), "csv");
  assert.equal(chatDocumentFormat("分镜.xls"), undefined);
  assert.equal(chatDocumentFormat(".xlsx"), undefined);
  assert.equal(chatDocumentFormat("分镜.xlsx.exe"), undefined);
  assert.deepEqual(
    classifyImportFile({ name: "留灯.DOCX", type: DOCX_MIME }),
    { kind: "file", mimeType: DOCX_MIME },
  );
  assert.ok(uploadIssue("file", "reference"));
  assert.ok(uploadIssue("file", "timeline"));
});

test("only chat sends DOCX bytes to the server and preserves localized errors", async (t) => {
  const upload = (file: File, allowChatDocuments = true) =>
    uploadReferenceFile("project", file, new AbortController().signal, async () => {
      throw new Error("unexpected choice");
    }, { allowChatDocuments });
  const file = new File(["not a zip"], "留灯.docx", { type: DOCX_MIME });
  const requests = t.mock.method(globalThis, "fetch", async (input: string, init: RequestInit) => {
    if (input.endsWith("/reference-catalog")) return Response.json([]);
    assert.equal(init.method, "PUT");
    assert.equal(init.body, file);
    const headers = new Headers(init.headers);
    assert.equal(headers.get("X-Asset-Kind"), "file");
    const detail = headers.get("Accept-Language") === "en-US" ? "Invalid DOCX" : "无效文档";
    return Response.json({ code: "docx_invalid", detail }, { status: 422 });
  });
  t.after(() => {
    setActiveLocale("zh-CN");
    setRequestLocale("zh-CN");
  });
  await assert.rejects(upload(file, false), /不支持/);
  await assert.rejects(upload(new File(["sheet"], "分镜.xlsx"), false), /不支持/);
  await assert.rejects(upload(new File(["legacy"], "留灯.doc")), /不支持/);
  const huge = new File([new Uint8Array(CHAT_DOCUMENT_MAX_BYTES + 1)], "huge.docx");
  await assert.rejects(upload(huge), /8 MiB/);
  await assert.rejects(upload(new File([huge], "huge.xlsx")), /拆分工作表/);
  await assert.rejects(upload(new File([new Uint8Array(65537)], "large.csv")), /65,536/);
  await assert.rejects(upload(new File(["07"], "sound.csv", { type: "text/csv" }), false), /不支持/);
  assert.equal(requests.mock.callCount(), 0);
  for (const locale of ["zh-CN", "en-US"] as const) {
    setActiveLocale(locale);
    setRequestLocale(locale);
    await assert.rejects(upload(huge), locale === "zh-CN" ? /8 MiB.*拆分/ : /8 MiB.*split/);
    await assert.rejects(upload(file), (error) => {
      assert.ok(error instanceof ApiError);
      assert.equal(error.status, 422);
      assert.equal(error.code, "docx_invalid");
      assert.equal(error.message, locale === "en-US" ? "Invalid DOCX" : "无效文档");
      return true;
    });
  }
  assert.equal(requests.mock.callCount(), 4);
});

for (const format of ["xlsx", "csv"]) {
  test("re-uploading an unverified " + format + " still goes through server validation", async (t) => {
    const file = new File(['07,"broken'], "legacy." + format);
    const asset = {
      id: "old", name: file.name, kind: "file", type: "application/octet-stream",
      fingerprint: await fingerprint(file), available: true,
    };
    t.mock.method(globalThis, "fetch", async (path: string, init: RequestInit) => {
      if (path.endsWith("/reference-catalog")) return Response.json([asset]);
      assert.equal(init.method, "PUT");
      assert.equal(init.body, file);
      assert.equal(new Headers(init.headers).get("X-Asset-Kind"), "file");
      assert.equal(new Headers(init.headers).get("X-Chat-Document"), "true");
      return Response.json({ code: format + "_invalid", detail: "Invalid document" }, { status: 422 });
    });
    await assert.rejects(
      uploadReferenceFile("project", file, new AbortController().signal, async () => assert.fail(), { allowChatDocuments: true }),
      (error) => error instanceof ApiError && error.code === format + "_invalid",
    );
  });
}

test("Chat Docx — only chat accepts document references and removing one clears its ID", () => {
  // only chat accepts document references and removing one clears its ID
  {
    const docx: ReferenceAsset = {
      id: "docx-asset",
      name: "留灯.docx",
      kind: "file",
      type: DOCX_MIME,
      size: CHAT_DOCUMENT_MAX_BYTES,
      fingerprint: "sha256:script",
      available: true,
    };
    const insert = (asset: ReferenceAsset, rules = CHAT_REFERENCE_RULES) =>
      referenceInsertion([], { start: 0, end: 0 }, [asset], [], rules).content;
    const sheet = { ...docx, name: "分镜.XLSX", type: "", id: "sheet" };
    assert.deepEqual(referenceIds(insert(sheet)), [sheet.id]);
    assert.throws(() => insert(sheet, { ...CHAT_REFERENCE_RULES, allowChatDocuments: false }), /类型不支持引用/);
    assert.throws(() => insert({ ...sheet, size: sheet.size + 1 }), /拆分工作表/);
    const csv = { ...sheet, kind: undefined, name: "声音.csv", type: "text/csv", size: 65536 };
    assert.deepEqual(referenceIds(insert(csv)), [csv.id]);
    assert.throws(() => insert({ ...csv, size: 65537 }), /65,536/);
    assert.throws(() => insert(csv, { ...CHAT_REFERENCE_RULES, allowChatDocuments: false }), /类型不支持引用/);
    const content = insert(docx);
    assert.deepEqual(referenceIds(content), [docx.id]);
    assert.match(contentText(content), /留灯\.docx/);
    assert.equal(assetDisplayName(docx.name), docx.name);
    assert.deepEqual(referenceIds(editContent(content, { start: 0, end: 1 }, [])), []);
    assert.throws(() => insert(docx, { ...CHAT_REFERENCE_RULES, allowChatDocuments: false }), /类型不支持引用/);
    assert.throws(() => insert({ ...docx, name: "other.bin" }), /类型不支持引用/);
    assert.throws(() => insert({ ...docx, size: CHAT_DOCUMENT_MAX_BYTES + 1 }), /8 MiB/);
    for (const kind of ["image", "audio", "video", "text"]) {
      const asset = { ...docx, id: kind, kind, name: kind, type: kind, size: 10 };
      assert.deepEqual(referenceIds(insert(asset)), [kind]);
    }
  }
  // agent DOCX read error codes show concrete Chinese and English guidance
  {
    setActiveLocale("zh-CN");
    assert.match(
      assistantToolText("Cannot parse this file.", undefined, "docx_invalid"),
      /无法解析此 DOCX 文件.*另存为未加密的副本后重试/,
    );
    assert.match(
      assistantToolText("The DOCX file or its internal XML exceeds the read limit.", undefined, "docx_size_limit"),
      /8 MiB.*拆分/,
    );
    setActiveLocale("en-US");
    assert.match(
      assistantToolText("无法解析此文件。", undefined, "docx_invalid"),
      /Cannot parse this DOCX file.*unencrypted copy/,
    );
    assert.match(
      assistantToolText("文档读取结果超过 65,536 字节。", undefined, "docx_text_limit"),
      /64 KiB.*Split the script by scene/,
    );
    assert.match(
      assistantToolText("未找到可读的正文段落或普通表格。", undefined, "docx_empty"),
      /No readable body paragraphs or simple tables.*Convert text/,
    );
    setActiveLocale("zh-CN");
  }
});
