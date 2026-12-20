import assert from "node:assert/strict";
import test from "node:test";
import { absolutePosition } from "../../../apps/web/src/features/canvas/geometry.ts";
import {
  createDocument,
  createNode,
  type CanvasDocument,
  type CanvasNode,
} from "../../../apps/web/src/features/providers/model.ts";
import {
  copySelection,
  edgesAttachedTo,
  deleteSelection,
  orderNodesForCanvas,
  groupDescendants,
  groupSelection,
  layoutGroup,
  pasteFragment,
  ungroupSelection,
} from "../../../apps/web/src/features/canvas/operations.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { createHistory, recordChange, undo } from "../../../apps/web/src/features/canvas/history.ts";
import {
  appendLinkedMediaResults,
  validateNodeActionSource,
  type ResultSource,
} from "../../../apps/web/src/features/canvas/linkedResults.ts";
import { createCanvasToolTask } from "../../../apps/web/src/features/media-tools/toolCatalog.ts";
import {
  createVideoExtensionDraft,
  gridSplitCells,
  gridSplitImage,
} from "../../../apps/web/src/features/canvas/nodeActionWorkflow.ts";

// Canvas Operations
function positions(document: CanvasDocument) {
  return new Map(
    document.nodes.map((node) => [
      node.id,
      absolutePosition(node, document.nodes),
    ]),
  );
}

function assertPositionsRetained(
  before: CanvasDocument,
  after: CanvasDocument,
) {
  const original = positions(before);
  for (const node of after.nodes)
    if (original.has(node.id))
      assert.deepEqual(
        absolutePosition(node, after.nodes),
        original.get(node.id),
      );
}

