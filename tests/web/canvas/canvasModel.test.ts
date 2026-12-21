import { createCanvasToolTask } from "../../../apps/web/src/features/media-tools/toolCatalog.ts";
import { createLayerDocument } from "../../../apps/web/src/features/media-tools/layerDocument.ts";
import { parseDocument, serializeDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  applyCommand,
  createDocument,
  createNode,
  canAddReference,
  usableVideoNode,
  type CanvasNode,
  type CanvasResource,
  derivedNodeTitle,
  nextNodeTitle,
  takenNodeTitles,
  type CanvasNodeKind,
} from "../../../apps/web/src/features/providers/model.ts";
import {
  sameCanvasContent,
  createHistory,
  recordChange,
  undo,
  redo,
  executeCommand,
} from "../../../apps/web/src/features/canvas/history.ts";
import {
  absolutePosition,
  arrangeNodes,
  boundsOfNodes,
  fitViewport,
} from "../../../apps/web/src/features/canvas/geometry.ts";
import { connectedCreationKinds, referenceIssue } from "../../../apps/web/src/features/canvas/connectionPolicy.ts";
import { assembleNode, assemblyIssue } from "../../../apps/web/src/features/media-tools/editorAssembly.ts";
import { subjectWithResource } from "../../../apps/web/src/features/library/subjectMedia.ts";
import { subjectError, timelineError, toolError } from "../../../apps/web/src/features/canvas/dataBoundary.ts";
import {
  copySelection,
  pasteFragment,
  resourceFromNode,
  stackSelection,
  cutSelection,
} from "../../../apps/web/src/features/canvas/operations.ts";
import { backendReferenceIssue, type ModelConfig } from "../../../apps/web/src/backend/rules.ts";
import { createLocalStage } from "../../../apps/web/src/features/media-tools/stageDocument.ts";
import { addTimelineClip } from "../../../apps/web/src/features/timeline/timeline.ts";
import { assistantReferences } from "../../../apps/web/src/features/assistant/assistantReferences.ts";
import {
  changeGenerationSettings,
  generationBlocker,
  generationDefaults,
} from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import {
  parseGenerationJob,
  reconcileGenerationJobs,
} from "../../../apps/web/src/features/canvas/generationHistory.ts";
import { readImportBatch } from "../../../apps/web/src/features/library/importBatch.ts";
import { persistCurrentDocument } from "../../../apps/web/src/features/canvas/projectManagement.ts";
import { visibleSelectionIds } from "../../../apps/web/src/features/media-tools/stackProjection.ts";
import { placeResults } from "../../../apps/web/src/features/canvas/linkedResults.ts";
import { displayNodeTitle } from "../../../apps/web/src/features/canvas/nodeTitle.ts";
import { searchNodes } from "../../../apps/web/src/features/canvas/nodeSearch.ts";
import {
  NODE_STAT_ORDER,
  countNodesByKind,
  totalNodeCount,
} from "../../../apps/web/src/features/canvas/nodeStats.ts";
import type { MessageKey } from "../../../apps/web/src/i18n/types.ts";
import {
  adoptableVersion,
  artifactDetail,
  artifactDetailKey,
  artifactNote,
  artifactRoleKey,
  isSeparationTrack,
} from "../../../apps/web/src/features/canvas/artifactLabel.ts";

