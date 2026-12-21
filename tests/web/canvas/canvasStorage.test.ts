import assert from "node:assert/strict";
import test from "node:test";
import {
  createDocument,
  createNode,
  applyCommand,
  type CanvasNodeKind,
} from "../../../apps/web/src/features/providers/model.ts";
import { parseDocument, serializeDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import {
  beginTransaction,
  cancelTransaction,
  commitTransaction,
  createHistory,
  executeCommand,
  recordChange,
  redo,
  undo,
  updateTransaction,
} from "../../../apps/web/src/features/canvas/history.ts";
import { SaveQueue } from "../../../apps/web/src/features/canvas/saveQueue.ts";
import {
  referenceIssue,
  connectedCreationKinds,
  canSourceReference,
  canStartReference,
  referenceIssueText,
  REFERENCE_ISSUE_TEXT,
} from "../../../apps/web/src/features/canvas/connectionPolicy.ts";
import { applyGenerationResults } from "../../../apps/web/src/features/canvas/linkedResults.ts";
import {
  referenceSnapshot,
  referencePresentation,
} from "../../../apps/web/src/features/canvas/referenceEvidence.ts";
import { copySelection, pasteFragment } from "../../../apps/web/src/features/canvas/operations.ts";
import { edgePath } from "../../../apps/web/src/features/canvas/edgeGeometry.ts";

// Canvas Storage
test("serialization round trips embedded assets, groups, edges and node generation settings", () => {
  const document = createDocument("示例画布");
  const group = createNode("group");
  const image = {
    ...createNode(
      "image",
      { x: -12, y: 40 },
      {
        src: "data:image/png;base64,aGVsbG8=",
        mimeType: "image/png",
        assetState: "ready",
        settings: {
          ...document.settings,
          count: 8,
          audioEnabled: false,
        },
      },
    ),
    parentId: group.id,
  };
  const audio = createNode(
    "audio",
    { x: 600, y: 10 },
    { src: "data:audio/wav;base64,YXVkaW8=", mimeType: "audio/wav" },
  );
  document.nodes = [group, image, audio];
  document.edges = [
    {
      id: "edge",
      source: image.id,
      target: audio.id,
      sourceHandle: null,
      targetHandle: "reference",
    },
  ];
  const serialized = serializeDocument(document);
  assert.equal(serialized.ok, true);
  if (!serialized.ok) return;
  const restored = parseDocument(serialized.value);
  assert.deepEqual(restored, { ok: true, value: document });
});

test("Canvas Storage — createDocument / createNode", async () => {
  // persisted boundary rejects malformed shapes, duplicate IDs and non-finite geometry
  {
    const document = createDocument();
    const node = createNode("image");
    const invalid = [
      null,
      [],
      { ...document, version: 2 },
      { ...document, nodes: [node, node] },
      { ...document, nodes: [{ ...node, position: { x: Infinity, y: 0 } }] },
      { ...document, nodes: [{ ...node, width: -1 }] },
      { ...document, viewport: { x: 0, y: 0, zoom: 0 } },
      { ...document, settings: { ...document.settings, count: 9 } },
      {
        ...document,
        settings: { ...document.settings, mode: { toString: () => "image" } },
      },
      {
        ...document,
        nodes: [{ ...node, data: { ...node.data, kind: "video" } }],
      },
      {
        ...document,
        nodes: [node],
        edges: [{ id: "bad", source: node.id, target: "missing" }],
      },
    ];
    for (const value of invalid) assert.equal(parseDocument(value).ok, false);
    assert.equal(parseDocument("{broken").ok, false);
  }
  // orphan parents and cycles are rejected, without changing the supplied object
  {
    const a = createNode("group");
    const b = createNode("group");
    const document = {
      ...createDocument(),
      nodes: [
        { ...a, parentId: b.id },
        { ...b, parentId: a.id },
      ],
    };
    assert.equal(parseDocument(document).ok, false);
    assert.equal(document.nodes[0]!.parentId, b.id);
    assert.equal(
      parseDocument({ ...document, nodes: [{ ...a, parentId: "missing" }] }).ok,
      false,
    );
  }
  // temporary blob media is rejected explicitly instead of pretending it will survive reload
  {
    const document = {
      ...createDocument(),
      nodes: [createNode("video", { x: 0, y: 0 }, { src: "blob:local-session" })],
    };
    const serialized = serializeDocument(document);
    assert.equal(serialized.ok, false);
    if (!serialized.ok) assert.equal(serialized.error.code, "transient-media");
    assert.equal(document.nodes[0]!.data.src, "blob:local-session");
  }
});

test("a node keeps its archive provenance through a document round trip", () => {
  // Losing this field is what made an imported generation node fall back to a
  // plain material: the reader dropped it and the importer had no evidence.
  const document = createDocument("来源往返");
  document.nodes = [
    createNode(
      "image",
      { x: 0, y: 0 },
      {
        src: "data:image/png;base64,aGVsbG8=",
        mimeType: "image/png",
        title: "图片生成.png",
        mediaRole: "generation",
        generationProvenance: {
          source: "generated",
          jobId: "6f1d1f3e-0000-4000-8000-000000000000",
          inputFingerprint: "a".repeat(64),
        },
      },
    ),
  ];
  const serialized = serializeDocument(document);
  assert.equal(serialized.ok, true);
  if (!serialized.ok) return;
  const parsed = parseDocument(serialized.value);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.deepEqual(parsed.value.nodes[0]!.data.generationProvenance, {
    source: "generated",
    jobId: "6f1d1f3e-0000-4000-8000-000000000000",
    inputFingerprint: "a".repeat(64),
  });
});

test("an unknown provenance source is rejected rather than trusted", () => {
  const document = createDocument("非法来源");
  document.nodes = [
    createNode(
      "image",
      { x: 0, y: 0 },
      {
        src: "data:image/png;base64,aGVsbG8=",
        mimeType: "image/png",
        title: "伪造.png",
        mediaRole: "generation",
      },
    ),
  ];
  const serialized = serializeDocument(document);
  assert.equal(serialized.ok, true);
  if (!serialized.ok) return;
  const raw = JSON.parse(serialized.value) as {
    nodes: { data: Record<string, unknown> }[];
  };
  raw.nodes[0]!.data.generationProvenance = { source: "forged" };
  assert.equal(parseDocument(raw).ok, false);
});

// Canvas History
test("Canvas History — createDocument / createHistory", () => {
  // a drag with multiple updates is one undo step; redo restores the final position
  {
    const node = createNode("image");
    const document = { ...createDocument(), nodes: [node] };
    let history = beginTransaction(createHistory(document));
    for (const x of [10, 25, 50, 80])
      history = updateTransaction(
        history,
        applyCommand(history.present, {
          type: "update-node",
          id: node.id,
          patch: { position: { x, y: 20 } },
        }),
      );
    assert.equal(history.past.length, 0);
    history = commitTransaction(history);
    assert.equal(history.past.length, 1);
    assert.deepEqual(undo(history).present.nodes[0]!.position, { x: 0, y: 0 });
    assert.deepEqual(redo(undo(history)).present.nodes[0]!.position, {
      x: 80,
      y: 20,
    });
  }
  // group resize and child compensation are restored together in one undo step
  {
    const group = createNode("group", { x: 100, y: 100 });
    const child = {
      ...createNode("image", { x: 24, y: 40 }),
      parentId: group.id,
      locked: true,
    };
    const document = { ...createDocument(), nodes: [group, child] };
    let history = beginTransaction(createHistory(document));
    for (const delta of [10, 20, 50]) {
      history = executeCommand(history, {
        type: "resize-node",
        id: group.id,
        position: { x: 100 - delta, y: 100 - delta },
        width: group.width + delta,
        height: group.height + delta,
      });
    }
    history = commitTransaction(history);
    assert.equal(history.past.length, 1);
    assert.deepEqual(undo(history).present.nodes, document.nodes);
    assert.deepEqual(redo(undo(history)).present.nodes, history.present.nodes);
  }
  // cancel and no-op drags do not consume history or erase redo
  {
    let history = executeCommand(createHistory(createDocument("original")), {
      type: "title",
      title: "edited",
    });
    history = undo(history);
    const future = history.future;
    history = beginTransaction(history);
    history = updateTransaction(history, {
      ...history.present,
      title: "temporary",
    });
    history = cancelTransaction(history);
    assert.equal(history.present.title, "original");
    assert.equal(history.future, future);
    assert.equal(commitTransaction(beginTransaction(history)).past.length, 0);
  }
  // viewport edits stay out of undo and undo preserves the current viewport
  {
    let history = executeCommand(createHistory(createDocument("first")), {
      type: "title",
      title: "second",
    });
    const viewport = { x: -120, y: 80, zoom: 0.4 };
    history = executeCommand(history, { type: "viewport", viewport });
    assert.equal(history.past.length, 1);
    const undone = undo(history);
    assert.equal(undone.present.title, "first");
    assert.deepEqual(undone.present.viewport, viewport);
  }
  // new content after undo clears redo and history obeys its retained limit
  {
    let history = createHistory(createDocument("0"), 2);
    for (const title of ["1", "2", "3"])
      history = executeCommand(history, { type: "title", title });
    assert.deepEqual(
      history.past.map((document) => document.title),
      ["1", "2"],
    );
    history = undo(history);
    history = executeCommand(history, { type: "title", title: "new branch" });
    assert.equal(history.future.length, 0);
  }
});

test("node settings and text edits are history content, while identical copies are not", () => {
  const node = createNode("text", { x: 0, y: 0 }, { text: "first" });
  let history = createHistory({ ...createDocument(), nodes: [node] });
  history = recordChange(history, {
    ...history.present,
    nodes: [
      { ...node, data: { ...node.data }, position: { ...node.position } },
    ],
  });
  assert.equal(history.past.length, 0);
  history = executeCommand(history, {
    type: "update-node",
    id: node.id,
    patch: {
      data: {
        text: "second",
        settings: { ...history.present.settings, count: 4, audioEnabled: true },
      },
    },
  });
  assert.equal(history.past.length, 1);
  assert.equal(undo(history).present.nodes[0]!.data.text, "first");
});

// Save Queue
test("Save Queue — slow saves keep only the latest unstarted automatic snapshot", async () => {
  // slow saves keep only the latest unstarted automatic snapshot
  {
    const seen: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const queue = new SaveQueue<number>(async (value) => {
      seen.push(value);
      if (value === 0) await gate;
      return true;
    });
    assert.equal(queue.busy, false);
    const first = queue.enqueue(0, "project-a");
    await Promise.resolve(); // Start the first write; it cannot be replaced.
    const second = queue.enqueue(1, "project-a");
    const latest = queue.enqueue(2, "project-a");
    assert.equal(second, latest);
    assert.equal(queue.busy, true);
    assert.deepEqual(seen, [0]);
    release();
    assert.deepEqual(await Promise.all([first, second, latest]), [
      true,
      true,
      true,
    ]);
    assert.deepEqual(seen, [0, 2]);
    assert.equal(queue.busy, false);
  }
  // explicit saves and project changes are barriers to coalescing
  {
    const seen: number[] = [];
    const queue = new SaveQueue<number>(async (value) => {
      seen.push(value);
      return true;
    });
    const requests = [
      queue.enqueue(1, "project-a"),
      queue.enqueue(2), // Undo/submission/switch must save this exact snapshot.
      queue.enqueue(3, "project-a"),
      queue.enqueue(4, "project-b"),
      queue.enqueue(5, "project-a"),
      queue.enqueue(6, "project-a"),
    ];
    await Promise.all(requests);
    assert.deepEqual(seen, [1, 2, 3, 4, 6]);
    assert.equal(await queue.wait(), true);
  }
  // a failed write does not strand later saves or waiters
  {
    const queue = new SaveQueue<number>(async (value) => {
      if (value === 1) throw new Error("disk failure");
      return value !== 2;
    });
    const failed = queue.enqueue(1);
    const next = queue.enqueue(2);
    await assert.rejects(failed, /disk failure/);
    assert.equal(await next, false);
    assert.equal(await queue.wait(), false);
    assert.equal(queue.busy, false);
    assert.equal(await queue.enqueue(3), true);
  }
});

// Canvas Reference Migration
const kinds = [
  "text",
  "image",
  "video",
  "audio",
  "subject",
  "timeline",
] as const;
const allowed: Record<(typeof kinds)[number], readonly CanvasNodeKind[]> = {
  text: ["text", "image", "video"],
  image: ["text", "image", "video", "audio", "subject", "timeline"],
  video: ["text", "video", "audio", "subject", "timeline"],
  audio: ["text", "video", "audio", "timeline"],
  subject: ["image", "video", "audio"],
  timeline: [],
};
function ready(kind: (typeof kinds)[number]) {
  return createNode(kind, undefined, {
    src: `data:${kind}/v1`,
    text: kind === "text" ? "saved text" : undefined,
    media: ["video", "audio"].includes(kind)
      ? { durationSeconds: 5 }
      : undefined,
    ...(kind === "subject"
      ? {
          subject: {
            description: "",
            category: "character",
            auxiliaries: [],
            main: {
              id: "main",
              kind: "image",
              title: "main",
              src: "data:image/main",
            },
          },
        }
      : {}),
  });
}

test("Canvas Reference Migration — createNode / createDocument", () => {
  // all 36 core reference pairs follow the agreed source-to-target matrix
  {
    for (const sourceKind of kinds)
      for (const targetKind of kinds) {
        const source = ready(sourceKind),
          target = createNode(targetKind);
        const doc = { ...createDocument(), nodes: [source, target] };
        assert.equal(
          referenceIssue(doc, source.id, target.id) === null,
          allowed[sourceKind].includes(targetKind),
          `${sourceKind} → ${targetKind}`,
        );
        assert.deepEqual(
          connectedCreationKinds(doc, source.id, "source", kinds),
          allowed[sourceKind],
        );
      }
  }
  // blank, missing and prompt-only nodes cannot create downstream references through any command
  {
    for (const kind of kinds) {
      const source = createNode(kind, undefined, { prompt: "a prompt" });
      const target = createNode("video");
      const doc = { ...createDocument(), nodes: [source, target] };
      assert.equal(canSourceReference(source), false);
      assert.deepEqual(
        connectedCreationKinds(doc, source.id, "source", kinds),
        [],
      );
      assert.equal(
        applyCommand(doc, {
          type: "add-edge",
          edge: { id: "edge", source: source.id, target: target.id },
        }),
        doc,
      );
    }
    const source = ready("image"),
      target = createNode("video");
    source.data.assetState = "missing";
    assert.equal(
      referenceIssue(
        { nodes: [source, target], edges: [] },
        source.id,
        target.id,
      ),
      "source_empty",
    );
    source.data.assetState = "ready";
    target.data.mediaRole = "asset";
    assert.equal(
      referenceIssue(
        { nodes: [source, target], edges: [] },
        source.id,
        target.id,
      ),
      "target_material",
    );
    target.data.mediaRole = "generation";
    assert.equal(
      referenceIssue(
        { nodes: [source, target], edges: [] },
        source.id,
        target.id,
      ),
      null,
    );
    source.locked = true;
    assert.equal(
      referenceIssue(
        { nodes: [source, target], edges: [] },
        source.id,
        target.id,
      ),
      "locked",
    );
  }
  // empty nodes expose reference gestures and type menus while writes still require content
  {
    for (const kind of kinds) {
      const source = createNode(kind, undefined, {
        prompt: "unsaved generation input",
      });
      const doc = { ...createDocument(), nodes: [source] };
      assert.equal(canStartReference(source), allowed[kind].length > 0);
      assert.equal(canSourceReference(source), false);
      assert.deepEqual(
        connectedCreationKinds(doc, source.id, "source", kinds, {
          allowEmptySource: true,
        }),
        allowed[kind],
      );
      assert.deepEqual(
        connectedCreationKinds(doc, source.id, "source", kinds),
        [],
      );
      for (const downstream of allowed[kind]) {
        const target = createNode(downstream);
        const present = { ...doc, nodes: [source, target] };
        assert.equal(
          referenceIssue(present, source.id, target.id),
          "source_empty",
        );
        assert.equal(
          applyCommand(present, {
            type: "add-edge",
            edge: { id: "empty", source: source.id, target: target.id },
          }),
          present,
        );
      }
      const group = createNode("group");
      group.locked = true;
      source.parentId = group.id;
      assert.deepEqual(
        connectedCreationKinds(
          { ...doc, nodes: [group, source] },
          source.id,
          "source",
          kinds,
          { allowEmptySource: true },
        ),
        [],
      );
    }
    assert.equal(
      REFERENCE_ISSUE_TEXT.source_empty,
      "errors.connection.sourceEmpty",
    );
    assert.equal(
      referenceIssueText("source_empty"),
      "当前节点内容为空，请先上传或生成节点内容",
    );
  }
});

test("Canvas Reference Migration — reference status follows adopted result evidence, upstream versions and undo rather than running jobs", () => {
  // reference status follows adopted result evidence, upstream versions and undo rather than running jobs
  {
    const source = ready("image"),
      target = createNode("video");
    const edge = { id: "edge", source: source.id, target: target.id };
    const initial = {
      ...createDocument(),
      nodes: [source, target],
      edges: [edge],
    };
    assert.equal(referencePresentation(initial, edge).state, "pending");
    assert.match(referencePresentation(initial, edge).description, /未记录/);
    const origin = {
      documentId: initial.id,
      nodeId: target.id,
      kind: target.type,
      referenceInputs: referenceSnapshot([source]),
    };
    const adopted = applyGenerationResults(initial, origin, [
      {
        kind: "video",
        title: "result",
        src: "data:video/result",
        mimeType: "video/mp4",
      },
    ]).document;
    assert.equal(referencePresentation(adopted, edge).state, "current");
    const changed = applyCommand(adopted, {
      type: "update-node",
      id: source.id,
      patch: { data: { src: "data:image/v2" } },
    });
    assert.equal(referencePresentation(changed, edge).state, "pending");
    assert.match(referencePresentation(changed, edge).description, /历史素材/);
    const history = recordChange(createHistory(adopted), changed);
    assert.equal(
      referencePresentation(undo(history).present, edge).state,
      "current",
    );
    assert.equal(
      referencePresentation(redo(undo(history)).present, edge).state,
      "pending",
    );
    const prompt = applyCommand(adopted, {
      type: "update-node",
      id: target.id,
      patch: { data: { prompt: "different prompt" } },
    });
    assert.equal(referencePresentation(prompt, edge).state, "current");
    const delayed = applyGenerationResults(
      {
        ...changed,
        nodes: changed.nodes.map((n) =>
          n.id === target.id ? { ...n, data: { ...n.data, src: undefined } } : n,
        ),
      },
      origin,
      [
        {
          kind: "video",
          title: "late",
          src: "data:video/late",
          mimeType: "video/mp4",
        },
      ],
    ).document;
    assert.equal(referencePresentation(delayed, edge).state, "pending");
    const serialized = serializeDocument(changed);
    assert.equal(serialized.ok, true);
    if (serialized.ok) {
      const restored = parseDocument(JSON.parse(serialized.value));
      assert.equal(restored.ok, true);
      if (restored.ok)
        assert.equal(
          referencePresentation(restored.value, edge).state,
          "pending",
        );
    }
    const copied = pasteFragment(
      adopted,
      copySelection(adopted, [source.id, target.id]),
    );
    assert.equal(
      referencePresentation(copied.document, copied.document.edges.at(-1)!).state,
      "pending",
    );
    // Copies create new logical sources; the original execution evidence keeps
    // its actual source identities instead of pretending the copies were used.
    assert.deepEqual(
      copied.document.nodes.at(-1)!.data.generationEvidence,
      adopted.nodes.find((node) => node.id === target.id)!.data
        .generationEvidence,
    );
  }
  // missing or stale result evidence stays pending and provenance remains a separate relation
  {
    const source = ready("image"),
      target = ready("video");
    const edge = { id: "edge", source: source.id, target: target.id };
    const doc = { nodes: [source, target] };
    assert.equal(referencePresentation(doc, edge).state, "pending");
    target.data.generationEvidence = {
      output: "other-result",
      references: referenceSnapshot([source]),
    };
    assert.equal(referencePresentation(doc, edge).state, "pending");
    target.data.generationEvidence.output = target.data.src!;
    source.data.assetState = "missing";
    assert.equal(referencePresentation(doc, edge).state, "pending");
    assert.match(referencePresentation(doc, edge).description, /参考缺失/);
    assert.equal(
      referencePresentation(doc, { ...edge, intent: "post_edit_result" }).state,
      "provenance",
    );
    const invalid = {
      ...createDocument(),
      nodes: [
        {
          ...target,
          data: {
            ...target.data,
            generationEvidence: { output: 3, references: {} },
          },
        },
      ],
    };
    assert.equal(parseDocument(invalid).ok, false);
  }
  // edge paths choose vertical sides, offset reverse pairs and keep self references visible
  {
    const source = { x: 0, y: 0, width: 300, height: 150 },
      below = { ...source, y: 400 };
    assert.match(edgePath(source, below), /^M150,150 /);
    assert.notEqual(edgePath(source, below, true), edgePath(source, below));
    assert.match(edgePath(source, source), /^M300,75 C430,75/);
  }
});

test("Canvas Reference Migration — floating ports activate near edge midpoints, follow locally and cap screen distance", async () => {
  // floating ports activate near edge midpoints, follow locally and cap screen distance
  {
    const {
      floatingReferencePort,
      REFERENCE_PORT_MAX_DISTANCE,
      REFERENCE_PORT_MIDPOINT_RADIUS,
      portPoint,
    } = await import("../../../apps/web/src/features/canvas/connectionPorts.ts");
    const bounds = { x: 100, y: 100, width: 300, height: 300 };
    for (const zoom of [0.5, 1, 2, 4]) {
      for (const offset of [2, 6, 12]) {
        const pointer = { x: 400 + offset / zoom, y: 250 };
        assert.deepEqual(
          floatingReferencePort(bounds, pointer, zoom)!.point,
          pointer,
        );
      }
      const capped = floatingReferencePort(
        bounds,
        { x: 400 + 32 / zoom, y: 250 },
        zoom,
      )!;
      assert.ok(
        Math.abs((capped.point.x - 400) * zoom - REFERENCE_PORT_MAX_DISTANCE) <
          1e-9,
      );
      const moved = floatingReferencePort(
        bounds,
        { x: 400 + 12 / zoom, y: 250 + 10 / zoom },
        zoom,
        "right",
      )!;
      assert.equal(moved.point.y, 250 + 10 / zoom);
      assert.equal(floatingReferencePort(bounds, { x: 399, y: 250 }, zoom), null);
      assert.equal(floatingReferencePort(bounds, { x: 250, y: 250 }, zoom), null);
      assert.equal(
        floatingReferencePort(
          bounds,
          { x: 400 + (REFERENCE_PORT_MIDPOINT_RADIUS + 1) / zoom, y: 250 },
          zoom,
          "right",
        ),
        null,
      );
      for (const side of ["top", "right", "bottom", "left"] as const) {
        const midpoint = portPoint(bounds, side);
        const point = {
          x:
            midpoint.x +
            (side === "right" ? 12 : side === "left" ? -12 : 0) / zoom,
          y:
            midpoint.y +
            (side === "bottom" ? 12 : side === "top" ? -12 : 0) / zoom,
        };
        assert.equal(floatingReferencePort(bounds, point, zoom)!.side, side);
      }
      assert.equal(
        floatingReferencePort(
          bounds,
          { x: 400 + 8 / zoom, y: 135 },
          zoom,
          "right",
        ),
        null,
      );
    }
  }
  // ports hide near ordinary corners and preview retains the actual grab point
  {
    const { floatingReferencePort, referencePreviewPath } =
      await import("../../../apps/web/src/features/canvas/connectionPorts.ts");
    const bounds = { x: 0, y: 0, width: 300, height: 300 };
    assert.equal(
      floatingReferencePort(bounds, { x: 300, y: 0 }, 1, "right"),
      null,
    );
    for (const zoom of [0.08, 0.25])
      assert.equal(
        floatingReferencePort(bounds, { x: 300, y: 0 }, zoom, "right"),
        null,
      );
    const port = floatingReferencePort(bounds, { x: 320, y: 142 }, 1, "right")!;
    assert.equal(port.anchor.y, 142);
    assert.match(
      referencePreviewPath(port.anchor, port.side, { x: 500, y: 80 }),
      /^M300,142 C/,
    );
    const small = floatingReferencePort(
      { x: 0, y: 0, width: 12, height: 12 },
      { x: 12, y: 5 },
      1,
      "right",
    )!;
    assert.equal(small.anchor.y, 6);
  }
  // reference port circle, icon and border scale together and cap screen size without distortion
  {
    const {
      referencePortMetrics,
      REFERENCE_PORT_ICON_SIZE,
      REFERENCE_PORT_MAX_SIZE,
      REFERENCE_PORT_SIZE,
    } = await import("../../../apps/web/src/features/canvas/connectionPorts.ts");
    for (const zoom of [0.08, 0.25, 0.5, 1, 2, 4, 8]) {
      const metrics = referencePortMetrics(zoom);
      assert.ok(
        Math.abs(
          metrics.diameter * zoom -
            Math.min(REFERENCE_PORT_SIZE * zoom, REFERENCE_PORT_MAX_SIZE),
        ) < 1e-9,
      );
      assert.ok(
        Math.abs(
          metrics.iconSize / metrics.diameter -
            REFERENCE_PORT_ICON_SIZE / REFERENCE_PORT_SIZE,
        ) < 1e-9,
      );
      assert.ok(
        Math.abs(
          metrics.borderWidth / metrics.diameter - 1 / REFERENCE_PORT_SIZE,
        ) < 1e-9,
      );
      assert.ok(metrics.diameter - metrics.borderWidth * 2 > metrics.iconSize);
    }
  }
});
