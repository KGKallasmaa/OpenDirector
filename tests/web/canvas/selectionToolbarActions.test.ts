import assert from "node:assert/strict";
import test from "node:test";
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import {
  buildSelectionToolbarModel,
  GROUP_COLORS,
  MAX_PRIMARY_TOOLBAR_ACTIONS,
  type SelectionToolbarActionInput,
  type ToolbarAction,
  type ToolbarMenuOption,
} from "../../../apps/web/src/features/canvas/selectionToolbarActions.ts";
import {
  catalogs,
  type MessageKey,
} from "../../../apps/web/src/i18n/messages.ts";

function makeTranslator(locale: "en-US" | "zh-CN") {
  const catalog = catalogs[locale];
  return (key: MessageKey) => {
    const entry = catalog[key];
    return typeof entry === "string" ? entry : key;
  };
}

function collectActionIds(
  model: NonNullable<ReturnType<typeof buildSelectionToolbarModel>>,
) {
  const primaryIds: string[] = [];
  const optionIds: string[] = [];
  const optionsById = new Map<string, ToolbarMenuOption>();
  const actionsById = new Map<string, ToolbarAction>();

  for (const group of model.groups) {
    for (const action of group.actions) {
      primaryIds.push(action.id);
      actionsById.set(action.id, action);
      for (const option of action.options ?? []) {
        optionIds.push(option.id);
        optionsById.set(option.id, option);
      }
    }
  }
  return { primaryIds, optionIds, actionsById, optionsById };
}

function fullCallbacks(
  invocations: string[],
): Omit<SelectionToolbarActionInput, "node" | "t"> {
  return {
    onTool: (tool) => invocations.push(`tool:${tool}`),
    presets: [
      { value: "multi-camera", label: "Multi-camera" },
      { value: "storyboard", label: "Storyboard" },
    ],
    onPreset: (preset) => invocations.push(`preset:${preset}`),
    onEdit: (mode) => invocations.push(`edit:${mode}`),
    onOutput: () => invocations.push("output"),
    onCaptureFrame: (pos) => invocations.push(`frame:${pos}`),
    onGridSplit: (r, c) => invocations.push(`grid:${r}x${c}`),
    onPreview: () => invocations.push("preview"),
    onDownload: () => invocations.push("download"),
    onAssistant: () => invocations.push("assistant"),
    onExpand: () => invocations.push("expand"),
    onRename: () => invocations.push("rename"),
    onDuplicate: () => invocations.push("duplicate"),
    onDelete: () => invocations.push("delete"),
    onRunWorkflow: () => invocations.push("group:run"),
    onPauseWorkflow: () => invocations.push("group:pause"),
    onCancelPipeline: () => invocations.push("group:cancel"),
    onRetryPipeline: () => invocations.push("group:retry"),
    onForceRerunPipeline: () => invocations.push("group:force"),
    onOpenPipelineDrawer: () => invocations.push("group:drawer"),
    onViewGroupPlan: () => invocations.push("group:plan"),
    onUngroup: () => invocations.push("group:ungroup"),
    onLayout: (layout) => invocations.push(`group:layout:${layout}`),
    onGroupColor: (color) => invocations.push(`group:color:${color}`),
  };
}

test("empty or missing media nodes do not render a post-edit selection toolbar", () => {
  const t = makeTranslator("en-US");
  const emptyImage = createNode("image", { x: 0, y: 0 }, { title: "Empty" });
  const missingVideo = createNode(
    "video",
    { x: 0, y: 0 },
    { title: "Missing", src: "blob:x", assetState: "missing" },
  );
  assert.equal(
    buildSelectionToolbarModel({ node: emptyImage, t, ...fullCallbacks([]) }),
    null,
  );
  assert.equal(
    buildSelectionToolbarModel({ node: missingVideo, t, ...fullCallbacks([]) }),
    null,
  );
});