// Canvas Model
{
  test("Canvas Model — createNode / createDocument", () => {
    // resizing a group keeps locked and nested children in world space
    {
      const group = createNode("group", { x: 100, y: 200 });
      const child = {
        ...createNode("group", { x: 20, y: 30 }),
        parentId: group.id,
        locked: true,
      };
      const leaf = { ...createNode("image", { x: 10, y: 10 }), parentId: child.id };
      const before = { ...createDocument(), nodes: [group, child, leaf] };
      const after = applyCommand(before, {
        type: "resize-node",
        id: group.id,
        position: { x: 40, y: 150 },
        width: group.width + 60,
        height: group.height + 50,
      });
      for (let i = 1; i < before.nodes.length; i++)
        assert.deepEqual(
          absolutePosition(after.nodes[i]!, after.nodes),
          absolutePosition(before.nodes[i]!, before.nodes),
        );
      assert.equal(after.nodes[1]!.locked, true);
      assert.equal(after.nodes[1]!.data, child.data);
      assert.equal(after.nodes[2], leaf);
      assert.equal(
        applyCommand(before, {
          type: "resize-node",
          id: child.id,
          width: 500,
          height: 500,
        }),
        before,
      );
      assert.throws(
        () =>
          applyCommand(before, {
            type: "resize-node",
            id: group.id,
            width: NaN,
            height: 500,
          }),
        /尺寸/,
      );
    }
    // group and child multiselection translates once; deletion removes attached edges
    {
      const group = createNode("group", { x: -100, y: 40 });
      const image = {
        ...createNode("image", { x: 20, y: 30 }),
        parentId: group.id,
      };
      const text = createNode("text", { x: 900, y: 200 });
      const document = {
        ...createDocument(),
        nodes: [group, image, text],
        edges: [{ id: "edge", source: image.id, target: text.id }],
      };
      const moved = applyCommand(document, {
        type: "move-nodes",
        ids: [group.id, image.id],
        delta: { x: 50, y: -10 },
      });
      assert.deepEqual(moved.nodes[1]!.position, image.position);
      assert.deepEqual(absolutePosition(moved.nodes[1]!, moved.nodes), {
        x: -30,
        y: 60,
      });
      assert.deepEqual(document.nodes[0]!.position, { x: -100, y: 40 });
      const removed = applyCommand(moved, {
        type: "remove-nodes",
        ids: [group.id],
      });
      assert.deepEqual(
        removed.nodes.map((node) => node.id),
        [text.id],
      );
      assert.deepEqual(removed.edges, []);
    }
    // locked nodes reject edits and deletion; unlock remains an explicit operation
    {
      const node = { ...createNode("text"), locked: true };
      const document = { ...createDocument(), nodes: [node] };
      assert.equal(
        applyCommand(document, {
          type: "move-nodes",
          ids: [node.id],
          delta: { x: 10, y: 20 },
        }),
        document,
      );
      assert.equal(
        applyCommand(document, {
          type: "update-node",
          id: node.id,
          patch: { data: { text: "edit" } },
        }),
        document,
      );
      assert.equal(
        applyCommand(document, { type: "remove-nodes", ids: [node.id] }),
        document,
      );
      const unlocked = applyCommand(document, {
        type: "update-node",
        id: node.id,
        patch: { locked: false },
      });
      assert.equal(unlocked.nodes[0]!.locked, false);
      assert.equal(node.locked, true);
    }
    // deleting a group containing a locked descendant preserves the group and descendant
    {
      const group = createNode("group");
      const child = { ...createNode("image"), parentId: group.id, locked: true };
      const document = { ...createDocument(), nodes: [group, child] };
      assert.equal(
        applyCommand(document, { type: "remove-nodes", ids: [group.id] }),
        document,
      );
    }
    // document commands preserve unique node identity and reject dangling edge endpoints
    {
      const image = createNode("image");
      const document = { ...createDocument(), nodes: [image] };
      assert.throws(
        () => applyCommand(document, { type: "add-nodes", nodes: [image] }),
        /重复/,
      );
      assert.throws(
        () =>
          applyCommand(document, {
            type: "add-edge",
            edge: { id: "edge", source: image.id, target: "missing" },
          }),
        /两端/,
      );
    }
  });

  test("Canvas Model — layer commands keep multi-selection order and move by one visible step", () => {
    // layer commands keep multi-selection order and move by one visible step
    {
      const nodes = ["a", "b", "c", "d"].map((id) => ({
        ...createNode("image"),
        id,
      }));
      const document = { ...createDocument(), nodes };
      const forward = applyCommand(document, {
        type: "reorder-nodes",
        ids: ["a", "b"],
        direction: "forward",
      });
      assert.deepEqual(
        forward.nodes.map((node) => node.id),
        ["c", "a", "b", "d"],
      );
      const back = applyCommand(forward, {
        type: "reorder-nodes",
        ids: ["d"],
        direction: "back",
      });
      assert.deepEqual(
        back.nodes.map((node) => node.id),
        ["d", "c", "a", "b"],
      );
      assert.deepEqual(
        document.nodes.map((node) => node.id),
        ["a", "b", "c", "d"],
      );
    }
    // bounds and fit cover negative coordinates and nested children within zoom bounds
    {
      const parent = createNode("group", { x: -200, y: -100 });
      const child = {
        ...createNode("image", { x: 20, y: 10 }),
        parentId: parent.id,
        width: 100,
        height: 50,
      };
      const bounds = boundsOfNodes([child], [parent, child]);
      assert.deepEqual(bounds, { x: -180, y: -90, width: 100, height: 50 });
      assert.deepEqual(fitViewport(bounds, { width: 300, height: 200 }, 50), {
        x: 410,
        y: 230,
        zoom: 2,
      });
      assert.equal(
        fitViewport(
          { x: 0, y: 0, width: 1000000, height: 1000000 },
          { width: 300, height: 200 },
        ).zoom,
        0.08,
      );
      assert.equal(
        fitViewport(
          { x: 0, y: 0, width: 1, height: 1 },
          { width: 1000, height: 1000 },
        ).zoom,
        8,
      );
      assert.equal(boundsOfNodes([]), null);
    }
    // arrangement honors variable heights, locks, and existing group coordinates
    {
      const a = { ...createNode("image", { x: 0, y: 0 }), width: 100, height: 50 };
      const b = {
        ...createNode("image", { x: 500, y: 10 }),
        width: 200,
        height: 100,
      };
      const c = {
        ...createNode("image", { x: 900, y: 20 }),
        width: 100,
        height: 50,
      };
      const locked = { ...createNode("image", { x: 1200, y: 200 }), locked: true };
      const arranged = arrangeNodes(
        [a, b, c, locked],
        [a.id, b.id, c.id, locked.id],
        { columns: 2, gap: 20 },
      );
      assert.deepEqual(
        arranged.map((node) => node.position),
        [{ x: 0, y: 0 }, { x: 120, y: 0 }, { x: 0, y: 120 }, locked.position],
      );
      assert.equal(arranged[3], locked);
    }
    // reference commands allow self references and keep duplicate relationships unchanged
    {
      const a = createNode("image", undefined, { src: "data:image/fixture" }),
        b = createNode("video");
      const doc = { ...createDocument(), nodes: [a, b] };
      const connected = applyCommand(doc, {
        type: "add-edge",
        edge: { id: "first", source: a.id, target: b.id },
      });
      assert.equal(
        applyCommand(connected, {
          type: "add-edge",
          edge: {
            id: "second",
            source: a.id,
            target: b.id,
            sourceHandle: "out",
            targetHandle: "in",
          },
        }),
        connected,
      );
      assert.equal(canAddReference(connected, a.id, a.id), true);
      const self = applyCommand(connected, {
        type: "add-edge",
        edge: { id: "self", source: a.id, target: a.id },
      });
      assert.deepEqual(self.edges, [
        ...connected.edges,
        { id: "self", source: a.id, target: a.id },
      ]);
      assert.equal(
        applyCommand(self, {
          type: "add-edge",
          edge: { id: "self-again", source: a.id, target: a.id },
        }),
        self,
      );
      assert.equal(canAddReference(doc, a.id, a.id, "post_edit_result"), false);
    }
    // reference commands and port previews allow direct and transitive cycles
    {
      const [a, b, c, d] = Array.from({ length: 4 }, () =>
        createNode("image", undefined, { src: "data:image/fixture" }),
      );
      const initial = { ...createDocument(), nodes: [a!, b!, c!, d!] };
      const chain = applyCommand(initial, {
        type: "batch",
        commands: [
          { type: "add-edge", edge: { id: "ab", source: a!.id, target: b!.id } },
          { type: "add-edge", edge: { id: "bc", source: b!.id, target: c!.id } },
        ],
      });
      for (const [source, target] of [
        [b!.id, a!.id],
        [c!.id, a!.id],
      ]) {
        assert.equal(canAddReference(chain, source, target), true);
        const edge = { id: "cycle", source: source!, target: target! };
        const connected = applyCommand(chain, { type: "add-edge", edge });
        assert.deepEqual(connected.edges, [...chain.edges, edge]);
        const parsed = parseDocument(connected);
        assert.equal(parsed.ok, true);
        if (parsed.ok) assert.deepEqual(parsed.value.edges, connected.edges);
      }
      assert.equal(canAddReference(chain, a!.id, c!.id), true);
      assert.equal(canAddReference(chain, d!.id, b!.id), true);
      assert.equal(canAddReference(chain, a!.id, "absent"), false);
    }
  });

  test("Canvas Model — createDocument / applyCommand", () => {
    // cyclic documents accept further references without deleting retained edges
    {
      const [a, b, c] = Array.from({ length: 3 }, () =>
        createNode("image", undefined, { src: "data:image/fixture" }),
      );
      const old = {
        ...createDocument(),
        nodes: [a!, b!, c!],
        edges: [
          { id: "ab", source: a!.id, target: b!.id },
          { id: "ba", source: b!.id, target: a!.id },
        ],
      };
      assert.equal(canAddReference(old, c!.id, a!.id), true);
      const added = applyCommand(old, {
        type: "add-edge",
        edge: { id: "ca", source: c!.id, target: a!.id },
      });
      assert.deepEqual(added.edges.slice(0, 2), old.edges);
      assert.equal(canAddReference(added, b!.id, c!.id), true);
    }
    // locking a group protects nested nodes and their live references until the group is unlocked
    {
      const group = { ...createNode("group"), locked: true };
      const inner = { ...createNode("group"), parentId: group.id };
      const image = { ...createNode("image"), parentId: inner.id };
      const source = createNode("image");
      const document = {
        ...createDocument(),
        nodes: [
          group,
          inner,
          {
            ...image,
            data: {
              ...image.data,
              settings: {
                ...createDocument().settings,
                firstFrameNodeId: source.id,
              },
            },
          },
          source,
        ],
        edges: [{ id: "frame", source: source.id, target: image.id }],
      };
      const commands: import("../../../apps/web/src/features/providers/model.ts").CanvasCommand[] = [
        { type: "move-nodes", ids: [image.id], delta: { x: 20, y: 30 } },
        {
          type: "update-node",
          id: image.id,
          patch: { data: { title: "changed" } },
        },
        {
          type: "update-node",
          id: image.id,
          patch: { locked: false, position: { x: 20, y: 30 } },
        },
        { type: "resize-node", id: image.id, width: 500, height: 500 },
        { type: "remove-nodes", ids: [image.id, inner.id, source.id] },
        { type: "reorder-nodes", ids: [image.id], direction: "front" },
        { type: "remove-edges", ids: ["frame"] },
      ];
      for (const command of commands)
        assert.equal(applyCommand(document, command), document, command.type);
      const unlocked = applyCommand(document, {
        type: "update-node",
        id: group.id,
        patch: { locked: false },
      });
      assert.equal(unlocked.nodes[2]!.locked, false);
      const moved = applyCommand(unlocked, commands[0]!);
      assert.deepEqual(moved.nodes[2]!.position, {
        x: image.position.x + 20,
        y: image.position.y + 30,
      });
      assert.equal(moved.nodes[0]!.locked, false);
    }
    // replacing media drops old pixel edits and metadata but allows atomic layer output
    {
      const oldSrc = "data:image/svg+xml,old",
        newSrc = "data:image/svg+xml,new";
      const layers = createLayerDocument(oldSrc, 100, 100);
      const image = createNode(
        "image",
        { x: 40, y: 30 },
        {
          src: oldSrc,
          layers,
          mimeType: "image/svg+xml",
          assetState: "ready",
          media: { width: 100, height: 100 },
          settings: createDocument().settings,
          prompt: "keep prompt",
        },
      );
      image.data.taskDraft = createCanvasToolTask(
        "cutout",
        [image.id],
        { selectionMode: "manual" },
        {
          sourceNodeId: image.id,
          width: 100,
          height: 100,
          maskDataUrl: "data:image/png;base64,mask",
        },
      );
      const before = { ...createDocument(), nodes: [image] };
      const renamed = applyCommand(before, {
        type: "update-node",
        id: image.id,
        patch: { data: { title: "renamed" } },
      });
      assert.equal(renamed.nodes[0]!.data.layers, layers);
      const replaced = applyCommand(before, {
        type: "update-node",
        id: image.id,
        patch: {
          data: { src: newSrc, mimeType: "image/svg+xml", assetState: "ready" },
        },
      });
      assert.equal(replaced.nodes[0]!.data.layers, undefined);
      assert.equal(replaced.nodes[0]!.data.taskDraft, undefined);
      assert.equal(replaced.nodes[0]!.data.media, undefined);
      assert.equal(replaced.nodes[0]!.data.settings, image.data.settings);
      assert.equal(replaced.nodes[0]!.data.prompt, "keep prompt");
      assert.equal(parseDocument(replaced).ok, true);
      const newLayers = createLayerDocument(newSrc, 200, 100);
      const edited = applyCommand(before, {
        type: "update-node",
        id: image.id,
        patch: {
          data: {
            src: newSrc,
            layers: newLayers,
            media: { width: 200, height: 100 },
          },
        },
      });
      assert.equal(edited.nodes[0]!.data.layers, newLayers);
      assert.deepEqual(edited.nodes[0]!.data.media, { width: 200, height: 100 });
      const audio = applyCommand(before, {
        type: "update-node",
        id: image.id,
        patch: {
          type: "audio",
          data: { src: "data:audio/wav,new", mimeType: "audio/wav" },
        },
      });
      assert.equal(audio.nodes[0]!.data.layers, undefined);
      assert.equal(audio.nodes[0]!.data.settings, undefined);
      assert.equal(audio.nodes[0]!.data.media, undefined);
      assert.equal(audio.nodes[0]!.data.kind, "audio");
      assert.deepEqual(audio.nodes[0]!.position, image.position);
      assert.equal(parseDocument(audio).ok, true);
    }
  });

  test("Canvas Model — createNode", () => {
    // moving the viewport is not a business content change
    {
      const document = createDocument("View only");
      assert.equal(
        sameCanvasContent(document, {
          ...document,
          viewport: { x: 420, y: -80, zoom: 0.7 },
        }),
        true,
      );
      assert.equal(
        sameCanvasContent(document, { ...document, title: "Renamed" }),
        false,
      );
      assert.equal(
        sameCanvasContent(document, {
          ...document,
          nodes: [createNode("image")],
        }),
        false,
      );
      assert.equal(
        sameCanvasContent(document, {
          ...document,
          hiddenNodes: [createNode("text")],
        }),
        false,
      );
    }
    // empty media cards use the agreed shapes and adopt the file aspect once known
    {
      const blank = createNode("video");
      assert.deepEqual([blank.width, blank.height], [540, 300]);
      assert.deepEqual(
        [createNode("image").width, createNode("image").height],
        [300, 300],
      );
      const portrait = createNode("image", undefined, {
        src: "data:image/png;base64,a",
        media: { width: 1080, height: 1920 },
      });
      assert.deepEqual([portrait.width, portrait.height], [169, 300]);

      const before = { ...createDocument(), nodes: [blank] };
      const decoded = applyCommand(before, {
        type: "update-node",
        id: blank.id,
        patch: { data: { media: { width: 1000, height: 1000 } } },
      });
      assert.deepEqual(
        [decoded.nodes[0]!.width, decoded.nodes[0]!.height],
        [540, 540],
      );
      // A duration update or an unchanged size keeps a block the user resized.
      const resized = { ...decoded.nodes[0]!, width: 500, height: 200 };
      const same = applyCommand(
        { ...decoded, nodes: [resized] },
        {
          type: "update-node",
          id: blank.id,
          patch: {
            data: { media: { width: 1000, height: 1000, durationSeconds: 4 } },
          },
        },
      );
      assert.deepEqual([same.nodes[0]!.width, same.nodes[0]!.height], [500, 200]);
      // Text and audio blocks never follow pixel sizes.
      const audio = createNode("audio");
      assert.deepEqual([audio.width, audio.height], [300, 112]);
      const sound = applyCommand(
        { ...createDocument(), nodes: [audio] },
        {
          type: "update-node",
          id: audio.id,
          patch: { data: { media: { width: 10, height: 10 } } },
        },
      );
      assert.deepEqual(
        [sound.nodes[0]!.width, sound.nodes[0]!.height],
        [audio.width, audio.height],
      );
    }
    // a group color change is a business content change
    {
      const group = createNode("group");
      const document = { ...createDocument("Colors"), nodes: [group] };
      const colored = { ...document, nodes: [{ ...group, color: "#3e63dd" }] };
      assert.equal(sameCanvasContent(document, colored), false);
      assert.equal(
        sameCanvasContent(colored, { ...document, nodes: [{ ...group, color: "#3e63dd" }] }),
        true,
      );
      // Clearing the color back to the default is also saved.
      assert.equal(
        sameCanvasContent(colored, { ...document, nodes: [{ ...group, color: undefined }] }),
        false,
      );
      assert.equal(parseDocument(colored).ok, true);
      assert.equal(parseDocument({ ...document, nodes: [{ ...group, color: "blue" }] }).ok, false);
    }
    // a video reference only supplies a source when its media is usable
    {
      const video = createNode("video", { x: 0, y: 0 }, {
        src: "asset:video",
        assetState: "ready",
      });
      assert.equal(usableVideoNode(video), true);
      assert.equal(
        usableVideoNode({ ...video, data: { ...video.data, assetState: "missing" } }),
        false,
      );
      assert.equal(usableVideoNode({ ...video, data: { ...video.data, src: undefined } }), false);
      assert.equal(usableVideoNode(createNode("image")), false);
    }
  });
}

