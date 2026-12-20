import assert from "node:assert/strict";
import test from "node:test";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { buildCanvasArchive, readCanvasArchive } from "../../../apps/web/src/features/library/canvasArchive.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import {
  beginTransaction,
  commitTransaction,
  createHistory,
  executeCommand,
  undo,
  updateTransaction,
  cancelTransaction,
  redo,
} from "../../../apps/web/src/features/canvas/history.ts";
import {
  applyCommand,
  createDocument,
  createNode,
  type CanvasNode,
} from "../../../apps/web/src/features/providers/model.ts";
import type { ModelConfig } from "../../../apps/web/src/backend/rules.ts";
import { presetImageTitles } from "../../../apps/web/src/features/assistant/promptSkill.ts";
import {
  authorFlowChanges,
  canvasKeyAction,
  canvasSelectAllIds,
  connectionDragReleased,
  droppedConnectionTarget,
  mergeFlowSelection,
  placeCreatedNode,
  presetReferenceSources,
  serviceGenerationPlan,
  textGenerationPlan,
  type CanvasKeyAction,
} from "../../../apps/web/src/features/canvas/workspaceInteraction.ts";
import { CanvasPointerGesture } from "../../../apps/web/src/features/canvas/pointerGesture.ts";
import { absolutePosition } from "../../../apps/web/src/features/canvas/geometry.ts";
import {
  alignNodes,
  snapNodePositions,
  prepareNodeSnapping,
} from "../../../apps/web/src/features/canvas/snapping.ts";
import { prepareDragGeometry } from "../../../apps/web/src/features/canvas/dragGeometry.ts";
import {
  polylineIntersectsRect,
  selectionTouchesNode,
} from "../../../apps/web/src/features/canvas/edgeSelection.ts";
import {
  centeredViewport,
  projectSelectionRect,
  selectionPlacement,
  selectionViewport,
  visibleSelectionArea,
  type SelectionChrome,
  selectionBarPlacement,
} from "../../../apps/web/src/features/canvas/selectionPresentation.ts";
import {
  APP_SHORTCUTS,
  SHORTCUT_COMBOS,
  appShortcutsAvailable,
  helpShortcutRows,
  matchesShortcut,
  shortcutAriaKeys,
  shortcutKeys,
  type ShortcutId,
} from "../../../apps/web/src/features/canvas/shortcuts.ts";
import { zhCN } from "../../../apps/web/src/i18n/messages/zh-CN/index.ts";
import type { MessageKey } from "../../../apps/web/src/i18n/types.ts";