test("Canvas Operations — createNode / createDocument", () => {
  // group and ungroup preserve coordinates and references across existing parents
  {
    const outer = createNode("group", { x: -200, y: 70 });
    const first = {
      ...createNode("group", { x: 40, y: 30 }),
      parentId: outer.id,
    };
    const second = {
      ...createNode("group", { x: 700, y: 100 }),
      parentId: outer.id,
    };
    const a = { ...createNode("image", { x: 25, y: 50 }), parentId: first.id };
    const b = { ...createNode("text", { x: -20, y: 100 }), parentId: second.id };
    const document = {
      ...createDocument(),
      nodes: [outer, first, a, second, b],
      edges: [{ id: "reference", source: a.id, target: b.id }],
    };
    const grouped = groupSelection(document, [a.id, b.id]);
    const group = grouped.nodes.find(
      (node) => !document.nodes.includes(node) && node.type === "group",
    )!;
    assert.equal(group.parentId, outer.id);
    assert.equal(
      grouped.nodes.find((node) => node.id === a.id)!.parentId,
      group.id,
    );
    assert.equal(
      grouped.nodes.find((node) => node.id === b.id)!.parentId,
      group.id,
    );
    assertPositionsRetained(document, grouped);
    assert.equal(grouped.edges, document.edges);
    const ungrouped = ungroupSelection(grouped, [group.id]);
    assert.equal(
      ungrouped.nodes.find((node) => node.id === a.id)!.parentId,
      outer.id,
    );
    assert.equal(
      ungrouped.nodes.find((node) => node.id === b.id)!.parentId,
      outer.id,
    );
    assertPositionsRetained(document, ungrouped);
    assert.deepEqual(ungrouped.edges, document.edges);
    assert.equal(a.parentId, first.id);
  }
  // grouping ancestor and descendant together moves only independent roots and cannot form a cycle
  {
    const group = createNode("group", { x: 100, y: 200 });
    const child = {
      ...createNode("image", { x: 20, y: 40 }),
      parentId: group.id,
    };
    const other = createNode("text", { x: 900, y: -100 });
    const document = { ...createDocument(), nodes: [group, child, other] };
    assert.equal(groupSelection(document, [group.id, child.id]), document);
    const grouped = groupSelection(document, [
      group.id,
      child.id,
      other.id,
      other.id,
    ]);
    assert.equal(grouped.nodes.length, 4);
    assert.equal(
      grouped.nodes.find((node) => node.id === child.id),
      child,
    );
    assertPositionsRetained(document, grouped);
  }
  // ungrouping nested selected containers reconnects to the nearest retained ancestor
  {
    const outer = createNode("group", { x: -300, y: 80 });
    const middle = {
      ...createNode("group", { x: 70, y: 90 }),
      parentId: outer.id,
    };
    const inner = {
      ...createNode("group", { x: -20, y: 30 }),
      parentId: middle.id,
    };
    const child = { ...createNode("text", { x: 5, y: 6 }), parentId: inner.id };
    const target = createNode("image");
    const document = {
      ...createDocument(),
      nodes: [outer, middle, inner, child, target],
      edges: [
        { id: "content", source: child.id, target: target.id },
        { id: "container", source: inner.id, target: target.id },
      ],
    };
    const result = ungroupSelection(document, [middle.id, inner.id]);
    assert.equal(
      result.nodes.find((node) => node.id === child.id)!.parentId,
      outer.id,
    );
    assert.deepEqual(result.edges, [document.edges[0]]);
    assertPositionsRetained(document, result);
    const ungrouped = ungroupSelection(result, [outer.id]);
    assert.equal(
      ungrouped.nodes.find((node) => node.id === child.id)!.parentId,
      undefined,
    );
    assertPositionsRetained(document, ungrouped);
  }
  // locked nodes and nodes within locked groups are not implicitly reparented
  {
    const lockedGroup = { ...createNode("group"), locked: true };
    const child = { ...createNode("text"), parentId: lockedGroup.id };
    const locked = { ...createNode("image"), locked: true };
    const free = createNode("image", { x: 900, y: 20 });
    const document = {
      ...createDocument(),
      nodes: [lockedGroup, child, locked, free],
    };
    assert.equal(
      groupSelection(
        document,
        document.nodes.map((node) => node.id),
      ),
      document,
    );
    assert.equal(ungroupSelection(document, [lockedGroup.id]), document);

    const parent = createNode("group", { x: 400, y: 200 });
    const lockedChild = { ...locked, parentId: parent.id };
    const containingLocked = {
      ...createDocument(),
      nodes: [parent, lockedChild, free],
    };
    assert.equal(
      ungroupSelection(containingLocked, [parent.id]),
      containingLocked,
    );
    const grouped = groupSelection(containingLocked, [parent.id, free.id]);
    assert.equal(
      grouped.nodes.find((node) => node.id === lockedChild.id),
      lockedChild,
    );
    assertPositionsRetained(containingLocked, grouped);
  }
});