// Canvas Assembly
{
  function media(kind: "image" | "video" | "audio", seconds = 5) {
    return createNode(kind, undefined, {
      src: `data:${kind}/${crypto.randomUUID()}`,
      media: kind === "image" ? undefined : { durationSeconds: seconds },
    });
  }
  function connect(nodes: CanvasNode[], target: CanvasNode) {
    let doc = { ...createDocument(), nodes: [...nodes, target] };
    for (const source of nodes)
      doc = applyCommand(doc, {
        type: "add-edge",
        edge: { id: crypto.randomUUID(), source: source.id, target: target.id },
      });
    return doc;
  }

  test("Canvas Assembly — media / createNode", () => {
    // image and video subjects expose different menus, ports and reference validation
    {
      for (const kind of ["image", "video"] as const) {
        const source = media(kind),
          subject = createNode("subject");
        const doc = connect([source], subject);
        const subjectNow = doc.nodes.at(-1)!;
        assert.equal(subjectNow.data.subject!.main!.kind, kind);
        assert.equal(subjectNow.data.promptContent, undefined);
        const candidates = [
          "text",
          "image",
          "video",
          "audio",
          "timeline",
          "subject",
        ] as const;
        assert.deepEqual(
          connectedCreationKinds(doc, subject.id, "source", candidates),
          kind === "image" ? ["image", "video", "audio"] : ["video"],
        );
        for (const targetKind of candidates) {
          const target = createNode(targetKind);
          assert.equal(
            referenceIssue(
              { ...doc, nodes: [...doc.nodes, target] },
              subject.id,
              target.id,
            ) === null,
            (kind === "image" ? ["image", "video", "audio"] : ["video"]).includes(
              targetKind,
            ),
          );
        }
        const config = {
          inputRules: {
            allowedKinds: ["image", "video", "audio"],
            maxVideos: 1,
            maxAudios: 1,
            videoModes: ["reference"],
          },
        } as ModelConfig;
        const issue = backendReferenceIssue(
          subjectNow,
          { ...doc.settings, mode: "image" },
          config,
        );
        assert.equal(
          issue,
          kind === "video" ? "视频主体只能作为视频节点的参考" : null,
        );
      }
    }
    // subject assembly fills main then three auxiliaries, rejects overflow and conflicting media atomically
    {
      const images = Array.from({ length: 5 }, () => media("image"));
      const subject = createNode("subject");
      const doc = connect(images, subject);
      assert.equal(doc.edges.length, 4);
      const current = doc.nodes.at(-1)!;
      assert.equal(current.data.subject!.main!.nodeId, images[0]!.id);
      assert.deepEqual(
        current.data.subject!.auxiliaries.map((r) => r.nodeId),
        images.slice(1, 4).map((n) => n.id),
      );
      assert.equal(
        referenceIssue(doc, images[4]!.id, subject.id),
        "subject_capacity_exceeded",
      );
      const video = media("video"),
        audio = media("audio");
      const before = { ...doc, nodes: [...doc.nodes, video, audio] };
      for (const source of [video, audio])
        assert.equal(
          applyCommand(before, {
            type: "add-edge",
            edge: {
              id: crypto.randomUUID(),
              source: source.id,
              target: subject.id,
            },
          }),
          before,
        );
      const blank = createNode("subject"),
        long = media("video", 15.01),
        exact = media("video", 15);
      assert.equal(connect([long], blank).edges.length, 0);
      assert.equal(connect([exact], blank).edges.length, 1);
    }
    // timeline assembly inserts visual and audio snapshots without creating generation references
    {
      const sources = [media("image"), media("video", 3), media("audio", 4)];
      const timeline = createNode("timeline");
      const doc = connect(sources, timeline);
      assert.equal(doc.edges.length, 3);
      assert.ok(
        doc.edges.every((e) => e.intent === "assembly_input" && e.assemblySlotId),
      );
      const current = doc.nodes.at(-1)!;
      assert.equal(current.data.timeline!.tracks[0]!.clips.length, 2);
      assert.equal(
        current.data.timeline!.tracks.find((t) => t.kind === "audio")!.clips.length,
        1,
      );
      assert.equal(current.data.promptContent, undefined);
      assert.equal(
        referenceIssue(doc, timeline.id, sources[0]!.id),
        "source_type_unsupported",
      );
      assert.equal(
        referenceIssue(doc, sources[0]!.id, timeline.id),
        "duplicate_relation",
      );
      const disconnected = applyCommand(doc, {
        type: "remove-edges",
        ids: [doc.edges[1]!.id],
      });
      assert.equal(
        disconnected.nodes.at(-1)!.data.timeline!.tracks[0]!.clips.length,
        1,
      );
      const history = recordChange(createHistory(doc), disconnected);
      assert.deepEqual(undo(history).present, doc);
      assert.deepEqual(redo(undo(history)).present, disconnected);
      const serialized = serializeDocument(disconnected);
      assert.equal(serialized.ok, true);
      if (serialized.ok) {
        const restored = parseDocument(JSON.parse(serialized.value));
        assert.equal(restored.ok, true);
        if (restored.ok) assert.deepEqual(restored.value.edges, disconnected.edges);
      }
      const copy = pasteFragment(
        doc,
        copySelection(
          doc,
          doc.nodes.map((n) => n.id),
        ),
      );
      assert.equal(copy.document.edges.length, 6);
      const copiedTimeline = copy.document.nodes.at(-1)!;
      assert.ok(
        copy.document.edges
          .slice(3)
          .every((edge) =>
            copiedTimeline.data.timeline!.tracks.some((t) =>
              t.clips.some((c) => c.id === edge.assemblySlotId),
            ),
          ),
      );
    }
  });

  test("Canvas Assembly — media", () => {
    // editing an assembled subject removes obsolete links and disconnect removes bound slots
    {
      const subject = createNode("subject"),
        images = [media("image"), media("image")];
      const doc = connect(images, subject);
      const disconnected = applyCommand(doc, {
        type: "remove-edges",
        ids: [doc.edges[0]!.id],
      });
      assert.equal(disconnected.nodes.at(-1)!.data.subject!.main, undefined);
      assert.equal(disconnected.edges.length, 0);
      const current = doc.nodes.at(-1)!;
      const edited = applyCommand(doc, {
        type: "update-node",
        id: subject.id,
        patch: {
          data: {
            subject: { ...current.data.subject!, auxiliaries: [] },
          },
        },
      });
      assert.equal(edited.edges.length, 1);
      const replaced = applyCommand(doc, {
        type: "update-node",
        id: subject.id,
        patch: {
          data: {
            subject: {
              ...current.data.subject!,
              main: {
                id: "replacement",
                kind: "image",
                title: "Replacement",
                src: "data:image/new",
              },
            },
          },
        },
      });
      assert.equal(replaced.edges.length, 1);
      assert.equal(replaced.edges[0]!.source, images[1]!.id);
      const renamed = applyCommand(doc, {
        type: "update-node",
        id: subject.id,
        patch: {
          data: {
            subject: {
              ...current.data.subject!,
              main: { ...current.data.subject!.main!, title: "Renamed" },
            },
          },
        },
      });
      assert.equal(renamed.edges.length, 2);
      const video = media("video");
      delete video.data.media;
      assert.equal(
        referenceIssue(
          { nodes: [video, subject], edges: [] },
          video.id,
          subject.id,
        ),
        "source_duration_missing",
      );
      subject.locked = true;
      assert.equal(
        referenceIssue(
          { nodes: [images[0]!, subject], edges: [] },
          images[0]!.id,
          subject.id,
        ),
        "locked",
      );
    }
    // a subject node without subject data assembles instead of throwing
    {
      const source = media("image"),
        subject = createNode("subject");
      delete (subject.data as { subject?: unknown }).subject;
      // Loading such a node is accepted, so assembly must not dereference it blindly.
      assert.equal(assemblyIssue(source, subject), null);
      const assembled = assembleNode(source, subject);
      const data = assembled.node.data.subject!;
      assert.equal(data.main?.nodeId, source.id);
      assert.deepEqual(data.auxiliaries, []);
    }
    // subject media picks share the slot rules so an invalid subject is never built
    {
      const audio = media("audio"),
        image = media("image"),
        video = media("video", 20);
      const resource = (node: CanvasNode) => ({
        id: node.id,
        kind: node.type as "image" | "video" | "audio",
        title: node.data.title,
        src: node.data.src!,
        ...node.data.media,
      });
      // Voice without a main image used to reach the document and block every save.
      assert.throws(() => subjectWithResource(undefined, resource(audio)), /主图片/);
      assert.throws(() => subjectWithResource(undefined, resource(video)), /15 秒/);
      const filled = subjectWithResource(undefined, resource(image));
      assert.equal(filled.main?.id, image.id);
      assert.equal(subjectError(filled), null);
    }
  });
}