// Canvas Interaction
{
  setActiveLocale("zh-CN");

  const key = (
    patch: Partial<Parameters<typeof canvasKeyAction>[0]> = {},
  ) =>
    canvasKeyAction({
      key: "",
      code: "",
      mod: false,
      shift: false,
      editText: false,
      hasSingle: false,
      ...patch,
    });

  const model = (
    kind: ModelConfig["kind"],
    rules: Partial<ModelConfig["inputRules"]> = {},
  ): ModelConfig => ({
    id: `${kind}-model`,
    kind,
    url: "http://127.0.0.1:8010/v1",
    modelId: "fixture/model",
    connectionType: "self_hosted",
    protocol: kind === "agent" ? "openai" : "vllm_omni",
    authMode: "none",
    inputRules: {
      profile: "fixture",
      allowedKinds: ["text", "image", "video", "audio"],
      maxImages: 4,
      maxVideos: 1,
      maxAudios: 1,
      videoModes: ["first_frame", "reference", "continuation"],
      ...rules,
    },
  });

  const ready = (
    kind: "image" | "video" | "audio" | "text",
    data: Record<string, unknown> = {},
  ) =>
    createNode(kind, { x: 0, y: 0 }, {
      ...(kind === "text"
        ? { text: "旁白" }
        : { src: `data:${kind}/x;base64,AA==`, assetState: "ready" as const }),
      ...data,
    });

  test("Canvas Interaction — selection merges flow changes in place and select-all skips folded stack members", () => {
    // selection merges flow changes in place and select-all skips folded stack members
    {
      assert.deepEqual(
        mergeFlowSelection(
          ["a", "b"],
          [
            { id: "c", selected: true },
            { id: "a", selected: false },
            { id: "d", selected: true },
            { id: "d", selected: false },
          ],
        ),
        ["b", "c"],
      );
      const member = createNode("image");
      const loose = createNode("text");
      const stack = createNode("stack", undefined, {
        stack: { nodeIds: [member.id], activeIndex: 0 },
      });
      assert.deepEqual(canvasSelectAllIds([member, loose, stack]), [
        loose.id,
        stack.id,
      ]);
    }
    // a drag inside click slop or after cancel authors nothing; a real drag is one undo step
    {
      const node = createNode("image", { x: 0, y: 0 });
      const move = [
        { type: "position", id: node.id, position: { x: 40, y: 12 } },
      ];
      assert.equal(
        authorFlowChanges(move, { cancelled: false, dragging: true, moved: false }),
        null,
      );
      assert.equal(
        authorFlowChanges(move, { cancelled: true, dragging: true, moved: true }),
        null,
      );
      const authored = authorFlowChanges(move, {
        cancelled: false,
        dragging: true,
        moved: true,
      });
      assert.equal(authored?.type, "batch");
      let history = beginTransaction(
        createHistory({ ...createDocument(), nodes: [node] }),
      );
      history = updateTransaction(
        history,
        applyCommand(history.present, authored!),
      );
      history = commitTransaction(history);
      assert.deepEqual(history.present.nodes[0]!.position, { x: 40, y: 12 });
      assert.equal(history.past.length, 1);
      assert.deepEqual(undo(history).present.nodes[0]!.position, { x: 0, y: 0 });
    }
    // a resize authors one command and keeps the compensating position
    {
      const node = createNode("group", { x: 10, y: 20 });
      const authored = authorFlowChanges(
        [
          {
            type: "dimensions",
            id: node.id,
            dimensions: { width: 800, height: 500 },
            setAttributes: true,
          },
          { type: "position", id: node.id, position: { x: 8, y: 16 } },
          { type: "position", id: "child", position: { x: 1, y: 1 } },
        ],
        { cancelled: false, dragging: false, moved: false },
      );
      assert.deepEqual(authored, {
        type: "resize-node",
        id: node.id,
        width: 800,
        height: 500,
        position: { x: 8, y: 16 },
      });
    }
    // connection drops ignore clicks, cancelled drags, and landings on other nodes
    {
      const start = { x: 10, y: 10 };
      const base = {
        spacePressed: false,
        cancelled: false,
        moved: false,
        start,
        point: { x: 14, y: 10 },
        isValid: false,
        hasEndpoints: true,
      };
      assert.equal(connectionDragReleased(base), false);
      assert.equal(
        connectionDragReleased({ ...base, point: { x: 15, y: 10 } }),
        true,
      );
      assert.equal(
        connectionDragReleased({ ...base, moved: true, point: start }),
        true,
      );
      assert.equal(connectionDragReleased({ ...base, moved: true, spacePressed: true }), false);
      assert.equal(connectionDragReleased({ ...base, moved: true, cancelled: true }), false);
      assert.equal(connectionDragReleased({ ...base, moved: true, isValid: true }), false);
      assert.equal(
        connectionDragReleased({ ...base, moved: true, hasEndpoints: false }),
        false,
      );
      assert.equal(
        droppedConnectionTarget({
          toNodeId: "image",
          groupId: null,
          onPane: false,
          fromNodeId: "source",
          direction: "source",
        }),
        null,
      );
      assert.deepEqual(
        droppedConnectionTarget({
          toNodeId: null,
          groupId: null,
          onPane: true,
          fromNodeId: "source",
          direction: "source",
        }),
        { id: "source", direction: "source" },
      );
      assert.deepEqual(
        droppedConnectionTarget({
          toNodeId: "group",
          groupId: "group",
          onPane: false,
          fromNodeId: "source",
          direction: "target",
        }),
        { id: "source", direction: "target", parentId: "group" },
      );
    }
    // a connected node is placed on the dropped port and then inside its group
    {
      const size = { width: 300, height: 200 };
      const where = { x: 100, y: 80 };
      assert.deepEqual(placeCreatedNode(size, where).position, { x: -50, y: -20 });
      assert.deepEqual(
        placeCreatedNode(size, where, { direction: "source", side: "right" }).position,
        { x: 100, y: -20 },
      );
      assert.deepEqual(
        placeCreatedNode(size, where, { direction: "target", side: "left" }).position,
        { x: -200, y: -20 },
      );
      assert.deepEqual(
        placeCreatedNode(size, where, { direction: "source", side: "top" }).position,
        { x: -50, y: -120 },
      );
      const nested = placeCreatedNode(size, where, { direction: "source", side: "bottom" }, {
        id: "group",
        origin: { x: 30, y: 10 },
      });
      assert.deepEqual(nested, {
        position: { x: -80, y: 70 },
        parentId: "group",
      });
    }
  });

  test("Canvas Interaction — createNode / createDocument", () => {
    // canvas shortcuts map to history, selection, import, and nudges
    {
      assert.deepEqual(key({ key: "z", mod: true }), { type: "history", forward: false });
      assert.deepEqual(key({ key: "z", mod: true, shift: true }), {
        type: "history",
        forward: true,
      });
      assert.deepEqual(key({ key: "y", mod: true }), { type: "history", forward: true });
      assert.equal(key({ key: "a", mod: true })?.type, "select-all");
      assert.equal(key({ key: "o", mod: true })?.type, "import");
      assert.equal(key({ key: "s", mod: true })?.type, "save");
      assert.equal(key({ key: "v", mod: true })?.type, undefined);
      for (const clipboardKey of ["c", "x", "v"])
        assert.equal(key({ key: clipboardKey, mod: true }), null);
      assert.deepEqual(key({ key: "d", mod: true }), { type: "duplicate" });
      assert.deepEqual(key({ key: "g", code: "KeyG", mod: true, shift: true }), {
        type: "group",
        ungroup: true,
      });
      assert.deepEqual(key({ code: "BracketLeft", mod: true }), {
        type: "reorder",
        direction: "backward",
      });
      assert.deepEqual(key({ code: "BracketRight", mod: true, shift: true }), {
        type: "reorder",
        direction: "front",
      });
      assert.deepEqual(key({ key: "ArrowLeft", shift: true }), {
        type: "nudge",
        delta: { x: -10, y: 0 },
      });
      assert.deepEqual(key({ key: "ArrowDown" }), {
        type: "nudge",
        delta: { x: 0, y: 1 },
      });
      assert.equal(key({ key: "Enter", editText: true })?.type, "edit-text");
      assert.equal(key({ key: "Enter" }), null);
      assert.equal(key({ key: "f", hasSingle: true })?.type, "preview");
      assert.equal(key({ key: "t" })?.type, "add-text");
      assert.equal(key({ key: "Delete" })?.type, "delete");

      const node = createNode("image", { x: 5, y: 6 });
      const nudge = key({ key: "ArrowRight" });
      assert.equal(nudge?.type, "nudge");
      const history = executeCommand(
        createHistory({ ...createDocument(), nodes: [node] }),
        { type: "move-nodes", ids: [node.id], delta: nudge!.type === "nudge" ? nudge.delta : { x: 0, y: 0 } },
      );
      assert.deepEqual(history.present.nodes[0]!.position, { x: 6, y: 6 });
      assert.deepEqual(undo(history).present.nodes[0]!.position, { x: 5, y: 6 });
    }
    // image generation can submit with just a preset and keeps its draft prompt empty
    {
      const image = model("image");
      const node = createNode("image", undefined, {
        settings: {
          ...generationDefaults("image"),
          modelConfigId: image.id,
          imagePreset: "four-view",
          resolution: "auto",
          aspectRatio: "auto",
        },
      });
      const input = {
        document: createDocument(),
        node,
        incoming: [],
        models: [image],
        assets: [],
      };
      assert.equal(serviceGenerationPlan(input).status, "blocked");
      const plan = serviceGenerationPlan({
        ...input,
        promptPrefix: "Generate a character four-view sheet.",
      });
      assert.equal(plan.status, "ready", plan.status === "blocked" ? (plan.message ?? "") : "");
      if (plan.status === "ready") assert.equal(plan.request.prompt, "");
    }
  });

  test("generation submission marks unused inputs context-only and keeps one audio run", () => {
    const video = model("video");
    const first = ready("image");
    const extra = ready("image");
    const caption = ready("text");
    const node = createNode("video", { x: 20, y: 30 }, {
      title: "镜头",
      prompt: "推进",
      promptContent: [
        { type: "text", text: "推进" },
        {
          type: "reference",
          binding: "asset",
          assetId: "pin",
          name: "定妆",
          fingerprint: "abc",
        },
      ],
      settings: {
        ...generationDefaults("video"),
        modelConfigId: video.id,
        prompt: "推进",
        videoMode: "first-last",
        firstFrameNodeId: first.id,
        resolution: "auto",
        aspectRatio: "auto",
        count: 2,
        voiceName: "voice_1",
      },
    });
    const document = {
      ...createDocument("短片"),
      nodes: [first, extra, caption, node],
    };
    const plan = serviceGenerationPlan({
      document,
      node,
      incoming: [first, extra, caption],
      models: [video],
      assets: [{ id: "pin", kind: "image" }],
    });
    assert.equal(plan.status, "ready");
    if (plan.status !== "ready") return;
    assert.equal(plan.count, 2);
    assert.equal(plan.request.videoMode, "first_frame");
    assert.equal(plan.request.voice, "voice_1");
    assert.equal(plan.request.durationSeconds, undefined);
    assert.equal(plan.label, "推进");
    assert.deepEqual(
      plan.request.references.map((item) => [item.title, item.contextOnly]),
      [
        [first.data.title, false],
        [extra.data.title, true],
        [caption.data.title, false],
        ["定妆", true],
      ],
    );
    assert.deepEqual(Object.keys(plan.origin.referenceInputs ?? {}).sort(), [
      caption.id,
      first.id,
    ].sort());

    const speech = model("audio", { allowedKinds: ["text"], videoModes: [] });
    const voice = createNode("audio", undefined, {
      title: "旁白",
      prompt: "你好",
      settings: {
        ...generationDefaults("audio"),
        modelConfigId: speech.id,
        prompt: "你好",
        count: 4,
        audioMode: "tts",
        voiceName: "voice_1",
      },
    });
    const audioPlan = serviceGenerationPlan({
      document,
      node: voice,
      incoming: [],
      models: [speech],
      assets: [],
    });
    assert.equal(audioPlan.status, "ready");
    if (audioPlan.status !== "ready") return;
    assert.equal(audioPlan.count, 1);
    assert.equal(audioPlan.request.voice, "voice_1");
    assert.equal(audioPlan.request.kind, "audio");

    const blocked = serviceGenerationPlan({
      document,
      node: createNode("image", undefined, {
        settings: {
          ...generationDefaults("image"),
          modelConfigId: model("image").id,
          resolution: "auto",
        },
      }),
      incoming: [],
      models: [model("image")],
      assets: [],
    });
    assert.equal(blocked.status, "blocked");
    if (blocked.status === "blocked") assert.match(blocked.message ?? "", /生成要求/);

    assert.throws(
      () =>
        serviceGenerationPlan({
          document,
          node,
          incoming: [first],
          models: [video],
          assets: [],
        }),
      /固定参考元数据/,
    );
  });

  test("run-before precheck counts pinned images that have no follow node", () => {
    const image = model("image", { maxImages: 8, allowedKinds: ["text", "image"] });
    const pins = Array.from({ length: 9 }, (_, index) => ({
      id: `pin-${index}`,
      kind: "image" as const,
    }));
    const pinnedNode = (count: number) =>
      createNode("image", undefined, {
        prompt: "海边短片",
        promptContent: [
          { type: "text", text: "海边短片" },
          ...pins.slice(0, count).map((pin, index) => ({
            type: "reference" as const,
            binding: "asset" as const,
            assetId: pin.id,
            name: `参考${index}`,
            fingerprint: `fp-${index}`,
          })),
        ],
        settings: {
          ...generationDefaults("image"),
          modelConfigId: image.id,
          prompt: "海边短片",
          resolution: "auto",
          aspectRatio: "auto",
        },
      });
    const overNode = pinnedNode(9);
    const over = serviceGenerationPlan({
      document: { ...createDocument("预检"), nodes: [overNode] },
      node: overNode,
      incoming: [],
      models: [image],
      assets: pins,
    });
    assert.equal(over.status, "blocked");
    if (over.status === "blocked")
      assert.equal(over.message, "参考图片超过当前模型上限（8 个）。");

    const withinNode = pinnedNode(8);
    const within = serviceGenerationPlan({
      document: { ...createDocument("预检"), nodes: [withinNode] },
      node: withinNode,
      incoming: [],
      models: [image],
      assets: pins.slice(0, 8),
    });
    assert.equal(within.status, "ready");

    // A follow node that is the same asset as one pin must not be counted twice.
    const follow = ready("image", { backendAssetId: "pin-0", title: "同一张" });
    const mixedNode = pinnedNode(8);
    const mixed = serviceGenerationPlan({
      document: { ...createDocument("预检"), nodes: [follow, mixedNode] },
      node: mixedNode,
      incoming: [follow],
      models: [image],
      assets: pins.slice(0, 8),
    });
    assert.equal(mixed.status, "ready");
    const sources = presetReferenceSources({
      node: mixedNode,
      incoming: [follow],
      assets: pins.slice(0, 8),
    });
    assert.ok(mixedNode.data.settings);
    assert.equal(presetImageTitles(mixedNode.data.settings, sources, image).length, 8);

    const distinctFollow = ready("image", { backendAssetId: "follow-extra" });
    const overflow = serviceGenerationPlan({
      document: { ...createDocument("预检"), nodes: [distinctFollow, mixedNode] },
      node: mixedNode,
      incoming: [distinctFollow],
      models: [image],
      assets: pins.slice(0, 8),
    });
    assert.equal(overflow.status, "blocked");
    if (overflow.status === "blocked")
      assert.equal(overflow.message, "参考图片超过当前模型上限（8 个）。");
  });

  test("a text node submits its agent settings and refuses to run without one", () => {
    const agent = model("agent", { allowedKinds: ["text"], maxImages: 0, videoModes: [] });
    const node = createNode("text", undefined, {
      title: "大纲",
      prompt: "写一幕",
      text: "旧稿",
      agentSettings: { modelConfigId: agent.id, thinking: "low", maxTokens: 1000 },
    });
    const document = { ...createDocument("短片"), nodes: [node] };
    const plan = textGenerationPlan({
      document,
      node,
      incoming: [],
      models: [agent],
      assets: [],
    });
    assert.equal(plan.status, "ready");
    if (plan.status !== "ready") return;
    assert.equal(plan.request.kind, "text");
    assert.equal(plan.request.videoMode, "first_frame");
    assert.equal(plan.request.thinking, "low");
    assert.equal(plan.request.maxTokens, 1000);
    assert.equal(plan.request.prompt, "写一幕");
    assert.equal(plan.origin.text, "旧稿");
    assert.equal(plan.label, "大纲");

    const missing = textGenerationPlan({
      document,
      node,
      incoming: [],
      models: [],
      assets: [],
    });
    assert.equal(missing.status, "blocked");
    if (missing.status === "blocked") assert.match(missing.message ?? "", /Agent/);
  });

  test("placed nodes, connections, and history survive a canvas archive round trip", async () => {
    const source = createNode("text", { x: 0, y: 0 }, { text: "第一场", title: "场次" });
    const target = createNode("image", { x: 0, y: 0 }, {
      title: "画面",
      prompt: "雨",
      settings: { ...generationDefaults("image"), prompt: "雨" },
    });
    const placed = placeCreatedNode(target, { x: 480, y: 200 }, {
      direction: "source",
      side: "right",
    });
    target.position = placed.position;
    assert.deepEqual(target.position, { x: 480, y: 50 });
    let document = {
      ...createDocument("导出"),
      nodes: [source, target],
    };
    document = applyCommand(document, {
      type: "add-edge",
      edge: {
        id: "edge-1",
        source: source.id,
        target: target.id,
      },
    });
    const nudge = key({ key: "ArrowUp", shift: true });
    assert.equal(nudge?.type, "nudge");
    document = applyCommand(document, {
      type: "move-nodes",
      ids: [target.id],
      delta: nudge!.type === "nudge" ? nudge.delta : { x: 0, y: 0 },
    });
    const moved = document.nodes.find((node) => node.id === target.id);
    assert.deepEqual(moved?.position, { x: 480, y: 40 });
    const archive = await buildCanvasArchive(document, {
      now: new Date("2026-11-06T00:00:00.000Z"),
    });
    const imported = await readCanvasArchive(archive.blob);
    const image = imported.document.nodes.find((node) => node.id === target.id);
    assert.equal(imported.document.title, "导出");
    assert.deepEqual(image?.position, { x: 480, y: 40 });
    assert.equal(image?.data.prompt, "雨");
    assert.equal(image?.data.settings?.prompt, "雨");
    assert.deepEqual(
      imported.document.edges.map((edge) => [edge.source, edge.target]),
      [[source.id, target.id]],
    );
  });
}

