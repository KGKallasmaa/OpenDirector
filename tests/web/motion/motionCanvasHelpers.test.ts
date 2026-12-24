import assert from "node:assert/strict";
import test from "node:test";
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import {
  defaultMotionData,
  MOTION_STYLE_PRESETS,
} from "../../../apps/web/src/features/motion/motionPresets.ts";
import {
  applyMotionCanvasDimensions,
  applyMotionDuration,
  applyMotionTransparentBackground,
  buildMotionHtmlTagAttributes,
  buildMotionLiveTextOverrides,
  commitMotionComposerDraft,
  resolveMotionConnectedInputs,
  runCanvasMotionExport,
} from "../../../apps/web/src/features/motion/motionCanvasHelpers.ts";
import { copyMotionWebDoc, hasWebMotionContent } from "../../../apps/web/src/features/motion/motionWebDoc.ts";
import {
  attachMotionRun,
  detachMotionRunIfIdle,
  getMotionRunSnapshot,
  motionRunKey,
  startMotionExport,
  subscribeMotionRun,
  syncMotionRunPersisted,
  updateMotionRun,
} from "../../../apps/web/src/features/motion/motionRunStore.ts";

test("applyMotionCanvasDimensions updates width, height, and web base dimensions together", () => {
  const base = {
    ...defaultMotionData(),
    web: {
      version: 1 as const,
      baseWidth: 1920,
      baseHeight: 1080,
      theme: { background: "#0b1120", accentColor: "#6366f1", textColor: "#fff" },
      html: '<div data-clip-id="a">Hi</div>',
      css: "",
    },
  };
  const updated = applyMotionCanvasDimensions(base, 1080, 1920);
  assert.equal(updated.width, 1080);
  assert.equal(updated.height, 1920);
  assert.equal(updated.web?.baseWidth, 1080);
  assert.equal(updated.web?.baseHeight, 1920);
  assert.equal(base.width, 1920);
});

test("applyMotionDuration clamps values to 1..300 seconds with 0.1s precision", () => {
  const base = defaultMotionData();
  assert.equal(applyMotionDuration(base, 0.2).duration, 1);
  assert.equal(applyMotionDuration(base, 500).duration, 300);
  assert.equal(applyMotionDuration(base, 8.26).duration, 8.3);
  assert.equal(applyMotionDuration(base, Number.NaN), base);
});

test("applyMotionTransparentBackground toggles transparentBackground and survives copyMotionWebDoc", () => {
  const empty = defaultMotionData();
  const enabled = applyMotionTransparentBackground(empty, true);
  assert.equal(enabled.web?.transparentBackground, true);
  assert.equal(hasWebMotionContent(enabled.web), false);
  assert.equal(copyMotionWebDoc(enabled.web!).transparentBackground, true);

  const disabled = applyMotionTransparentBackground(enabled, false);
  assert.equal(disabled.web?.transparentBackground, undefined);
  assert.equal(copyMotionWebDoc(disabled.web!).transparentBackground, undefined);
});

test("buildMotionLiveTextOverrides and resolveMotionConnectedInputs merge live canvas text", () => {
  const textNode = createNode("text", { x: 0, y: 0 }, { title: "Hook", text: "Updated copy" });
  const motionNode = createNode("motion", { x: 300, y: 0 }, { title: "Intro" });
  const overrides = buildMotionLiveTextOverrides(
    {
      nodes: [textNode, motionNode],
      edges: [
        {
          id: "e1",
          source: textNode.id,
          target: motionNode.id,
          intent: "assembly_input",
          assemblySlotId: "slot-1",
        },
      ],
    },
    motionNode.id,
  );
  assert.deepEqual(overrides, {
    "slot-1": { title: "Hook", content: "Updated copy" },
  });
  const resolved = resolveMotionConnectedInputs(
    [
      {
        id: "slot-1",
        resource: { id: "slot-1", kind: "text", title: "Old", text: "Old copy" },
      },
    ],
    overrides,
  );
  assert.equal(resolved[0].resource.title, "Hook");
  assert.equal(resolved[0].resource.text, "Updated copy");
});

test("buildMotionHtmlTagAttributes emits data-transparent and data-export-mode only when enabled", () => {
  assert.equal(
    buildMotionHtmlTagAttributes({ lang: "zh-CN" }),
    'lang="zh-CN"',
  );
  assert.equal(
    buildMotionHtmlTagAttributes({ lang: "en-US", transparentBackground: true }),
    'lang="en-US" data-transparent="true"',
  );
  assert.equal(
    buildMotionHtmlTagAttributes({
      lang: "zh-CN",
      exportMode: true,
      transparentBackground: true,
    }),
    'lang="zh-CN" data-export-mode="true" data-transparent="true"',
  );
});