// Canvas Domains
{
  const image: CanvasResource = {
    id: "retained",
    kind: "image",
    title: "照片",
    src: "data:image/png;base64,aGVsbG8=",
    width: 100,
    height: 200,
  };
  function domainDocument() {
    const doc = createDocument(),
      picture = createNode(
        "image",
        { x: 0, y: 0 },
        { src: image.src, media: { width: 100, height: 200 } },
      ),
      timeline = createNode("timeline"),
      subject = createNode("subject"),
      tool = createNode("tool"),
      external = createNode("external");
    timeline.data.timeline = addTimelineClip(timeline.data.timeline!, {
      ...image,
      nodeId: picture.id,
    });
    subject.data.subject = {
      description: "参考外观",
      category: "character",
      main: image,
      auxiliaries: [],
    };
    tool.data.tool = {
      kind: "palette",
      fields: [{ name: "colors", values: ["#ffffff", "#000000"] }],
      palette: { name: "黑白" },
      provenance: { paletteId: "p", version: 2 },
    };
    external.data.external = {
      externalType: "director-stage",
      current: { versionId: "18446744073709551615" },
    };
    external.data.localStage = createLocalStage();
    picture.data.layers = createLayerDocument(image.src!, 100, 200);
    picture.data.taskDraft = {
      version: 1,
      tool: "crop",
      sourceNodeIds: [picture.id],
      parameters: { aspect: "1:1" },
    };
    return { ...doc, nodes: [picture, timeline, subject, tool, external] };
  }

  test("production persistence retains every authored node domain and clones nested settings/assets", () => {
    const doc = domainDocument(),
      result = serializeDocument(doc);
    assert.equal(result.ok, true);
    if (!result.ok) return;
    const parsed = parseDocument(result.value);
    assert.equal(parsed.ok, true);
    if (!parsed.ok) return;
    assert.deepEqual(parsed.value, doc);
    parsed.value.nodes[1]!.data.timeline!.tracks[0]!.clips[0]!.resource.title =
      "changed";
    assert.equal(
      doc.nodes[1]!.data.timeline!.tracks[0]!.clips[0]!.resource.title,
      "照片",
    );
    assert.deepEqual(resourceFromNode(doc.nodes[0]!), {
      id: `node:${doc.nodes[0]!.id}`,
      nodeId: doc.nodes[0]!.id,
      kind: "image",
      title: "图片",
      src: image.src,
      width: 100,
      height: 200,
    });
  });

  test("Canvas Domains — subject and timeline boundaries reject wrong roles, duplicates, overlapping audio and fake enum objects", () => {
    // subject and timeline boundaries reject wrong roles, duplicates, overlapping audio and fake enum objects
    {
      assert.match(
        subjectError({ description: "", category: "", auxiliaries: [image] })!,
        /先添加/,
      );
      assert.match(
        subjectError({
          description: "",
          category: "",
          main: image,
          auxiliaries: [image],
        })!,
        /重复/,
      );
      assert.match(
        subjectError({
          description: "",
          category: "",
          main: image,
          auxiliaries: [],
          voice: { id: "v", kind: "audio", title: "voice", durationSeconds: 16 },
        })!,
        /15/,
      );
      const timeline = createNode("timeline").data.timeline!;
      const clip = {
        id: "a",
        resource: {
          id: "sound",
          kind: "audio",
          title: "audio",
          durationSeconds: 5,
        },
        start: 0,
        inPoint: 0,
        outPoint: 5,
        speed: 1,
        volume: 1,
        muted: false,
      };
      assert.match(
        timelineError({
          ...timeline,
          tracks: [
            ...timeline.tracks,
            {
              id: "audio",
              kind: "audio",
              title: "a",
              muted: false,
              clips: [clip, { ...clip, id: "b", start: 4 }],
            },
          ],
        })!,
        /重叠/,
      );
      assert.ok(
        timelineError({
          ...timeline,
          tracks: [{ ...timeline.tracks[0], kind: { toString: () => "visual" } }],
        }),
      );
      assert.ok(toolError({ kind: { toString: () => "camera" }, fields: [] }));
    }
    // stack copy includes root members and rewrites identities; removal repairs stack but retains timeline snapshots
    {
      const original = domainDocument(),
        stacked = stackSelection(
          original,
          original.nodes.slice(0, 2).map((node) => node.id),
        ),
        stack = stacked.nodes.at(-1)!;
      const pasted = pasteFragment(stacked, copySelection(stacked, [stack.id]));
      const copied = pasted.document.nodes.filter((node) =>
          pasted.ids.includes(node.id),
        ),
        newStack = copied.find((node) => node.type === "stack")!;
      assert.equal(newStack.data.stack!.nodeIds.length, 2);
      assert.ok(
        newStack.data.stack!.nodeIds.every((id) => pasted.ids.includes(id)),
      );
      const copiedTimeline = copied.find((node) => node.type === "timeline")!,
        copiedImage = copied.find((node) => node.type === "image")!;
      assert.equal(
        copiedTimeline.data.timeline!.tracks[0]!.clips[0]!.resource.nodeId,
        copiedImage.id,
      );
      const removed = applyCommand(stacked, {
        type: "remove-nodes",
        ids: [original.nodes[0]!.id],
      });
      assert.equal(removed.nodes.at(-1)!.data.stack!.nodeIds.length, 1);
      assert.equal(
        removed.nodes.find((node) => node.type === "timeline")!.data.timeline!
          .tracks[0]!.clips[0]!.resource.src,
        image.src,
      );
      const locked = {
        ...stacked,
        nodes: stacked.nodes.map((node) =>
          node.id === stack.id ? { ...node, locked: true } : node,
        ),
      };
      assert.equal(
        applyCommand(locked, {
          type: "remove-nodes",
          ids: [original.nodes[0]!.id],
        }),
        locked,
      );
    }
    // generation frame and tool references remap only copied nodes and clear when disconnected/deleted
    {
      const image = createNode("image"),
        video = createNode("video");
      video.data.settings = {
        ...createDocument().settings,
        videoMode: "first-last",
        firstFrameNodeId: image.id,
        audioCreationType: "music",
        audioMode: "tts",
        voiceName: "voice",
        imagePreset: "none",
      };
      video.data.taskDraft = {
        version: 1,
        tool: "video-edit",
        sourceNodeIds: [image.id, video.id],
        parameters: { prompt: "edit" },
        selection: { sourceNodeId: image.id, width: 100, height: 100 },
      };
      const document = {
        ...createDocument(),
        nodes: [image, video],
        edges: [{ id: "edge", source: image.id, target: video.id }],
      };
      const roundtrip = parseDocument(document);
      assert.equal(roundtrip.ok, true);
      const pasted = pasteFragment(
        document,
        copySelection(document, [image.id, video.id]),
      );
      const copies = pasted.document.nodes.slice(2);
      assert.equal(copies[1]!.data.settings!.firstFrameNodeId, copies[0]!.id);
      assert.deepEqual(
        copies[1]!.data.taskDraft!.sourceNodeIds,
        copies.map((node) => node.id),
      );
      const isolated = pasteFragment(document, copySelection(document, [video.id]));
      assert.equal(
        isolated.document.nodes.at(-1)!.data.settings!.firstFrameNodeId,
        undefined,
      );
      const disconnected = applyCommand(document, {
        type: "remove-edges",
        ids: ["edge"],
      });
      assert.equal(
        disconnected.nodes[1]!.data.settings!.firstFrameNodeId,
        undefined,
      );
      const removed = applyCommand(document, {
        type: "remove-nodes",
        ids: [image.id],
      });
      assert.equal(removed.nodes[0]!.data.settings!.firstFrameNodeId, undefined);
      assert.deepEqual(removed.nodes[0]!.data.taskDraft!.sourceNodeIds, [video.id]);
      assert.equal(removed.nodes[0]!.data.taskDraft!.selection, undefined);
    }
  });

  test("Canvas Domains — new domains participate in no-op detection and one-step undo/redo without serializing assets", () => {
    // new domains participate in no-op detection and one-step undo/redo without serializing assets
    {
      const document = domainDocument();
      let history = createHistory(document);
      history = recordChange(history, structuredClone(document));
      assert.equal(history.past.length, 0);
      const next = structuredClone(document);
      next.nodes[1]!.data.timeline!.tracks[0]!.clips[0]!.outPoint = 3;
      next.nodes[4]!.data.localStage!.objects[0]!.position.x = 5;
      next.nodes[0]!.data.taskDraft!.parameters.aspect = "16:9";
      next.nodes[0]!.data.layers!.layers[0]!.opacity = 0.4;
      history = recordChange(history, next);
      assert.equal(history.past.length, 1);
      assert.deepEqual(undo(history).present, document);
      assert.deepEqual(redo(undo(history)).present, next);
    }
    // temporary URLs nested in retained domains fail persistence explicitly
    {
      const document = domainDocument();
      document.nodes[1]!.data.timeline!.tracks[0]!.clips[0]!.resource.src =
        "blob:temporary";
      const result = serializeDocument(document);
      assert.equal(result.ok, false);
      if (!result.ok) assert.equal(result.error.code, "transient-media");
    }
    // locked live references protect their source and ancestors against deletion or disconnection
    {
      const group = createNode("group"),
        image = { ...createNode("image"), parentId: group.id },
        video = { ...createNode("video"), locked: true };
      video.data.settings = {
        ...createDocument().settings,
        firstFrameNodeId: image.id,
      };
      const document = {
        ...createDocument(),
        nodes: [group, image, video],
        edges: [{ id: "e", source: image.id, target: video.id }],
      };
      assert.equal(
        applyCommand(document, { type: "remove-nodes", ids: [group.id, image.id] }),
        document,
      );
      assert.equal(
        applyCommand(document, { type: "remove-edges", ids: ["e"] }),
        document,
      );
      const task = {
        ...video,
        data: {
          ...video.data,
          settings: undefined,
          taskDraft: {
            version: 1 as const,
            tool: "crop" as const,
            sourceNodeIds: [image.id],
            parameters: {},
          },
        },
      };
      const taskDoc = { ...document, nodes: [group, image, task] };
      assert.equal(
        applyCommand(taskDoc, { type: "remove-nodes", ids: [image.id] }),
        taskDoc,
      );
    }
  });
}