// Canvas Pointer Gesture
{
  test("Canvas Pointer Gesture — a drag returning to its origin remains a drag; the next real click is immediately usable", () => {
    // a drag returning to its origin remains a drag; the next real click is immediately usable
    {
      const pointer = new CanvasPointerGesture();
      pointer.begin(1, 100, 100, true, false);
      pointer.move(1, 190, 100);
      pointer.end(1, 101, 100);
      assert.equal(pointer.moved, true);
      assert.equal(pointer.blocksClick(1), true);
      pointer.begin(1, 101, 100, true, false);
      pointer.end(1, 101, 100);
      assert.equal(pointer.blocksClick(1), false);
      // A browser's accumulated double-click count must not turn drag + click into edit.
      assert.equal(pointer.blocksClick(2), false);
      assert.equal(pointer.blocksDoubleClick(), true);
      pointer.begin(1, 101, 100, true, false);
      pointer.end(1, 101, 100);
      assert.equal(pointer.blocksDoubleClick(), false);
    }
    // four screen pixels of click slop are independent of canvas zoom
    {
      for (const distance of [0, 3, 4, 4.1, 20]) {
        const pointer = new CanvasPointerGesture();
        pointer.begin(2, 20, 20, true, false);
        pointer.end(2, 20 + distance, 20);
        assert.equal(pointer.blocksClick(1), distance > 4);
      }
    }
    // hand clicks allow selection and node editing, while pan drags and cancellations suppress activation
    {
      const pointer = new CanvasPointerGesture();
      pointer.begin(1, 0, 0, true, true);
      pointer.end(1, 0, 0);
      assert.equal(pointer.blocksClick(1), false);
      assert.equal(pointer.blocksDoubleClick(), true);
      assert.equal(pointer.blocksClick(0), false);
      pointer.begin(1, 0, 0, true, true);
      pointer.end(1, 0, 0);
      assert.equal(pointer.blocksDoubleClick(true), false);
      pointer.begin(1, 0, 0, true, true);
      pointer.move(1, 25, 10);
      pointer.end(1, 0, 0);
      assert.equal(pointer.blocksClick(1), true);
      assert.equal(pointer.blocksDoubleClick(true), true);
      pointer.begin(1, 0, 0, true, false);
      pointer.cancel();
      pointer.end(1, 0, 0);
      assert.equal(pointer.cancelled, true);
      assert.equal(pointer.blocksClick(1), true);
      pointer.begin(1, 0, 0, false, false);
      pointer.end(1, 30, 0);
      assert.equal(pointer.blocksClick(1), false);
    }
    // unrelated pointers and late moves cannot turn a completed click into a drag
    {
      const pointer = new CanvasPointerGesture();
      pointer.begin(5, 0, 0, true, false);
      pointer.move(6, 100, 100);
      pointer.end(6, 100, 100);
      assert.equal(pointer.active, true);
      assert.equal(pointer.moved, false);
      pointer.end(5, 0, 0);
      pointer.move(5, 200, 200);
      assert.equal(pointer.blocksClick(1), false);
    }
    // cancelling a canvas move restores authored positions without consuming undo or viewport movement
    {
      const document = createDocument();
      const node = createNode("image", { x: 10, y: 20 });
      document.nodes = [node];
      let history = beginTransaction(createHistory(document));
      history = executeCommand(history, {
        type: "move-nodes",
        ids: [node.id],
        delta: { x: 50, y: 80 },
      });
      history = executeCommand(history, {
        type: "viewport",
        viewport: { x: 50, y: 10, zoom: 0.5 },
      });
      history = commitTransaction(cancelTransaction(history));
      assert.deepEqual(history.present.nodes[0]?.position, { x: 10, y: 20 });
      assert.deepEqual(history.present.viewport, { x: 50, y: 10, zoom: 0.5 });
      assert.equal(history.past.length, 0);
    }
  });
}