test("Canvas Operations — copy includes group descendants and internal references, detaches omitted parents, and clones data", () => {
  // copy includes group descendants and internal references, detaches omitted parents, and clones data
  {
    const outer = createNode("group", { x: -100, y: 300 });
    const inner = {
      ...createNode("group", { x: 30, y: 70 }),
      parentId: outer.id,
    };
    const child = {
      ...createNode(
        "image",
        { x: 10, y: 20 },
        { custom: { tags: ["original"] } },
      ),
      parentId: inner.id,
    };
    const other = createNode("text");
    const document = {
      ...createDocument(),
      nodes: [outer, inner, child, other],
      edges: [
        {
          id: "inside",
          source: inner.id,
          target: child.id,
          targetHandle: "reference",
        },
        { id: "outside", source: child.id, target: other.id },
      ],
    };
    const copied = copySelection(document, [inner.id]);
    assert.deepEqual(
      copied.nodes.map((node) => node.id),
      [inner.id, child.id],
    );
    assert.equal(copied.nodes[0]!.parentId, undefined);
    assert.deepEqual(copied.nodes[0]!.position, { x: -70, y: 370 });
    assert.equal(copied.nodes[1]!.parentId, inner.id);
    assert.deepEqual(copied.edges, [document.edges[0]]);
    (copied.nodes[1]!.data.custom as { tags: string[] }).tags.push("copy");
    assert.deepEqual(child.data.custom, { tags: ["original"] });
    const childOnly = copySelection(document, [child.id]);
    assert.deepEqual(childOnly.nodes[0]!.position, { x: -60, y: 390 });
    assert.equal(childOnly.nodes[0]!.parentId, undefined);
    assert.deepEqual(childOnly.edges, []);
  }
  // paste remaps nested identity and references, offsets roots once, and supports independent repetitions
  {
    const group = createNode("group", { x: -50, y: 20 });
    const child = {
      ...createNode("image", { x: 10, y: 30 }),
      parentId: group.id,
    };
    const text = {
      ...createNode("text", { x: 350, y: 30 }, { text: "copy" }),
      parentId: group.id,
    };
    const source = {
      ...createDocument(),
      nodes: [group, child, text],
      edges: [
        {
          id: "reference",
          source: child.id,
          target: text.id,
          sourceHandle: "output",
          targetHandle: "reference",
        },
      ],
    };
    const fragment = copySelection(source, [group.id]);
    const first = pasteFragment(source, fragment);
    const pasted = first.document.nodes.slice(source.nodes.length);
    assert.equal(
      new Set([...source.nodes, ...pasted].map((node) => node.id)).size,
      6,
    );
    assert.equal(pasted[1]!.parentId, pasted[0]!.id);
    assert.deepEqual(pasted[0]!.position, { x: -10, y: 60 });
    assert.deepEqual(pasted[1]!.position, child.position);
    assert.deepEqual(absolutePosition(pasted[1]!, pasted), { x: 0, y: 90 });
    const edge = first.document.edges[1]!;
    assert.notEqual(edge.id, source.edges[0]!.id);
    assert.equal(edge.source, pasted[1]!.id);
    assert.equal(edge.target, pasted[2]!.id);
    assert.equal(edge.targetHandle, "reference");
    assert.deepEqual(
      first.ids,
      pasted.map((node) => node.id),
    );
    pasted[2]!.data.text = "edited";
    assert.equal(fragment.nodes[2]!.data.text, "copy");
    const second = pasteFragment(first.document, fragment, { x: 80, y: -20 });
    assert.deepEqual(second.document.nodes[6]!.position, { x: 30, y: 0 });
    assert.equal(
      second.ids.some((id) => first.ids.includes(id)),
      false,
    );
    assert.equal(source.nodes.length, 3);
  }
});