// Canvas Remaining
{
  test("Canvas Remaining — mixed batch imports preserve success order and original replacement index", async () => {
    // mixed batch imports preserve success order and original replacement index
    {
      const files = ["first.png", "broken.png", "last.png"].map(
        (name) => new File(["x"], name),
      );
      const result = await readImportBatch(
        files,
        async (file) => {
          if (file.name === "broken.png") throw new Error("decode failed");
          return file.name;
        },
        new AbortController().signal,
      );
      assert.deepEqual(
        result.successes.map((x) => [x.index, x.value]),
        [
          [0, "first.png"],
          [2, "last.png"],
        ],
      );
      assert.deepEqual(result.failures, [
        { name: "broken.png", message: "decode failed" },
      ]);
    }
    // cancelling a partial batch rejects the entire commit
    {
      const controller = new AbortController();
      let read = 0;
      await assert.rejects(
        readImportBatch(
          [new File(["a"], "a.png"), new File(["b"], "b.png")],
          async () => {
            if (++read === 2) controller.abort();
            return "media";
          },
          controller.signal,
        ),
        { name: "AbortError" },
      );
    }
    // assistant snapshots explicit eligible references without conflating independent owners
    {
      const text = createNode("text", undefined, { text: "selected text" });
      const image = createNode("image", undefined, {
        src: "data:image/png;base64,YQ==",
      });
      const missing = createNode("image", undefined, {
        src: "broken",
        assetState: "missing",
      });
      const result = assistantReferences([
        text,
        image,
        { ...image, id: "copy" },
        missing,
        createNode("external"),
      ]);
      assert.deepEqual(
        result.map((x) => x.kind),
        ["text", "image", "image"],
      );
      assert.notEqual(result[1]!.nodeId, result[2]!.nodeId);
      text.data.text = "later";
      assert.equal(result[0]!.text, "selected text");
    }
    // history stores an independent request/result and rejects session-only media
    {
      const job = {
        id: "1",
        nodeId: "gone",
        title: "history",
        time: "12:00",
        status: "succeeded" as const,
        request: {
          kind: "image" as const,
          title: "request",
          prompt: "test",
          settings: generationDefaults("image"),
        },
        outputs: [
          {
            kind: "image" as const,
            title: "result",
            src: "data:image/png;base64,YQ==",
            mimeType: "image/png",
          },
        ],
      };
      const saved = parseGenerationJob(job);
      job.request.prompt = "changed";
      assert.equal(saved.request!.prompt, "test");
      assert.throws(() =>
        parseGenerationJob({
          ...job,
          outputs: [{ ...job.outputs[0], src: "blob:session" }],
        }),
      );
      assert.throws(() => parseGenerationJob({ ...job, status: "invented" }));
    }
    // product views resolves its complete observed preset and rejects stale settings
    {
      const before = {
        ...generationDefaults("image"),
        aspectRatio: "9:16",
        resolution: "4K",
        count: 4,
      };
      const normalized = changeGenerationSettings(before, {
        imagePreset: "product-views",
      });
      assert.deepEqual(
        [
          normalized.model,
          normalized.aspectRatio,
          normalized.resolution,
          normalized.count,
        ],
        ["Seedream 5.0 Pro", "16:9", "2K", 1],
      );
      assert.equal(
        generationBlocker({ ...normalized, prompt: "product" }, []),
        null,
      );
      assert.match(
        generationBlocker(
          { ...normalized, prompt: "product", aspectRatio: "9:16" },
          [],
        )!,
        /16:9/,
      );
    }
  });

  test("Canvas Remaining — cutting a stack moves its full member set once and leaves locked stacks untouched", async () => {
    // cutting a stack moves its full member set once and leaves locked stacks untouched
    {
      const a = createNode("image"),
        b = createNode("image");
      const document = stackSelection({ ...createDocument(), nodes: [a, b] }, [
        a.id,
        b.id,
      ]);
      const stack = document.nodes.find((n) => n.type === "stack")!;
      const cut = cutSelection(document, [stack.id]);
      assert.equal(cut.document.nodes.length, 0);
      assert.equal(
        pasteFragment(cut.document, cut.fragment!).document.nodes.length,
        3,
      );
      const locked = {
        ...document,
        nodes: document.nodes.map((n) =>
          n.id === a.id ? { ...n, locked: true } : n,
        ),
      };
      const blocked = cutSelection(locked, [stack.id]);
      assert.equal(blocked.document, locked);
      assert.equal(blocked.fragment, undefined);
    }
    // switch persistence catches a generated result arriving during its first write
    {
      let current = createDocument("A");
      const writes: (typeof current)[] = [];
      const result = await persistCurrentDocument(
        () => current,
        async (snapshot) => {
          writes.push(snapshot);
          if (writes.length === 1)
            current = { ...current, nodes: [createNode("image")] };
          return true;
        },
      );
      assert.equal(result, true);
      assert.equal(writes.length, 2);
      assert.equal(writes[1], current);
      assert.equal(writes[1]!.nodes.length, 1);
    }
    // pasted stack selection resolves folded member identities to the single visible card
    {
      const a = createNode("image"),
        b = createNode("image");
      const document = stackSelection({ ...createDocument(), nodes: [a, b] }, [
        a.id,
        b.id,
      ]);
      const ids = visibleSelectionIds(
        document.nodes,
        document.nodes.map((n) => n.id),
      );
      assert.deepEqual(ids, [document.nodes.find((n) => n.type === "stack")!.id]);
    }
    // history sync resolves interrupted failures without inventing outputs
    {
      const job = {
        id: "local",
        nodeId: "gone",
        title: "task",
        time: "12:00",
        status: "interrupted" as const,
        taskId: "server",
      };
      const next = reconcileGenerationJobs(
        [job],
        [{ id: "server", status: "failed", error: "provider unavailable" }],
      );
      assert.equal(next[0]!.status, "failed");
      assert.equal(next[0]!.message, "provider unavailable");
      assert.equal(next[0]!.outputs, undefined);
    }
  });
}