test("detachMotionRunIfIdle keeps shared run entry while another subscriber is active and prunes on last unsubscribe", () => {
  const projectId = "proj-detach-test";
  const nodeId = "node-detach-test";
  const key = motionRunKey(projectId, nodeId);
  attachMotionRun({
    projectId,
    nodeId,
    persistedMotion: defaultMotionData(),
  });
  const unsubscribe = subscribeMotionRun(key, () => {});
  detachMotionRunIfIdle(key);
  assert.ok(getMotionRunSnapshot(projectId, nodeId));
  unsubscribe();
  assert.equal(getMotionRunSnapshot(projectId, nodeId), null);
});

test("syncMotionRunPersisted preserves uncommitted prompt, attachments, and style when persisted motion changes", () => {
  const projectId = "proj-sync-preserve";
  const nodeId = "node-sync-preserve";
  const key = motionRunKey(projectId, nodeId);
  const initial = defaultMotionData();
  attachMotionRun({
    projectId,
    nodeId,
    persistedMotion: initial,
  });
  const styleKey = MOTION_STYLE_PRESETS[0].textKey;
  updateMotionRun(key, (prev) => ({
    ...prev,
    aiPrompt: "Neon product launch reveal",
    selectedStyleKey: styleKey,
    attachedRefs: [
      {
        id: "ref-1",
        name: "brand.png",
        thumbDataUrl: "data:image/png;base64,AA==",
        imageDataUrl: "data:image/png;base64,AA==",
      },
    ],
  }));

  const persistedUpdated = applyMotionTransparentBackground(
    applyMotionDuration(initial, 12),
    true,
  );
  const synced = syncMotionRunPersisted({
    projectId,
    nodeId,
    persistedMotion: persistedUpdated,
    notify: true,
  });

  assert.equal(synced.draft.duration, 12);
  assert.equal(synced.draft.web?.transparentBackground, true);
  assert.equal(synced.aiPrompt, "Neon product launch reveal");
  assert.equal(synced.selectedStyleKey, styleKey);
  assert.equal(synced.attachedRefs.length, 1);
  assert.equal(synced.attachedRefs[0].id, "ref-1");

  detachMotionRunIfIdle(key);
});

test("commitMotionComposerDraft rolls back optimistic draft and records actionError on false or rejection", async () => {
  const projectId = "proj-commit-rollback";
  const nodeId = "node-commit-rollback";
  const key = motionRunKey(projectId, nodeId);
  const initial = defaultMotionData();
  attachMotionRun({
    projectId,
    nodeId,
    persistedMotion: initial,
  });
  const t = (messageKey: string) => messageKey;

  const returnedFalse = await commitMotionComposerDraft({
    projectId,
    nodeId,
    updater: (prev) => applyMotionDuration(prev, 12),
    t,
    commitNodeMotion: async () => false,
  });
  assert.equal(returnedFalse, false);
  let snap = getMotionRunSnapshot(projectId, nodeId);
  assert.equal(snap?.draft.duration, initial.duration);
  assert.equal(snap?.actionError, "motion.editor.saveFailed");

  const rejected = await commitMotionComposerDraft({
    projectId,
    nodeId,
    updater: (prev) => applyMotionTransparentBackground(prev, true),
    t,
    commitNodeMotion: async () => {
      throw new Error("revision_conflict");
    },
  });
  assert.equal(rejected, false);
  snap = getMotionRunSnapshot(projectId, nodeId);
  assert.equal(snap?.draft.web?.transparentBackground, undefined);
  assert.equal(snap?.actionError, "revision_conflict");

  detachMotionRunIfIdle(key);
});

test("runCanvasMotionExport skips project write for already-saved download, notifies on failure, and detaches transient entry", async () => {
  const projectId = "proj-export-readonly";
  const motion = {
    ...defaultMotionData(),
    web: {
      version: 1 as const,
      baseWidth: 1920,
      baseHeight: 1080,
      theme: { background: "#0b1120", accentColor: "#6366f1", textColor: "#fff" },
      html: '<div data-clip-id="a">Hi</div>',
      css: "",
    },
  };
  const node = createNode("motion", { x: 0, y: 0 }, { title: "Intro", motion });
  const t = (messageKey: string) => messageKey;

  let commitCalls = 0;
  let downloadedJobId = "";
  const errors: string[] = [];

  await runCanvasMotionExport({
    projectId,
    node,
    mode: "download",
    t,
    commitNodeMotion: async () => {
      commitCalls += 1;
      return false;
    },
    publishNodeMotionResult: async () => true,
    onError: (msg) => errors.push(msg),
    runRenderJobFn: async () => ({ jobId: "job-1" }),
    downloadBlobFn: async (jobId) => {
      downloadedJobId = jobId;
      return new Blob(["mp4"]);
    },
  });

  assert.equal(commitCalls, 0);
  assert.equal(downloadedJobId, "job-1");
  assert.deepEqual(errors, []);
  assert.equal(getMotionRunSnapshot(projectId, node.id), null);

  const failErrors: string[] = [];
  await runCanvasMotionExport({
    projectId,
    node,
    mode: "download",
    t,
    commitNodeMotion: async () => true,
    publishNodeMotionResult: async () => true,
    onError: (msg) => {
      failErrors.push(msg);
    },
    runRenderJobFn: async () => {
      throw new Error("render_boom");
    },
  });

  assert.deepEqual(failErrors, ["render_boom"]);
  assert.equal(getMotionRunSnapshot(projectId, node.id), null);
});