test("Canvas Operations — createNode", () => {
  // duplicate retains incoming, internal and outgoing connections with fresh identities
  {
    const image = (x: number) => createNode("image", { x, y: 0 }, {
      src: "data:image/png;base64,AA==",
    });
    const [upstream, first, second] = [image(0), image(300), image(600)];
    const downstream = createNode("video", { x: 900, y: 0 }, {
      settings: { videoMode: "reference" },
    });
    const edges = [
      { id: "in", source: upstream.id, target: second.id, targetHandle: "in" },
      { id: "internal", source: first.id, target: second.id },
      { id: "out", source: second.id, target: downstream.id },
    ];
    const nodes = [upstream, first, second, downstream];
    for (let edgeMask = 0; edgeMask < 2 ** edges.length; edgeMask++) {
      const originalEdges = edges.filter((_, index) => edgeMask & (1 << index));
      const document = { ...createDocument(), nodes, edges: originalEdges };
      const original = structuredClone(document);
      for (let nodeMask = 0; nodeMask < 2 ** nodes.length; nodeMask++) {
        const selected = nodes.filter((_, index) => nodeMask & (1 << index));
        const selectedIds = new Set(selected.map(({ id }) => id));
        const fragment = copySelection(document, [...selectedIds]);
        for (const mode of ["paste", "duplicate"] as const) {
          const label = `edges=${edgeMask} nodes=${nodeMask} mode=${mode}`;
          const result = pasteFragment(document, fragment, undefined, mode);
          assert.equal(result.ids.length, selected.length, label);
          const copies = new Map(selected.map(({ id }, index) => [id, result.ids[index]!]));
          const expected = originalEdges.flatMap(({ id: _id, source, target, ...attributes }) => {
            const sourceCopy = copies.get(source);
            const targetCopy = copies.get(target);
            if (mode === "paste" ? !sourceCopy || !targetCopy : !sourceCopy && !targetCopy) {
              return [];
            }
            return [{ source: sourceCopy ?? source, target: targetCopy ?? target, ...attributes }];
          });
          const allEdges = result.document.edges;
          assert.deepEqual(allEdges.slice(0, originalEdges.length), originalEdges, label);
          assert.deepEqual(
            allEdges.slice(originalEdges.length).map(({ id: _id, ...edge }) => edge)
              .sort((left, right) => left.source.localeCompare(right.source) || left.target.localeCompare(right.target)),
            expected.sort((left, right) => left.source.localeCompare(right.source) || left.target.localeCompare(right.target)),
            label,
          );
          const identities = [...nodes.map(({ id }) => id), ...result.ids, ...allEdges.map(({ id }) => id)];
          assert.equal(new Set(identities).size, identities.length, label);
          assert.deepEqual(document, original, label);
        }
      }
    }
  }
  // paste orders parents first and rejects incomplete or cyclic fragments without mutating the destination
  {
    const document = createDocument();
    const parent = createNode("group");
    const child: CanvasNode = { ...createNode("text"), parentId: parent.id };
    const result = pasteFragment(document, { nodes: [child, parent], edges: [] });
    assert.equal(result.document.nodes[0]!.type, "group");
    assert.equal(
      result.document.nodes[1]!.parentId,
      result.document.nodes[0]!.id,
    );
    assert.throws(
      () => pasteFragment(document, { nodes: [child], edges: [] }),
      /父节点/,
    );
    assert.throws(
      () =>
        pasteFragment(document, {
          nodes: [{ ...parent, parentId: child.id }, child],
          edges: [],
        }),
      /循环/,
    );
    assert.throws(
      () =>
        pasteFragment(document, {
          nodes: [parent],
          edges: [{ id: "dangling", source: parent.id, target: "missing" }],
        }),
      /两端/,
    );
    assert.throws(
      () =>
        pasteFragment(document, { nodes: [], edges: [] }, { x: Infinity, y: 0 }),
      /有限/,
    );
    assert.equal(document.nodes.length, 0);
    assert.equal(
      pasteFragment(document, { nodes: [], edges: [] }).document,
      document,
    );
  }
  // rendering orders parents before children without losing layer values or mutating document order
  {
    const group = { ...createNode("group"), zIndex: 4 };
    const child = { ...createNode("image"), parentId: group.id, zIndex: 2 };
    const nested = { ...createNode("text"), parentId: child.id, zIndex: 3 };
    const input = [nested, child, group];
    const result = orderNodesForCanvas(input);
    assert.deepEqual(
      result.map((n) => n.id),
      [group.id, child.id, nested.id],
    );
    assert.deepEqual(
      result.map((n) => n.zIndex),
      [4, 2, 3],
    );
    assert.equal(input[0], nested);
  }
});