// Canvas Node Titles
{
  test("Canvas Node Titles — createDocument / createNode", () => {
    // hidden sources reserve their default numbers and retain titles when restored
    {
      const nodes = Array.from({ length: 4 }, (_, index) =>
        createNode("image", undefined, { title: `图片 ${index + 1}` }),
      );
      const initial = { ...createDocument(), nodes };
      const hidden = applyCommand(initial, {
        type: "hide-nodes",
        ids: [nodes[0].id],
      });
      const added = applyCommand(hidden, {
        type: "add-nodes",
        nodes: [createNode("image")],
        titlePrefix: "图片",
      });
      assert.equal(added.nodes.at(-1)!.data.title, "图片 5");
      const restored = applyCommand(added, {
        type: "add-nodes",
        nodes: [nodes[0]],
      });
      assert.deepEqual(
        restored.nodes.map((node) => node.data.title),
        ["图片 2", "图片 3", "图片 4", "图片 5", "图片 1"],
      );
      assert.equal(restored.hiddenNodes?.length, 0);
      assert.equal(initial.nodes[0].data.title, "图片 1");
    }
    // number gaps, hidden highest numbers, and custom titles do not cause collisions
    {
      const document = {
        ...createDocument(),
        nodes: [
          createNode("image", undefined, { title: "图片 3" }),
          createNode("image", undefined, { title: "封面 2026" }),
          createNode("image", undefined, { title: "图片 12 草稿" }),
          createNode("text", undefined, { title: "图片 10" }),
          createNode("text", undefined, { title: "图片 999" }),
        ],
        hiddenNodes: [createNode("image", undefined, { title: "图片 9" })],
      };
      const before = structuredClone(document);
      assert.equal(nextNodeTitle(document, "image", "图片"), "图片 11");
      assert.deepEqual(document, before);
      assert.equal(
        nextNodeTitle({ ...document, hiddenNodes: [] }, "image", "图片"),
        "图片 4",
      );
    }
    // queued and batched creations allocate names from the latest applied state
    {
      const document = {
        ...createDocument(),
        hiddenNodes: [createNode("image", undefined, { title: "图片 4" })],
      };
      // Both commands were prepared from the same state before a UI rerender.
      const pending = [0, 1].map(() => ({
        type: "add-nodes" as const,
        nodes: [createNode("image", undefined, { title: "图片 5" })],
        titlePrefix: "图片",
      }));
      let history = createHistory(document);
      for (const command of pending) history = executeCommand(history, command);
      assert.deepEqual(
        history.present.nodes.map((node) => node.data.title),
        ["图片 5", "图片 6"],
      );
      const batch = applyCommand(document, {
        type: "add-nodes",
        nodes: pending.flatMap((command) => command.nodes),
        titlePrefix: "图片",
      });
      assert.deepEqual(
        batch.nodes.map((node) => node.data.title),
        ["图片 5", "图片 6"],
      );
      assert.equal(pending[1].nodes[0].data.title, "图片 5");
    }
    // explicit and imported titles remain unchanged, including existing duplicates
    {
      const document = {
        ...createDocument(),
        nodes: [createNode("image", undefined, { title: "图片 4" })],
      };
      const imported = createNode("image", undefined, { title: "图片 4" });
      const custom = createNode("image", undefined, { title: "封面" });
      const result = applyCommand(document, {
        type: "add-nodes",
        nodes: [imported, custom],
      });
      assert.deepEqual(
        result.nodes.map((node) => node.data.title),
        ["图片 4", "图片 4", "封面"],
      );
    }
    // default numbering applies to all node kinds and handles long numeric suffixes
    {
      const kinds: CanvasNodeKind[] = [
        "image",
        "video",
        "audio",
        "text",
        "file",
        "group",
        "timeline",
        "subject",
        "stack",
        "tool",
        "external",
      ];
      for (const kind of kinds) {
        const label = `类型 (${kind})`;
        const document = {
          ...createDocument(),
          hiddenNodes: [createNode(kind, undefined, { title: `${label} 12` })],
        };
        assert.equal(nextNodeTitle(document, kind, label), `${label} 13`);
        assert.equal(nextNodeTitle(createDocument(), kind, label), `${label} 1`);
      }
      const document = {
        ...createDocument(),
        nodes: [createNode("image", undefined, { title: "图片 9007199254740992" })],
      };
      assert.equal(
        nextNodeTitle(document, "image", "图片"),
        "图片 9007199254740993",
      );
    }
  });

  test("copies and derived results never reuse the source title", () => {
    const source = createNode("video", undefined, {
      title: "无声视频",
      src: "blob:video",
      mimeType: "video/mp4",
      mediaRole: "asset",
    });
    const document = { ...createDocument(), nodes: [source] };
    const titles = takenNodeTitles(document);
    assert.equal(derivedNodeTitle("无声视频", titles), "无声视频 2");
    assert.equal(derivedNodeTitle("无声视频", titles), "无声视频 3");
    assert.equal(derivedNodeTitle("全新素材", titles), "全新素材");
    // Numbered names continue their own series instead of stacking suffixes.
    const numbered = {
      ...createDocument(),
      nodes: [
        createNode("video", undefined, { title: "视频 2" }),
        createNode("video", undefined, { title: "视频 3" }),
      ],
    };
    assert.equal(derivedNodeTitle("视频 2", takenNodeTitles(numbered)), "视频 4");

    const pasted = pasteFragment(document, copySelection(document, [source.id]));
    assert.deepEqual(
      pasted.document.nodes.map((node) => node.data.title),
      ["无声视频", "无声视频 2"],
    );
    const twice = pasteFragment(
      pasted.document,
      copySelection(pasted.document, [source.id]),
    );
    assert.deepEqual(
      twice.document.nodes.map((node) => node.data.title),
      ["无声视频", "无声视频 2", "无声视频 3"],
    );

    const [result] = placeResults(
      document,
      [
        {
          kind: "video",
          title: "无声视频",
          src: "blob:edited",
          mimeType: "video/mp4",
          byteSize: 10,
        },
      ],
      { x: 0, y: 0 },
    );
    assert.equal(result?.data.title, "无声视频 2");
  });
}