// Canvas Snapping
{
  const node = (
    x: number,
    y: number,
    extra: Partial<CanvasNode> = {},
  ): CanvasNode => ({
    ...createNode("image", { x, y }),
    width: 100,
    height: 100,
    ...extra,
  });
  const options = { zoom: 1, objects: true, grid: false };

  test("Canvas Snapping — node / snapNodePositions", () => {
    // object snapping uses screen-pixel tolerance at different zoom levels and aligns all anchors
    {
      const moving = node(0, 0),
        target = node(200, 400);
      for (const zoom of [0.25, 1, 2]) {
        const result = snapNodePositions(
          [moving, target],
          [{ id: moving.id, position: { x: 200 - 4 / zoom, y: 250 } }],
          { ...options, zoom },
        );
        assert.equal(result.positions[0]!.position.x, 200);
        assert.equal(result.guides.find((g) => g.axis === "x")?.coordinate, 200);
      }
      const centered = snapNodePositions(
        [moving, target],
        [{ id: moving.id, position: { x: 153, y: 296 } }],
        options,
      );
      assert.deepEqual(centered.positions[0]!.position, { x: 150, y: 300 });
    }
    // hysteresis retains a guide until eight screen pixels then releases; bypass disables grid and object snapping
    {
      const moving = node(0, 0),
        target = node(200, 400),
        nodes = [moving, target];
      const first = snapNodePositions(
        nodes,
        [{ id: moving.id, position: { x: 203, y: 250 } }],
        options,
      );
      const retained = snapNodePositions(
        nodes,
        [{ id: moving.id, position: { x: 207, y: 250 } }],
        { ...options, previous: first.guides },
      );
      assert.equal(retained.positions[0]!.position.x, 200);
      const released = snapNodePositions(
        nodes,
        [{ id: moving.id, position: { x: 209, y: 250 } }],
        { ...options, previous: retained.guides },
      );
      assert.equal(released.positions[0]!.position.x, 209);
      assert.equal(released.guides.length, 0);
      const bypassed = snapNodePositions(
        nodes,
        [{ id: moving.id, position: { x: 203, y: 250 } }],
        { ...options, grid: true, bypass: true, previous: first.guides },
      );
      assert.deepEqual(bypassed.positions[0]!.position, { x: 203, y: 250 });
      assert.equal(bypassed.guides.length, 0);
    }
    // group drag carries descendants once, excludes internal anchors, and preserves multi-selection spacing
    {
      const parent = node(100, 100, { type: "group", width: 300, height: 300 });
      const child = node(20, 30, { parentId: parent.id });
      const sibling = node(600, 100),
        target = node(900, 500);
      const proposed = [
        { id: parent.id, position: { x: 104, y: 103 } },
        { id: child.id, position: child.position },
        { id: sibling.id, position: { x: 604, y: 103 } },
      ];
      const result = snapNodePositions(
        [parent, child, sibling, target],
        proposed,
        options,
      );
      assert.equal(result.positions.length, 2);
      assert.equal(
        result.positions[1]!.position.x - result.positions[0]!.position.x,
        500,
      );
      assert.ok(result.guides.every((g) => g.targetId === target.id));
      const nested = snapNodePositions(
        [parent, child, target],
        [{ id: child.id, position: { x: 798, y: 30 } }],
        options,
      );
      assert.equal(nested.positions[0]!.position.x, 800); // 900 in document space, 800 within parent.
    }
    // locked ancestors prevent moving descendants; grid snapping is optional and shared by the selection
    {
      const parent = node(0, 0, { type: "group", locked: true });
      const child = node(20, 20, { parentId: parent.id });
      const a = node(300, 300),
        b = node(450, 300);
      const changes = [
        { id: child.id, position: { x: 30, y: 30 } },
        { id: a.id, position: { x: 310, y: 313 } },
        { id: b.id, position: { x: 460, y: 313 } },
      ];
      const result = snapNodePositions([parent, child, a, b], changes, {
        ...options,
        objects: false,
        grid: true,
      });
      assert.deepEqual(
        result.positions.map((p) => p.position),
        [
          { x: 306, y: 306 },
          { x: 456, y: 306 },
        ],
      );
    }
    // snapped drag remains one undo transaction and redo restores aligned geometry
    {
      const a = node(0, 0),
        b = node(200, 400);
      let history = beginTransaction(
        createHistory({ ...createDocument(), nodes: [a, b] }),
      );
      for (const x of [160, 180, 197]) {
        const result = snapNodePositions(
          history.present.nodes,
          [{ id: a.id, position: { x, y: 200 } }],
          options,
        );
        history = executeCommand(history, {
          type: "batch",
          commands: result.positions.map(({ id, position }) => ({
            type: "update-node",
            id,
            patch: { position },
          })),
        });
      }
      history = commitTransaction(history);
      assert.equal(history.past.length, 1);
      assert.equal(history.present.nodes[0]!.position.x, 200);
      assert.deepEqual(undo(history).present.nodes[0]!.position, a.position);
      assert.deepEqual(redo(undo(history)).present.nodes, history.present.nodes);
    }
  });

  test("alignment converts document space to parent space and distribution handles unequal node sizes", () => {
    const group = node(1000, 700, { type: "group", width: 700, height: 500 });
    const a = node(0, 0, { parentId: group.id }),
      b = node(200, 100, { parentId: group.id, width: 200 }),
      c = node(1600, 700);
    const aligned = alignNodes([group, a, b, c], [a.id, b.id, c.id], "top");
    assert.ok(
      aligned
        .filter((n) => n.id !== group.id)
        .every((n) => absolutePosition(n, aligned).y === 700),
    );
    const distributed = alignNodes(
      [group, a, b, c],
      [a.id, b.id, c.id],
      "horizontal",
    );
    assert.equal(absolutePosition(distributed[2]!, distributed).x, 1250);
    const locked = alignNodes(
      [{ ...group, locked: true }, a, b, c],
      [a.id, b.id, c.id],
      "left",
    );
    assert.deepEqual(locked[1]!.position, a.position);
  });
}