test("Canvas Operations — deleting nodes lists its attached references while other edges stay", () => {
  // deleting nodes lists its attached references while other edges stay
  {
    const source = createNode("image", undefined, { title: "A" });
    const other = createNode("image", undefined, { title: "B" });
    const target = createNode("video", undefined, { title: "C" });
    const document = {
      ...createDocument(),
      nodes: [source, other, target],
      edges: [
        { id: "e-source", source: source.id, target: target.id },
        { id: "e-other", source: other.id, target: target.id },
      ],
    };
    assert.deepEqual(edgesAttachedTo(document, [source.id]), ["e-source"]);
    assert.deepEqual(
      edgesAttachedTo(document, [source.id, other.id]).sort(),
      ["e-other", "e-source"],
    );
    // The target's incoming references belong to it as well.
    assert.deepEqual(edgesAttachedTo(document, [target.id]).sort(), [
      "e-other",
      "e-source",
    ]);
    assert.deepEqual(edgesAttachedTo(document, []), []);
    const group = createNode("group");
    const grouped = {
      ...document,
      nodes: [group, { ...source, parentId: group.id }, { ...other, locked: true }, target],
    };
    const deleted = deleteSelection(grouped, [group.id, other.id], []);
    assert.deepEqual(deleted.nodes.map((node) => node.id), [other.id, target.id]);
    assert.deepEqual(deleted.edges.map((edge) => edge.id), ["e-other"]);
  }
  // layoutGroup arranges direct members and fits the group around them
  {
    const group = { ...createNode("group", { x: 100, y: 100 }), width: 900, height: 900 };
    const member = (x: number, y: number, width: number, height: number) => ({
      ...createNode("image", { x, y }),
      width,
      height,
      parentId: group.id,
    });
    const a = member(300, 30, 200, 100);
    const b = member(24, 400, 100, 150);
    const c = member(24, 40, 120, 80);
    const outside = createNode("text", { x: 0, y: 0 });
    const document: CanvasDocument = {
      ...createDocument(),
      nodes: [group, a, b, c, outside],
    };
    const at = (doc: CanvasDocument, id: string) =>
      doc.nodes.find((node) => node.id === id)!;

    const row = layoutGroup(document, group.id, "row");
    // Left-to-right order: c, b (x 24, lower), a.
    assert.deepEqual(at(row, c.id).position, { x: 24, y: 40 });
    assert.deepEqual(at(row, b.id).position, { x: 184, y: 40 });
    assert.deepEqual(at(row, a.id).position, { x: 324, y: 40 });
    assert.equal(at(row, group.id).width, 324 + 200 + 24);
    assert.equal(at(row, group.id).height, 40 + 150 + 24);
    assert.deepEqual(at(row, group.id).position, group.position);
    assert.equal(at(row, outside.id), outside);

    const column = layoutGroup(document, group.id, "column");
    // Top-to-bottom order: a (y 30), c, b.
    assert.deepEqual(
      [a, c, b].map((node) => at(column, node.id).position),
      [
        { x: 24, y: 40 },
        { x: 24, y: 180 },
        { x: 24, y: 300 },
      ],
    );
    assert.equal(at(column, group.id).width, 24 + 200 + 24);

    const grid = layoutGroup(document, group.id, "grid");
    assert.deepEqual(at(grid, b.id).position, { x: 24, y: 40 + 100 + 40 });
    assert.equal(layoutGroup(document, outside.id, "grid"), document);
  }
  // groupDescendants returns members at every depth
  {
    const outer = createNode("group", { x: 0, y: 0 });
    const inner = { ...createNode("group", { x: 10, y: 10 }), parentId: outer.id };
    const leaf = { ...createNode("image", { x: 5, y: 5 }), parentId: inner.id };
    const direct = { ...createNode("text", { x: 50, y: 5 }), parentId: outer.id };
    const other = createNode("image", { x: 500, y: 500 });
    const nodes = [leaf, other, direct, inner, outer];
    assert.deepEqual(
      new Set(groupDescendants(nodes, outer.id).map((node) => node.id)),
      new Set([inner.id, leaf.id, direct.id]),
    );
    assert.deepEqual(groupDescendants(nodes, inner.id).map((node) => node.id), [leaf.id]);
  }
});

// Node action workflow
function fixture() {
  const group = createNode("group", { x: 500, y: 200 });
  const video = {
    ...createNode(
      "video",
      { x: 20, y: 40 },
      {
        src: "data:video/mp4;base64,b3JpZ2luYWw=",
        title: "海边",
        prompt: "原来的首尾帧提示词",
        settings: {
          ...generationDefaults("video"),
          model: "用户的视频模型",
          modelConfigId: "video-config",
          aspectRatio: "9:16",
          resolution: "1080P",
          videoMode: "first-last",
          durationSeconds: 12,
          count: 3,
          firstFrameNodeId: "old-first-frame",
          lastFrameNodeId: "old-last-frame",
        },
      },
    ),
    parentId: group.id,
  };
  const document = { ...createDocument(), nodes: [group, video] };
  const frozen: Readonly<ResultSource> = Object.freeze({
    documentId: document.id,
    nodeId: video.id,
    kind: video.type,
    src: video.data.src,
  });
  return { group, video, document, frozen };
}