// Node Title
{
  test("Node Title — displayNodeTitle", () => {
    // default node names follow the active locale in both directions
    {
      assert.equal(displayNodeTitle("video", "视频 1", "en-US"), "Video 1");
      assert.equal(displayNodeTitle("video", "Video 1", "zh-CN"), "视频 1");
      assert.equal(displayNodeTitle("image", "图片", "en-US"), "Image");
      assert.equal(displayNodeTitle("group", "分组 2", "en-US"), "Group 2");
    }
    // custom names, empty names and non-default numbering stay intact
    {
      assert.equal(displayNodeTitle("video", "Opening shot", "zh-CN"), "Opening shot");
      assert.equal(displayNodeTitle("video", "视频 1 副本", "en-US"), "视频 1 副本");
      assert.equal(displayNodeTitle("video", "", "en-US"), "Video");
      assert.equal(displayNodeTitle("video", "Video 0", "zh-CN"), "Video 0");
    }
  });
}

// Node Search
{
  test("Node Search — createNode / searchNodes", () => {
    // search categories count the same normalized query across title, prompt and text
    {
      const image = createNode("image", undefined, { title: "Beach" });
      const video = createNode("video", undefined, {
        title: "镜头",
        prompt: "beach at dawn",
      });
      const text = createNode("text", undefined, {
        title: "笔记",
        text: "BEACH details",
      });
      const other = createNode("audio", undefined, { title: "风声" });
      const result = searchNodes([image, video, text, other], "  beach  ", "image");
      assert.deepEqual(result.nodes, [image]);
      assert.equal(result.counts.all, 3);
      assert.equal(result.counts.image, 1);
      assert.equal(result.counts.video, 1);
      assert.equal(result.counts.text, 1);
      assert.equal(result.counts.audio, 0);
      assert.equal(searchNodes([image, video], "不存在", "all").counts.all, 0);
    }
    // other includes local files, stacks and director stages and categories follow document changes
    {
      const nodes = [
        createNode("file"),
        createNode("stack"),
        createNode("external"),
        createNode("tool"),
      ];
      assert.deepEqual(searchNodes(nodes, "", "other").nodes, nodes.slice(0, 3));
      assert.equal(searchNodes(nodes, "", "all").counts.all, 4);
      assert.equal(searchNodes(nodes.slice(1), "", "other").counts.other, 2);
    }
  });
}