// Drag Geometry
{
  const options = { zoom: 1, objects: true, grid: false };

  test("Drag Geometry — createNode", () => {
    // drag bounds follow nested parents without modifying document positions or node data
    {
      const group = createNode("group", { x: 100, y: 200 });
      const child = {
        ...createNode("image", { x: 20, y: 30 }),
        parentId: group.id,
      };
      const inner = {
        ...createNode("group", { x: 50, y: 60 }),
        parentId: group.id,
      };
      const nested = {
        ...createNode("image", { x: 10, y: 15 }),
        parentId: inner.id,
      };
      const other = createNode("image", { x: 900, y: 900 });
      const nodes = [group, child, inner, nested, other];
      const before = structuredClone(nodes);
      const bounds = prepareDragGeometry(nodes);
      const first = bounds([{ id: group.id, position: { x: 150, y: 300 } }]);
      assert.equal(first.has(other.id), false);
      assert.deepEqual(first.get(child.id), {
        x: 170,
        y: 330,
        width: child.width,
        height: child.height,
      });
      assert.deepEqual(first.get(nested.id), {
        x: 210,
        y: 375,
        width: nested.width,
        height: nested.height,
      });
      const next = bounds([{ id: child.id, position: { x: 40, y: 50 } }]);
      assert.equal(next.size, 1);
      assert.deepEqual(next.get(child.id), {
        x: 140,
        y: 250,
        width: child.width,
        height: child.height,
      });
      assert.deepEqual(nodes, before);
      assert.equal(bounds([]).size, 0);
    }
    // cached snapping retains the existing guide hysteresis and moving-root policy across samples
    {
      const group = createNode("group", { x: 0, y: 0 });
      const child = {
        ...createNode("image", { x: 10, y: 20 }),
        parentId: group.id,
      };
      const other = createNode("image", { x: 700, y: 400 });
      const nodes = [group, child, other];
      const solve = prepareNodeSnapping(nodes, [group.id, child.id]);
      let previous = [] as ReturnType<typeof solve>["guides"];
      for (const [x, y] of [
        [397, 150],
        [402, 200],
        [409, 250],
      ]) {
        const proposed = [
          { id: group.id, position: { x, y } },
          { id: child.id, position: { x: 60, y: 70 } },
        ];
        const result = solve(proposed, { ...options, previous });
        assert.deepEqual(
          result,
          snapNodePositions(nodes, proposed, { ...options, previous }),
        );
        assert.deepEqual(
          result.positions.map((item) => item.id),
          [group.id],
        );
        previous = result.guides;
      }
      const bypassed = solve([{ id: group.id, position: { x: 404, y: 210 } }], {
        ...options,
        bypass: true,
      });
      assert.deepEqual(bypassed, {
        positions: [{ id: group.id, position: { x: 404, y: 210 } }],
        guides: [],
      });
    }
  });
}

// Edge Selection
{
  const box = { x: 10, y: 10, width: 20, height: 20 };
  const domRect = (rect: typeof box) => ({
    ...rect,
    left: rect.x,
    top: rect.y,
    right: rect.x + rect.width,
    bottom: rect.y + rect.height,
    toJSON: () => rect,
  });
  function selectionRoot(nodes: (typeof box)[]) {
    const origin = domRect({ x: 0, y: 0, width: 1000, height: 1000 });
    return {
      getBoundingClientRect: () => origin,
      querySelectorAll: () =>
        nodes.map((node) => ({ getBoundingClientRect: () => domRect(node) })),
    } as unknown as HTMLElement;
  }
  test("Edge Selection — marquee hits crossings even when no endpoint is in the box", () => {
    // marquee hits crossings even when no endpoint is in the box
    {
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 0, y: 20 },
            { x: 40, y: 20 },
          ],
          box,
        ),
        true,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 20, y: 0 },
            { x: 20, y: 40 },
          ],
          box,
        ),
        true,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 40, y: 40 },
            { x: 0, y: 0 },
          ],
          box,
        ),
        true,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 18, y: 18 },
            { x: 22, y: 22 },
          ],
          box,
        ),
        true,
      );
    }
    // a curve bounding box alone does not select the edge
    {
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 0, y: 0 },
            { x: 40, y: 0 },
            { x: 40, y: 40 },
          ],
          box,
        ),
        false,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 0, y: 5 },
            { x: 40, y: 5 },
          ],
          box,
        ),
        false,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 0, y: 0 },
            { x: 9, y: 9 },
          ],
          box,
        ),
        false,
      );
    }
    // a marquee that reaches a selectable node leaves edges to node selection
    {
      const root = selectionRoot([{ x: 100, y: 100, width: 80, height: 60 }]);
      assert.equal(
        selectionTouchesNode(root, { x: 80, y: 80, width: 40, height: 40 }),
        true,
      );
      assert.equal(
        selectionTouchesNode(root, { x: 120, y: 120, width: 10, height: 10 }),
        true,
      );
      assert.equal(
        selectionTouchesNode(root, { x: 0, y: 0, width: 100, height: 100 }),
        false,
      );
      // A click has no area and never hands the gesture to nodes or edges.
      assert.equal(
        selectionTouchesNode(root, { x: 120, y: 120, width: 0, height: 10 }),
        false,
      );
    }
    // marquee includes touching edges and degenerate segments
    {
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 0, y: 10 },
            { x: 40, y: 10 },
          ],
          box,
        ),
        true,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 20, y: 20 },
            { x: 20, y: 20 },
          ],
          box,
        ),
        true,
      );
      assert.equal(
        polylineIntersectsRect(
          [
            { x: 5, y: 5 },
            { x: 5, y: 5 },
          ],
          box,
        ),
        false,
      );
    }
  });
}