test("composer-unmount to editor-mount handoff preserves typed prompt, uploaded refs, and selected style", () => {
  const projectId = "proj-handoff-preserve";
  const nodeId = "node-handoff-preserve";
  const key = motionRunKey(projectId, nodeId);
  const persisted = defaultMotionData();
  const styleKey = MOTION_STYLE_PRESETS[0].textKey;

  attachMotionRun({ projectId, nodeId, persistedMotion: persisted });
  const unsubscribeComposer = subscribeMotionRun(key, () => {});
  updateMotionRun(key, (prev) => ({
    ...prev,
    aiPrompt: "Kinetic typography title card",
    selectedStyleKey: styleKey,
    attachedRefs: [
      {
        id: "ref-handoff",
        name: "hero.png",
        thumbDataUrl: "data:image/png;base64,AA==",
        imageDataUrl: "data:image/png;base64,AA==",
      },
    ],
  }));

  unsubscribeComposer();
  detachMotionRunIfIdle(key);

  const survived = getMotionRunSnapshot(projectId, nodeId);
  assert.ok(survived);
  assert.equal(survived?.aiPrompt, "Kinetic typography title card");

  const editorSnap = attachMotionRun({
    projectId,
    nodeId,
    persistedMotion: persisted,
    notify: true,
  });
  assert.equal(editorSnap.aiPrompt, "Kinetic typography title card");
  assert.equal(editorSnap.selectedStyleKey, styleKey);
  assert.equal(editorSnap.attachedRefs.length, 1);
  assert.equal(editorSnap.attachedRefs[0].id, "ref-handoff");

  updateMotionRun(key, (prev) => ({
    ...prev,
    aiPrompt: "",
    attachedRefs: [],
    selectedStyleKey: null,
  }));
  detachMotionRunIfIdle(key);
  assert.equal(getMotionRunSnapshot(projectId, nodeId), null);
});

test("runCanvasMotionExport and startMotionExport refuse export while AI generation is active", async () => {
  const projectId = "proj-export-while-generating";
  const persisted = {
    ...defaultMotionData(),
    duration: 6,
    web: {
      version: 1 as const,
      baseWidth: 1920,
      baseHeight: 1080,
      theme: { background: "#0b1120", accentColor: "#6366f1", textColor: "#fff" },
      html: '<div data-clip-id="a">Original</div>',
      css: "",
    },
  };
  const node = createNode("motion", { x: 0, y: 0 }, { title: "Live", motion: persisted });
  const key = motionRunKey(projectId, node.id);
  attachMotionRun({ projectId, nodeId: node.id, persistedMotion: persisted });
  updateMotionRun(key, (prev) => ({
    ...prev,
    generating: true,
    draft: {
      ...prev.draft,
      duration: 9,
      web: {
        ...prev.draft.web!,
        html: '<div data-clip-id="a">Streaming update</div>',
      },
    },
  }));

  let commitCalls = 0;
  let renderCalls = 0;
  const errors: string[] = [];
  const t = (messageKey: string) => messageKey;

  await runCanvasMotionExport({
    projectId,
    node,
    mode: "canvas",
    t,
    commitNodeMotion: async () => {
      commitCalls += 1;
      return true;
    },
    publishNodeMotionResult: async () => true,
    onError: (msg) => {
      errors.push(msg);
    },
    runRenderJobFn: async () => {
      renderCalls += 1;
      return { jobId: "unexpected" };
    },
  });

  await startMotionExport(key, "download", persisted, {
    projectId,
    nodeTitle: node.data.title,
    t,
    persistMotion: async () => {
      commitCalls += 1;
      return true;
    },
    prepareRender: async () => async () => true,
    runRenderJobFn: async () => {
      renderCalls += 1;
      return { jobId: "unexpected" };
    },
  });

  assert.equal(commitCalls, 0);
  assert.equal(renderCalls, 0);
  assert.deepEqual(errors, ["motion.ai.generating"]);
  const snap = getMotionRunSnapshot(projectId, node.id);
  assert.equal(snap?.generating, true);
  assert.equal(snap?.draft.duration, 9);
  assert.equal(snap?.draft.web?.html, '<div data-clip-id="a">Streaming update</div>');

  updateMotionRun(key, (prev) => ({ ...prev, generating: false }));
  detachMotionRunIfIdle(key);
});