// Node Stats
{
  function node(type: CanvasNodeKind, id = `${type}-${Math.random()}`): CanvasNode {
    return {
      id,
      type,
      position: { x: 0, y: 0 },
      data: { kind: type } as CanvasNode["data"],
      width: 100,
      height: 100,
    };
  }

  test("Node Stats — countNodesByKind", () => {
    // empty canvas reports no rows and a zero total
    {
      assert.deepEqual(countNodesByKind([]), []);
      assert.equal(totalNodeCount([]), 0);
    }
    // a single kind reports one row with the right count
    {
      const nodes = [node("image", "a"), node("image", "b"), node("image", "c")];
      const rows = countNodesByKind(nodes);
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0], { kind: "image", label: "图片", count: 3 });
      assert.equal(totalNodeCount(nodes), 3);
    }
    // rows follow the fixed order, not the input order or the counts
    {
      const nodes = [
        node("group", "g"),
        node("text", "t1"),
        node("text", "t2"),
        node("image", "i1"),
        node("image", "i2"),
        node("image", "i3"),
      ];
      const kinds = countNodesByKind(nodes).map((row) => row.kind);
      assert.deepEqual(kinds, ["image", "text", "group"]);
    }
    // kinds with zero nodes are omitted
    {
      const rows = countNodesByKind([node("video", "v")]);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, "video");
    }
    // child nodes inside a group count toward their own kind
    {
      const child: CanvasNode = { ...node("image", "child"), parentId: "group-1" };
      const nodes = [node("group", "group-1"), child];
      const rows = countNodesByKind(nodes);
      assert.deepEqual(
        rows.map((row) => [row.kind, row.count]),
        [
          ["image", 1],
          ["group", 1],
        ],
      );
      assert.equal(totalNodeCount(nodes), 2);
    }
  });

  test("Node Stats — kinds outside the reported set are excluded from rows and total", () => {
    // kinds outside the reported set are excluded from rows and total
    {
      const nodes = [
        node("image", "i"),
        node("file", "f"),
        node("stack", "s"),
        node("tool", "o"),
        node("external", "e"),
      ];
      const rows = countNodesByKind(nodes);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].kind, "image");
      // The button total must equal the sum of the listed rows.
      assert.equal(totalNodeCount(nodes), 1);
    }
    // the row sum always equals the reported total
    {
      const nodes = [
        node("image", "i1"),
        node("video", "v1"),
        node("video", "v2"),
        node("text", "t1"),
        node("audio", "a1"),
        node("subject", "s1"),
        node("timeline", "l1"),
        node("group", "g1"),
        node("file", "f1"),
      ];
      const rows = countNodesByKind(nodes);
      const sum = rows.reduce((acc, row) => acc + row.count, 0);
      assert.equal(sum, totalNodeCount(nodes));
    }
    // every reported kind has a label and stays in the fixed order
    {
      const nodes = NODE_STAT_ORDER.map((kind) => node(kind, kind));
      const rows = countNodesByKind(nodes);
      assert.deepEqual(
        rows.map((row) => row.kind),
        [...NODE_STAT_ORDER],
      );
      for (const row of rows) assert.ok(row.label.length > 0);
    }
  });
}

// Artifact Label
{
  test("Artifact Label — a side artifact of one job is named, and only the primary is adopted", () => {
    // a side artifact of one job is named, and only the primary is adopted
    {
      assert.equal(adoptableVersion({}), true);
      assert.equal(adoptableVersion({ role: "primary" }), true);
      assert.equal(adoptableVersion({ role: "audio_track" }), false);
      assert.equal(adoptableVersion({ role: "dubbed_video" }), false);

      assert.equal(artifactRoleKey({}), null);
      assert.equal(artifactRoleKey({ role: "primary" }), null);
      assert.equal(
        artifactRoleKey({ role: "audio_track" }),
        "canvasNodes.version.artifact.audio_track",
      );
      assert.equal(
        artifactRoleKey({ role: "subtitle" }),
        "canvasNodes.version.artifact.subtitle",
      );
      assert.equal(artifactRoleKey({ role: "unrecorded" }), null);

      assert.equal(artifactDetail({ role: "audio_track", track: "speaker:0" }), "speaker:0");
      assert.equal(artifactDetail({ role: "subtitle", variant: "target_srt" }), "target_srt");
      assert.equal(artifactDetail({ role: "subtitle" }), "");

      assert.equal(
        artifactDetailKey({ role: "audio_track", track: "speaker:0" }),
        "canvasNodes.version.artifact.speaker",
      );
      assert.equal(
        artifactDetailKey({ role: "audio_track", track: "sfx:1" }),
        "canvasNodes.version.artifact.sfx",
      );
      assert.equal(
        artifactDetailKey({ role: "audio_track", track: "composite:0" }),
        "canvasNodes.version.artifact.composite",
      );
      assert.equal(
        artifactDetailKey({ role: "subtitle", variant: "target_srt" }),
        "canvasNodes.version.artifact.target_subtitle",
      );
      assert.equal(
        artifactDetailKey({ role: "subtitle", variant: "source_jsonl" }),
        "canvasNodes.version.artifact.source_jsonl",
      );
      assert.equal(
        artifactDetailKey({ role: "audio_track", track: "unknown:0" }),
        null,
      );
    }
    // separation stems are recognized by their job, not their track name
    {
      const separation = (taskType?: string, kind = "audio") => ({
        role: "audio_track",
        track: "bgm:0",
        inputSnapshot: { spec: { kind, parameters: { taskType } } },
      });
      assert.equal(isSeparationTrack(separation("separation")), true);
      assert.equal(isSeparationTrack(separation(undefined)), false);
      assert.equal(isSeparationTrack(separation("text2audio")), false);
      assert.equal(isSeparationTrack(separation("separation", "video")), false);
      assert.equal(isSeparationTrack({ role: "audio_track", track: "bgm:0" }), false);
    }
    // a source subtitle is not labeled with the target language
    {
      const labels: Partial<Record<MessageKey, string>> = {
        "canvasNodes.version.artifact.source_subtitle": "源字幕",
        "canvasNodes.version.artifact.source_jsonl": "源字幕 JSONL",
        "canvasNodes.version.artifact.target_subtitle": "目标字幕",
        "generation.language.en": "英语",
      };
      const translate = (key: MessageKey) => labels[key] ?? key;

      assert.equal(
        artifactNote(
          { role: "subtitle", variant: "source_srt", targetLanguage: "en" },
          translate,
        ),
        "源字幕",
      );
      assert.equal(
        artifactNote(
          { role: "subtitle", variant: "source_jsonl", targetLanguage: "en" },
          translate,
        ),
        "源字幕 JSONL",
      );
      assert.equal(
        artifactNote(
          { role: "subtitle", variant: "target_srt", targetLanguage: "en" },
          translate,
        ),
        "目标字幕 · 英语",
      );
    }
  });
}