// Canvas Selection Presentation
{
  test("Canvas Selection Presentation — selectionPlacement", () => {
    // a floating chat only changes the usable area when it covers the selection or its controls
    {
      const chrome = {
        safe: { x: 80, y: 72, width: 1200, height: 700 },
        toolbar: { width: 160, height: 32 },
        composer: { width: 300, height: 100 },
      };
      const node = { x: 370, y: 200, width: 160, height: 130 };
      const view = { x: 0, y: 0, zoom: 1 };
      const away = { x: 850, y: 100, width: 410, height: 480 };
      assert.equal(visibleSelectionArea(node, view, chrome, null), chrome.safe);
      assert.equal(visibleSelectionArea(node, view, chrome, away), chrome.safe);
      const overlap = { x: 440, y: 355, width: 480, height: 360 };
      const safe = visibleSelectionArea(node, view, chrome, overlap);
      assert.notEqual(safe, chrome.safe, "the composer alone intersects chat");
      const target = selectionViewport(node, view, { ...chrome, safe });
      const placed = selectionPlacement(node, target, { ...chrome, safe });
      assert.equal(target.zoom, view.zoom);
      assert.ok(placed.composer.left + chrome.composer.width <= overlap.x);
      const wideOverlay = { x: 80, y: 250, width: 1200, height: 165 };
      const below = visibleSelectionArea(node, view, chrome, wideOverlay);
      assert.equal(below.y, wideOverlay.y + wideOverlay.height, "can use space below a wide panel");
    }
    // selection fits node and both fixed-size controls without changing authored geometry
    {
      const node = { x: 840, y: 620, width: 720, height: 480 };
      const before = { ...node };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 900, height: 570 },
        toolbar: { width: 880, height: 46 },
        composer: { width: 680, height: 270 },
      };
      const viewport = selectionViewport(node, { x: 0, y: 0, zoom: 1.2 }, chrome);
      const placed = selectionPlacement(node, viewport, chrome);
      assert.deepEqual(node, before);
      assert.ok(viewport.zoom < 1.2);
      assert.ok(placed.toolbar.top >= chrome.safe.y - 0.001);
      assert.ok(
        placed.composer.top + chrome.composer.height <=
          chrome.safe.y + chrome.safe.height + 0.001,
      );
      assert.ok(placed.toolbar.left >= chrome.safe.x);
      assert.ok(
        placed.toolbar.left + chrome.toolbar.width <=
          chrome.safe.x + chrome.safe.width,
      );
      assert.equal(placed.visible, true);
      assert.deepEqual(selectionViewport(node, viewport, chrome), viewport);
    }
    // opening a right sidebar reserves the right side; closing never zooms in or recenters a contained selection
    {
      const node = { x: 350, y: 160, width: 300, height: 200 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 560, height: 570 },
        toolbar: { width: 550, height: 44 },
        composer: { width: 560, height: 220 },
      };
      const fitted = selectionViewport(node, { x: 0, y: 0, zoom: 1 }, chrome);
      const placed = selectionPlacement(node, fitted, chrome);
      assert.equal(placed.composer.left, 80);
      assert.equal(fitted.zoom, 1);
      assert.deepEqual(
        selectionViewport(node, fitted, {
          ...chrome,
          safe: { ...chrome.safe, width: 1100 },
        }),
        fitted,
      );
    }
    // manual pan tracks anchored controls without forcing viewport; offscreen selection hides controls
    {
      const node = { x: 0, y: 0, width: 300, height: 200 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 900, height: 570 },
        toolbar: { width: 0, height: 0 },
        composer: { width: 680, height: 240 },
      };
      const viewport = { x: 350, y: 120, zoom: 0.7 };
      const initial = selectionPlacement(node, viewport, chrome);
      const dragged = selectionPlacement({ ...node, y: 100 }, viewport, chrome);
      assert.equal(dragged.composer.top - initial.composer.top, 70);
      assert.equal(
        selectionPlacement(node, { ...viewport, x: -900 }, chrome).visible,
        false,
      );
      assert.deepEqual(viewport, { x: 350, y: 120, zoom: 0.7 });
    }
    // toolbar never rises above the safe area into the top bar (#513)
    {
      const node = { x: 40, y: 80, width: 300, height: 300 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 1400, height: 850 },
        toolbar: { width: 1260, height: 36 },
        composer: { width: 0, height: 0 },
      };
      // After a drag or manual pan the viewport is deliberately not refitted.
      for (const viewport of [
        { x: 30, y: 24, zoom: 1 },
        { x: 0, y: -60, zoom: 1 },
        { x: 0, y: 0, zoom: 0.5 },
        { x: 0, y: 0, zoom: 1.5 },
      ]) {
        const placed = selectionPlacement(node, viewport, chrome);
        assert.ok(placed.toolbar.top >= chrome.safe.y, JSON.stringify(viewport));
        assert.equal(placed.visible, true);
      }
      // A fitted selection keeps the ordinary anchored position above the node.
      const fitted = selectionViewport(node, { x: 0, y: 0, zoom: 1 }, chrome);
      const placed = selectionPlacement(node, fitted, chrome);
      assert.equal(placed.toolbar.top, node.y * fitted.zoom + fitted.y - 32 - 8 - 36);
      assert.ok(placed.toolbar.top >= chrome.safe.y);
      // Far below the top bar the toolbar still follows the node exactly.
      assert.equal(
        selectionPlacement(node, { x: 0, y: 400, zoom: 1 }, chrome).toolbar.top,
        80 + 400 - 32 - 8 - 36,
      );
    }
  });

  test("Canvas Selection Presentation — a clamped toolbar leaves the selected node title and history control reachable (#693)", () => {
    // a clamped toolbar leaves the selected node title and history control reachable (#693)
    {
      const node = { x: 240, y: 118, width: 300, height: 300 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 1100, height: 850 },
        toolbar: { width: 500, height: 36 },
        composer: { width: 0, height: 0 },
      };
      const view = { x: 0, y: 0, zoom: 1 };
      assert.ok(selectionPlacement(node, view, chrome).toolbar.top > node.y + node.height);
      const withComposer = { ...chrome, composer: { width: 500, height: 300 } };
      const placement = selectionPlacement(node, { ...view, y: -50 }, withComposer);
      assert.ok(placement.toolbar.top >= node.y - 50 + 40);
      assert.ok(placement.toolbar.top + withComposer.toolbar.height < placement.composer.top);
    }
    // fitting a distant node preserves its screen center while reducing zoom
    {
      const node = { x: 10000, y: 8000, width: 600, height: 600 };
      const view = { x: 640 - 10300, y: 200 - 8000, zoom: 1 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 1180, height: 570 },
        toolbar: { width: 700, height: 46 },
        composer: { width: 680, height: 250 },
      };
      const fitted = selectionViewport(node, view, chrome);
      assert.ok(fitted.zoom < 1);
      assert.equal((node.x + node.width / 2) * fitted.zoom + fitted.x, 640);
    }
    // canvas-sized composer participates in fitting at the same zoom as its node
    {
      const node = { x: 10000, y: 8000, width: 300, height: 300 };
      const before = { ...node };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 500, height: 430 },
        toolbar: { width: 480, height: 44 },
        composer: { width: 680, height: 250 },
        scaleComposer: true,
      };
      const fitted = selectionViewport(node, { x: 0, y: 0, zoom: 1.2 }, chrome);
      const placed = selectionPlacement(node, fitted, chrome);
      assert.ok(fitted.zoom < 1.2);
      assert.ok(placed.toolbar.top >= chrome.safe.y - 1e-6);
      assert.ok(placed.composer.left >= chrome.safe.x - 1e-6);
      assert.ok(
        placed.composer.left + chrome.composer.width * fitted.zoom <=
          chrome.safe.x + chrome.safe.width + 1e-6,
      );
      assert.ok(
        placed.composer.top + chrome.composer.height * fitted.zoom <=
          chrome.safe.y + chrome.safe.height + 1e-6,
      );
      const repeated = selectionViewport(node, fitted, chrome);
      assert.ok(Math.abs(repeated.zoom - fitted.zoom) < 1e-9);
      assert.ok(Math.abs(repeated.x - fitted.x) < 1e-6);
      assert.ok(Math.abs(repeated.y - fitted.y) < 1e-6);
      assert.deepEqual(node, before);
    }
    // manual zoom and pan preserve the composer's canvas anchor and scaled gap
    {
      const node = { x: 200, y: 100, width: 300, height: 300 };
      const chrome: SelectionChrome = {
        safe: { x: 80, y: 72, width: 1100, height: 700 },
        toolbar: { width: 450, height: 44 },
        composer: { width: 680, height: 250 },
        scaleComposer: true,
      };
      for (const zoom of [0.08, 0.5, 1, 2, 8]) {
        const view = { x: 300, y: 100, zoom };
        const placed = selectionPlacement(node, view, chrome);
        const center = (node.x + node.width / 2) * zoom + view.x;
        const bottom = (node.y + node.height) * zoom + view.y;
        assert.equal(
          placed.composer.left + (chrome.composer.width * zoom) / 2,
          center,
        );
        assert.ok(Math.abs(placed.composer.top - bottom - 16 * zoom) < 1e-6);
        const panned = selectionPlacement(
          node,
          { ...view, x: view.x - 400, y: view.y + 150 },
          chrome,
        );
        assert.ok(
          Math.abs(panned.composer.left - placed.composer.left + 400) < 1e-6,
        );
        assert.ok(Math.abs(panned.composer.top - placed.composer.top - 150) < 1e-6);
        assert.deepEqual(view, { x: 300, y: 100, zoom });
      }
    }
    // created content centers in the canvas beside the assistant without enlarging
    {
      const chrome = { safe: { x: 80, y: 72, width: 800, height: 650 }, toolbar: { width: 0, height: 0 }, composer: { width: 0, height: 0 } };
      const node = { x: 0, y: 0, width: 352, height: 528 };
      const view = centeredViewport(node, { x: 0, y: 0, zoom: .8 }, chrome);
      assert.equal(view.zoom, .8);
      assert.equal(view.x + node.width * view.zoom / 2, 480);
      assert.equal(view.y + node.height * view.zoom / 2, 397);
      const large = centeredViewport({ ...node, x: 5000, width: 2000, height: 1200 }, { x: 0, y: 0, zoom: 1 }, chrome);
      assert.ok(large.zoom < 1);
      assert.ok(large.x + 5000 * large.zoom >= chrome.safe.x);
      assert.ok(large.x + 7000 * large.zoom <= chrome.safe.x + chrome.safe.width);
    }
  });

  test("Canvas Selection Presentation — selectionPlacement / projectSelectionRect", () => {
    // desktop origin offsets selection controls and fitting in both axes
    {
      const node = { x: 90, y: 170, width: 400, height: 300 };
      const view = { x: 120, y: -40, zoom: 0.85 };
      const chrome: SelectionChrome = {
        canvasOrigin: { x: 224, y: 48 },
        safe: { x: 304, y: 72, width: 700, height: 450 },
        toolbar: { width: 320, height: 40 },
        composer: { width: 620, height: 210 },
      };
      const placed = selectionPlacement(node, view, chrome);
      const nodeBottom = 48 + view.y + (node.y + node.height) * view.zoom;
      assert.ok(Math.abs(placed.composer.top - nodeBottom - 16) < 1e-6);
      const media = projectSelectionRect(node, view, chrome.canvasOrigin);
      assert.equal(media.x, 224 + view.x + node.x * view.zoom);
      assert.equal(media.y, 48 + view.y + node.y * view.zoom);

      const fitted = centeredViewport(node, view, chrome);
      const fittedNode = projectSelectionRect(node, fitted, chrome.canvasOrigin);
      const fittedControls = selectionPlacement(node, fitted, chrome);
      assert.ok(fittedControls.toolbar.top >= chrome.safe.y - 1e-6);
      assert.ok(fittedControls.composer.top + chrome.composer.height <= chrome.safe.y + chrome.safe.height + 1e-6);
      assert.ok(Math.abs(fittedNode.x + fittedNode.width / 2 - (chrome.safe.x + chrome.safe.width / 2)) < 1e-6);
      assert.deepEqual(selectionViewport(node, fitted, chrome), fitted);
    }
    // floating chat and selected content use the same desktop coordinates when fitting
    {
      const chrome: SelectionChrome = {
        canvasOrigin: { x: 224, y: 48 },
        safe: { x: 304, y: 72, width: 1000, height: 700 },
        toolbar: { width: 160, height: 40 },
        composer: { width: 240, height: 80 },
      };
      const node = Object.freeze({ x: 300, y: 250, width: 200, height: 150 });
      const view = { x: 0, y: 0, zoom: 1 };

      // This panel covers the canvas-local coordinates but clears the actual node.
      const away = { x: 360, y: 280, width: 110, height: 90 };
      assert.equal(visibleSelectionArea(node, view, chrome, away), chrome.safe);
      assert.deepEqual(selectionViewport(node, view, chrome), view);

      // Only the projected node intersects the panel; both controls are clear.
      const panel = { x: 600, y: 314, width: 300, height: 100 };
      const safe = visibleSelectionArea(node, view, chrome, panel);
      assert.notEqual(safe, chrome.safe);
      const fitted = selectionViewport(node, view, { ...chrome, safe });
      const media = projectSelectionRect(node, fitted, chrome.canvasOrigin);
      const placed = selectionPlacement(node, fitted, { ...chrome, safe });
      assert.equal(fitted.zoom, view.zoom);
      assert.ok(media.x + media.width <= panel.x);
      assert.ok(placed.toolbar.left + chrome.toolbar.width <= panel.x);
      assert.ok(placed.composer.left + chrome.composer.width <= panel.x);
      assert.equal(placed.composer.top, media.y + media.height + 16);
    }
  });
}