test("Node action workflow — confirming a local image operation commits its latest source draft and pixels in one undo step", () => {
  // confirming a local image operation commits its latest source draft and pixels in one undo step
  {
    const source = createNode(
      "image",
      { x: 0, y: 0 },
      { src: "data:image/png;base64,c291cmNl" },
    );
    const document = { ...createDocument(), nodes: [source] };
    const origin: ResultSource = {
      documentId: document.id,
      nodeId: source.id,
      kind: "image",
      src: source.data.src,
    };
    const draft = createCanvasToolTask("annotation", [source.id], {
      annotationDocument: "latest-completed-stroke",
    });
    const output = {
      kind: "image" as const,
      src: "data:image/png;base64,b3V0cHV0",
      mimeType: "image/png",
      title: "标注",
    };
    const result = appendLinkedMediaResults(document, origin, [output], draft);
    assert.equal(result.error, undefined);
    assert.equal(result.document.nodes.length, 2);
    assert.deepEqual(result.document.nodes[0]!.data.taskDraft, draft);
    assert.equal(result.document.nodes[0]!.data.src, source.data.src);
    assert.deepEqual(
      undo(recordChange(createHistory(document), result.document)).present,
      document,
    );
    assert.ok(
      appendLinkedMediaResults(document, origin, [output], {
        ...draft,
        sourceNodeIds: ["another-source"],
      }).error,
    );
    draft.parameters.annotationDocument = "changed-after-commit";
    assert.equal(
      result.document.nodes[0]!.data.taskDraft?.parameters.annotationDocument,
      "latest-completed-stroke",
    );
  }
  // extension creates a separate empty draft with one source reference and can undo atomically
  {
    const { document, video, frozen } = fixture();
    const result = createVideoExtensionDraft(document, frozen);
    assert.equal(result.error, undefined);
    assert.equal(result.ids.length, 1);
    assert.equal(result.document.nodes.length, document.nodes.length + 1);
    assert.equal(result.document.nodes[1], video);
    assert.equal(document.edges.length, 0);
    const draft = result.document.nodes.find(
      (node) => node.id === result.ids[0],
    )!;
    assert.equal(draft.type, "video");
    assert.equal(draft.data.src, undefined);
    assert.equal(draft.data.mediaRole, "generation");
    assert.equal(draft.parentId, undefined);
    assert.deepEqual(draft.position, { x: 520 + video.width + 80, y: 240 });
    assert.equal(draft.data.settings?.modelConfigId, "video-config");
    assert.equal(draft.data.settings?.resolution, "1080P");
    assert.equal(draft.data.settings?.aspectRatio, "9:16");
    assert.equal(draft.data.settings?.durationSeconds, 5);
    assert.equal(draft.data.settings?.count, 1);
    assert.equal(draft.data.settings?.videoMode, "reference");
    assert.equal(draft.data.settings?.firstFrameNodeId, undefined);
    assert.equal(draft.data.settings?.lastFrameNodeId, undefined);
    assert.match(draft.data.prompt, /延长 5 秒/);
    assert.equal(draft.data.settings?.prompt, draft.data.prompt);
    assert.deepEqual(
      result.document.edges.map(({ source, target, intent }) => ({
        source,
        target,
        intent,
      })),
      [{ source: video.id, target: draft.id, intent: "generation_input" }],
    );
    assert.deepEqual(
      undo(recordChange(createHistory(document), result.document)).present,
      document,
    );
  }
  // extension avoids occupied grouped content by moving right and preserves the source
  {
    const { group, video, document, frozen } = fixture();
    const obstacle = {
      ...createNode("image", {
        x: video.position.x + video.width + 80,
        y: video.position.y,
      }),
      parentId: group.id,
    };
    const withObstacle = { ...document, nodes: [...document.nodes, obstacle] };
    const first = createVideoExtensionDraft(withObstacle, frozen);
    const firstDraft = first.document.nodes.at(-1)!;
    assert.equal(
      firstDraft.position.x,
      group.position.x + obstacle.position.x + obstacle.width + 80,
    );
    assert.equal(firstDraft.position.y, 240);
    const second = createVideoExtensionDraft(first.document, frozen);
    const secondDraft = second.document.nodes.at(-1)!;
    assert.equal(
      secondDraft.position.x,
      firstDraft.position.x + firstDraft.width + 80,
    );
    assert.equal(secondDraft.position.y, firstDraft.position.y);
    assert.deepEqual(second.document.nodes.slice(0, 3), withObstacle.nodes);
  }
});