test("every single node kind converges primary bar to <= 5 controls without losing capabilities", () => {
  const t = makeTranslator("en-US");

  {
    const calls: string[] = [];
    const image = createNode(
      "image",
      { x: 0, y: 0 },
      { title: "Poster", src: "asset://img", assetState: "ready" },
    );
    const model = buildSelectionToolbarModel({
      node: image,
      t,
      ...fullCallbacks(calls),
    });
    assert.ok(model);
    assert.ok(
      model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS,
      `image primaryCount=${model.primaryCount}`,
    );
    const { primaryIds, optionIds, optionsById, actionsById } =
      collectActionIds(model);
    assert.deepEqual(primaryIds, [
      "smart-edit",
      "tools",
      "assistant",
      "preview",
      "more",
    ]);
    for (const expectedTool of [
      "outpaint",
      "image-hd",
      "cutout",
      "panorama",
      "view-control",
      "lighting",
      "multi-camera",
      "storyboard",
      "multi-size",
      "layer-decompose",
      "product-replacement",
      "dynamic-poster",
      "inpainting-remove",
      "composition",
      "grid-split",
      "annotation",
      "download",
      "rename",
      "duplicate",
      "delete",
    ]) {
      assert.ok(
        optionIds.includes(expectedTool),
        `image missing secondary option: ${expectedTool}`,
      );
    }
    actionsById.get("smart-edit")?.run?.();
    optionsById.get("layer-decompose")?.run?.();
    optionsById.get("multi-camera")?.run?.();
    assert.deepEqual(calls, [
      "tool:smart-edit",
      "tool:layer-decompose",
      "preset:multi-camera",
    ]);
    assert.equal(optionsById.get("grid-split")?.grid, true);
  }

  {
    const calls: string[] = [];
    const video = createNode(
      "video",
      { x: 0, y: 0 },
      { title: "Clip", src: "asset://vid", assetState: "ready" },
    );
    const model = buildSelectionToolbarModel({
      node: video,
      t,
      compactVideo: true,
      maskAction: "apply",
      videoToolStatus: (tool) =>
        tool === "video-edit"
          ? { setup: true }
          : tool === "video-compress"
            ? { reason: "Unavailable" }
            : undefined,
      ...fullCallbacks(calls),
    });
    assert.ok(model);
    assert.ok(
      model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS,
      `video primaryCount=${model.primaryCount}`,
    );
    const { primaryIds, optionIds, actionsById, optionsById } =
      collectActionIds(model);
    assert.deepEqual(primaryIds, [
      "video-cut",
      "video-enhance",
      "assistant",
      "preview",
      "more",
    ]);
    for (const id of ["video-cut", "video-enhance", "assistant"]) {
      assert.equal(actionsById.get(id)?.iconOnly, true, id);
      assert.ok(actionsById.get(id)?.label, id);
    }
    const roomy = buildSelectionToolbarModel({
      node: video, t, compactVideo: false, ...fullCallbacks([]),
    });
    assert.ok(roomy);
    const roomyActions = collectActionIds(roomy).actionsById;
    for (const id of ["video-cut", "video-enhance", "assistant"])
      assert.ok(!roomyActions.get(id)?.iconOnly, id);
    assert.equal(optionsById.get("video-edit")?.setup, true);
    assert.equal(optionsById.get("video-compress")?.description, "Unavailable");
    for (const expectedTool of [
      "video-trim",
      "video-crop",
      "capture-first",
      "capture-last",
      "capture-custom",
      "video-upscale",
      "video-frame-interpolation",
      "video-compress",
      "video-extend",
      "video-partial-reshoot",
      "video-edit",
      "video-subtitle-erasure",
      "video-matting",
      "video-mask-composite",
      "video-depth-capture",
      "video-structure-reference",
      "video-blockout",
      "extract-audio",
      "audio-separation",
      "audio-transcribe",
      "download",
      "rename",
      "duplicate",
      "delete",
    ]) {
      assert.ok(
        optionIds.includes(expectedTool),
        `video missing secondary option: ${expectedTool}`,
      );
    }
    optionsById.get("extract-audio")?.run?.();
    optionsById.get("audio-transcribe")?.run?.();
    assert.deepEqual(calls, ["edit:extract-audio", "tool:audio-transcribe"]);
  }

  {
    const audio = createNode(
      "audio",
      { x: 0, y: 0 },
      { title: "Voice", src: "asset://aud", assetState: "ready" },
    );
    const model = buildSelectionToolbarModel({
      node: audio,
      t,
      ...fullCallbacks([]),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds, optionIds } = collectActionIds(model);
    assert.deepEqual(primaryIds, [
      "audio-trim",
      "audio-tools",
      "assistant",
      "preview",
      "more",
    ]);
    assert.ok(optionIds.includes("audio-separation"));
    assert.ok(optionIds.includes("audio-transcribe"));
  }

  {
    const textNode = createNode("text", { x: 0, y: 0 }, { title: "Script" });
    const model = buildSelectionToolbarModel({
      node: textNode,
      t,
      ...fullCallbacks([]),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds, actionsById } = collectActionIds(model);
    assert.deepEqual(primaryIds, ["edit", "assistant", "more", "expand"]);
    assert.equal(actionsById.get("expand")?.ariaHasPopup, "dialog");
  }

  {
    const timeline = createNode("timeline", { x: 0, y: 0 }, { title: "Edit" });
    const model = buildSelectionToolbarModel({
      node: timeline,
      t,
      ...fullCallbacks([]),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds } = collectActionIds(model);
    assert.deepEqual(primaryIds, ["output", "edit", "assistant", "more"]);
  }

  {
    const calls: string[] = [];
    const motion = createNode(
      "motion",
      { x: 0, y: 0 },
      {
        title: "Lower Third",
        motion: {
          width: 1920,
          height: 1080,
          fps: 30,
          duration: 6,
          web: {
            version: 1,
            baseWidth: 1920,
            baseHeight: 1080,
            theme: { background: "#0b1120", accentColor: "#6366f1", textColor: "#ffffff" },
            html: '<div data-clip-id="t1">Hello</div>',
            css: "",
          },
        },
      },
    );
    const model = buildSelectionToolbarModel({
      node: motion,
      t: makeTranslator("zh-CN"),
      ...fullCallbacks(calls),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds, actionsById, optionIds } = collectActionIds(model);
    assert.deepEqual(primaryIds, ["edit", "output", "assistant", "preview", "more"]);
    assert.equal(actionsById.get("edit")?.label, "编辑动效");
    assert.equal(actionsById.get("output")?.label, "导出视频");
    assert.equal(actionsById.get("output")?.disabled, false);
    assert.ok(optionIds.includes("download"));
    actionsById.get("edit")?.run?.();
    actionsById.get("output")?.run?.();
    assert.deepEqual(calls, ["edit:default", "output"]);

    const busyModel = buildSelectionToolbarModel({
      node: motion,
      t: makeTranslator("en-US"),
      outputBusy: true,
      ...fullCallbacks([]),
    });
    assert.ok(busyModel);
    const busyCollected = collectActionIds(busyModel);
    assert.equal(busyCollected.actionsById.get("output")?.disabled, true);
    assert.equal(busyCollected.optionIds.includes("download"), false);
  }

  {
    const emptyMotion = createNode("motion", { x: 0, y: 0 }, { title: "Blank Motion" });
    const model = buildSelectionToolbarModel({
      node: emptyMotion,
      t: makeTranslator("en-US"),
      ...fullCallbacks([]),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds, actionsById, optionIds } = collectActionIds(model);
    assert.deepEqual(primaryIds, ["edit", "output", "assistant", "more"]);
    assert.equal(actionsById.get("output")?.label, "Export video");
    assert.equal(actionsById.get("output")?.disabled, true);
    assert.equal(optionIds.includes("download"), false);
  }

  {
    const group = createNode("group", { x: 0, y: 0 }, { title: "Scene 1" });
    const model = buildSelectionToolbarModel({
      node: group,
      t,
      ...fullCallbacks([]),
    });
    assert.ok(model);
    assert.ok(model.primaryCount <= MAX_PRIMARY_TOOLBAR_ACTIONS);
    const { primaryIds, optionIds } = collectActionIds(model);
    assert.deepEqual(primaryIds, [
      "run-workflow",
      "group-pipeline",
      "group-appearance",
      "more",
    ]);
    for (const expected of [
      "pause-workflow",
      "cancel-pipeline",
      "retry-pipeline",
      "force-rerun-pipeline",
      "pipeline-drawer",
      "view-group-plan",
      "grid",
      "row",
      "column",
      "download",
      "ungroup",
      ...GROUP_COLORS.map(([color]) => `color-${color || "default"}`),
    ]) {
      assert.ok(optionIds.includes(expected), `group missing ${expected}`);
    }
  }
});

test("locked nodes disable mutating actions while keeping safe read-only actions available", () => {
  const t = makeTranslator("en-US");
  const image = createNode(
    "image",
    { x: 0, y: 0 },
    { title: "Locked Poster", src: "asset://img", assetState: "ready" },
  );
  const model = buildSelectionToolbarModel({
    node: image,
    locked: true,
    t,
    ...fullCallbacks([]),
  });
  assert.ok(model);
  const { actionsById, optionsById } = collectActionIds(model);

  assert.equal(actionsById.get("smart-edit")?.disabled, true);
  assert.equal(actionsById.get("smart-edit")?.lockedDisabled, true);
  assert.equal(actionsById.get("tools")?.disabled, true);
  assert.equal(actionsById.get("tools")?.lockedDisabled, true);

  assert.equal(actionsById.get("assistant")?.disabled, undefined);
  assert.equal(actionsById.get("preview")?.disabled, undefined);
  assert.equal(actionsById.get("more")?.disabled, false);
  assert.equal(optionsById.get("download")?.disabled, undefined);
  assert.equal(optionsById.get("rename")?.disabled, true);
  assert.equal(optionsById.get("rename")?.lockedDisabled, true);
  assert.equal(optionsById.get("delete")?.disabled, true);
  assert.equal(optionsById.get("delete")?.lockedDisabled, true);
});