// Selection Bar Placement
{
  const safe = { x: 80, y: 72, width: 1000, height: 800 };
  const view = { x: 0, y: 0, zoom: 1 };
  const toolbar = { width: 300, height: 36 };

  test("Selection Bar Placement — selectionBarPlacement", () => {
    // multi-selection bar sits above and centred on the selected envelope
    {
      const placement = selectionBarPlacement(
        { x: 300, y: 300, width: 200, height: 100 },
        view,
        toolbar,
        safe,
      );
      assert.equal(placement.left, 250);
      assert.equal(placement.top, 256);
      assert.equal(placement.visible, true);
    }
    // multi-selection bar follows zoom and pan
    {
      const placement = selectionBarPlacement(
        { x: 300, y: 300, width: 200, height: 100 },
        { x: -100, y: -200, zoom: 2 },
        toolbar,
        safe,
      );
      // Screen centre: (400 * 2 - 100) = 700. Screen top: 300 * 2 - 200 = 400.
      assert.equal(placement.left, 550);
      assert.equal(placement.top, 356);
    }
    // multi-selection bar clamps to the safe horizontal edges
    {
      const left = selectionBarPlacement(
        { x: 0, y: 300, width: 100, height: 100 },
        view,
        toolbar,
        safe,
      );
      const right = selectionBarPlacement(
        { x: 1100, y: 300, width: 100, height: 100 },
        view,
        toolbar,
        safe,
      );
      assert.equal(left.left, safe.x);
      assert.equal(right.left, safe.x + safe.width - toolbar.width);
    }
    // multi-selection bar drops below when the top safe area is occupied
    {
      const placement = selectionBarPlacement(
        { x: 300, y: 40, width: 200, height: 100 },
        view,
        toolbar,
        safe,
      );
      assert.equal(placement.top, 148);
      assert.equal(placement.visible, true);
    }
    // multi-selection bar hides once the selection leaves the safe area
    {
      const placement = selectionBarPlacement(
        { x: 300, y: -200, width: 200, height: 100 },
        view,
        toolbar,
        safe,
      );
      assert.equal(placement.visible, false);
    }
  });
}