test("Node action workflow — frozen action sessions reject switched projects, changed media, missing nodes and inherited locks", async () => {
  // frozen action sessions reject switched projects, changed media, missing nodes and inherited locks
  {
    const { document, video, group, frozen } = fixture();
    assert.equal(validateNodeActionSource(document, frozen).node, video);
    for (const changed of [
      { ...document, id: "another-project" },
      { ...document, nodes: [group] },
      { ...document, nodes: [group, { ...video, type: "image" as const }] },
      {
        ...document,
        nodes: [group, { ...video, data: { ...video.data, src: "replacement" } }],
      },
      {
        ...document,
        nodes: [
          group,
          { ...video, data: { ...video.data, assetState: "missing" as const } },
        ],
      },
      { ...document, nodes: [group, { ...video, locked: true }] },
      { ...document, nodes: [{ ...group, locked: true }, video] },
    ]) {
      assert.ok(validateNodeActionSource(changed, frozen).error);
      const refused = createVideoExtensionDraft(changed, frozen);
      assert.equal(refused.document, changed);
      assert.deepEqual(refused.ids, []);
      assert.ok(refused.error);
      const lateResult = appendLinkedMediaResults(changed, frozen, [
        {
          kind: "image",
          src: "data:image/png;base64,YQ==",
          mimeType: "image/png",
          title: "晚到的截帧结果",
        },
      ]);
      assert.equal(lateResult.document, changed);
      assert.deepEqual(lateResult.ids, []);
      assert.ok(lateResult.error);
    }
    const image = createNode("image", undefined, {
      src: "data:image/png;base64,YQ==",
    });
    const imageDocument = { ...document, nodes: [image] };
    assert.ok(
      createVideoExtensionDraft(imageDocument, {
        documentId: imageDocument.id,
        nodeId: image.id,
        kind: image.type,
        src: image.data.src,
      }).error,
    );
  }
  // odd image dimensions split row-major without losing, stretching or duplicating pixels
  {
    for (const [width, height, rows, columns] of [
      [11, 7, 3, 4],
      [7, 7, 7, 7],
      [1, 7, 7, 1],
      [11, 1, 1, 7],
    ]) {
      const cells = gridSplitCells(width!, height!, rows!, columns!);
      const coverage = new Uint8Array(width! * height!);
      assert.equal(cells.length, rows! * columns!);
      for (let index = 0; index < cells.length; index++) {
        const cell = cells[index]!;
        assert.equal(cell.row, Math.floor(index / columns!) + 1);
        assert.equal(cell.column, (index % columns!) + 1);
        assert.ok(cell.width >= 1 && cell.height >= 1);
        for (let y = cell.y; y < cell.y + cell.height; y++) {
          for (let x = cell.x; x < cell.x + cell.width; x++)
            coverage[y * width! + x]!++;
        }
      }
      assert.ok(coverage.every((count) => count === 1));
    }
  }
  // invalid grids and cancellation fail before loading browser media
  {
    const source: ResultSource = {
      documentId: "project",
      nodeId: "image",
      kind: "image",
      src: "data:image/png;base64,YQ==",
    };
    for (const [rows, columns] of [
      [1, 1],
      [0, 3],
      [2, -1],
      [2.5, 3],
      [8, 1],
      [1, 8],
      [NaN, 3],
    ]) {
      assert.throws(() => gridSplitCells(100, 100, rows!, columns!));
      await assert.rejects(
        gridSplitImage(source, rows!, columns!, new AbortController().signal),
      );
    }
    assert.throws(() => gridSplitCells(2, 3, 2, 3), /像素尺寸/);
    assert.throws(() => gridSplitCells(8192, 8192, 2, 2), /最多/);
    await assert.rejects(
      gridSplitImage(
        { ...source, kind: "video" },
        2,
        2,
        new AbortController().signal,
      ),
      /图片节点/,
    );
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(gridSplitImage(source, 2, 2, controller.signal), {
      name: "AbortError",
    });
  }
});