// Shortcut Hints
{
  const t = (key: MessageKey) => {
    const value = zhCN[key];
    return typeof value === "string" ? value : value.other;
  };

  test("Shortcut Hints — the displayed keys match the keys the handlers listen for", () => {
    // the displayed keys match the keys the handlers listen for
    {
      assert.equal(shortcutKeys("settings", false), "Ctrl+,");
      assert.equal(shortcutKeys("settings", true), "⌘,");
      assert.equal(shortcutKeys("redo", false), "Ctrl+Shift+Z");
      assert.equal(shortcutKeys("redo", true), "⇧⌘Z");
      assert.equal(shortcutKeys("help", false), "?");
      assert.equal(shortcutAriaKeys("new-project"), "Control+N Meta+N");
      assert.equal(shortcutAriaKeys("help"), "?");
    }
    // a printed key matches its spelled combo
    {
      assert.ok(
        matchesShortcut({ key: ",", ctrlKey: true }, "settings"),
      );
      assert.ok(
        matchesShortcut({ key: "z", metaKey: true, shiftKey: true }, "redo"),
      );
      assert.ok(
        matchesShortcut({ key: "A", ctrlKey: true }, "select-all"),
      );
      assert.equal(matchesShortcut({ key: ",", ctrlKey: true }, "undo"), false);
      assert.equal(matchesShortcut({ key: "n", ctrlKey: false }, "new-project"), false);
      assert.equal(matchesShortcut({ key: "n", ctrlKey: true, shiftKey: true }, "new-project"), false);
    }
    // shifted characters match their combo and unshifted keys do not
    {
      assert.ok(matchesShortcut({ key: "?", shiftKey: true }, "help"));
      assert.ok(matchesShortcut({ key: "!", shiftKey: true }, "fit"));
      assert.ok(matchesShortcut({ key: "1", shiftKey: true }, "fit"));
      assert.ok(matchesShortcut({ key: "@", shiftKey: true }, "fit-selection"));
      assert.ok(matchesShortcut({ key: "2", shiftKey: true }, "fit-selection"));
      assert.equal(matchesShortcut({ key: "1", shiftKey: false }, "fit"), false);
      assert.equal(matchesShortcut({ key: "2", shiftKey: false }, "fit-selection"), false);
      assert.equal(matchesShortcut({ key: "t", shiftKey: true }, "add-text"), false);
    }
    // every help row has a label and a key hint
    {
      for (const [label, keys] of helpShortcutRows(t, false)) {
        assert.ok(label.length > 0, `label for ${keys}`);
        assert.ok(keys.length > 0, `keys for ${label}`);
      }
    }
    // the help dialog only lists the app shortcuts in the desktop shell
    {
      assert.equal(appShortcutsAvailable(), false);
      const keys = helpShortcutRows(t, false).map(([, hint]) => hint);
      for (const appShortcut of APP_SHORTCUTS) {
        assert.equal(
          keys.includes(shortcutKeys(appShortcut, false)),
          false,
          `${appShortcut} is not a page shortcut`,
        );
      }
      assert.ok(keys.includes("Ctrl+Z"));
      assert.ok(keys.includes("Ctrl+A"));
      assert.ok(keys.includes("Shift+1 / Shift+2"));
      assert.ok(keys.includes("Delete / Backspace"));
    }
  });

  const SHIFTED_KEYS: Record<string, { key: string; code: string }> = {
    "1": { key: "!", code: "Digit1" },
    "2": { key: "@", code: "Digit2" },
    "?": { key: "?", code: "Slash" },
  };

  function canvasInput(id: ShortcutId) {
    const tokens = SHORTCUT_COMBOS[id].split("+");
    const name = tokens.at(-1) ?? "";
    const key =
      name === "delete"
        ? { key: "Delete", code: "Delete" }
        : SHIFTED_KEYS[name] ?? {
            key: name,
            code: name.length === 1 ? `Key${name.toUpperCase()}` : name,
          };
    return {
      ...key,
      mod: tokens.includes("mod"),
      shift: tokens.includes("shift"),
      editText: false,
      hasSingle: false,
    };
  }

  test("Shortcut Hints — shortcutKeys", () => {
    // every canvas combo in the registry reaches the canvas handler
    {
      const handled: Partial<Record<ShortcutId, CanvasKeyAction>> = {
        undo: { type: "history", forward: false },
        redo: { type: "history", forward: true },
        "select-all": { type: "select-all" },
        group: { type: "group", ungroup: false },
        ungroup: { type: "group", ungroup: true },
        duplicate: { type: "duplicate" },
        upload: { type: "import" },
        fit: { type: "fit", selection: false },
        "fit-selection": { type: "fit", selection: true },
        delete: { type: "delete" },
        "add-text": { type: "add-text" },
        help: { type: "help" },
      };
      for (const [id, action] of Object.entries(handled) as [
        ShortcutId,
        CanvasKeyAction,
      ][]) {
        assert.deepEqual(
          canvasKeyAction(canvasInput(id)),
          action,
          `${id} fires the action its hint promises`,
        );
      }
      const displayed: Partial<Record<ShortcutId, string>> = {
        undo: "Ctrl+Z",
        redo: "Ctrl+Shift+Z",
        "select-all": "Ctrl+A",
        group: "Ctrl+G",
        ungroup: "Ctrl+Shift+G",
        duplicate: "Ctrl+D",
        upload: "Ctrl+O",
        fit: "Shift+1",
        "fit-selection": "Shift+2",
        delete: "Delete",
        "add-text": "T",
        help: "?",
      };
      for (const [id, hint] of Object.entries(displayed) as [
        ShortcutId,
        string,
      ][]) {
        assert.equal(shortcutKeys(id, false), hint, `${id} prints its combo`);
      }
    }
    // the desktop chrome marker turns the app shortcut rows on
    {
      Object.defineProperty(globalThis, "document", {
        configurable: true,
        value: { documentElement: { hasAttribute: () => true } },
      });
      try {
        assert.equal(appShortcutsAvailable(), true);
        const keys = helpShortcutRows(t, false).map(([, hint]) => hint);
        for (const appShortcut of APP_SHORTCUTS) {
          assert.ok(
            keys.includes(shortcutKeys(appShortcut, false)),
            `${appShortcut} is advertised in the desktop shell`,
          );
        }
      } finally {
        Object.defineProperty(globalThis, "document", {
          configurable: true,
          value: undefined,
        });
      }
    }
  });
}
