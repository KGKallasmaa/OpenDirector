import assert from "node:assert/strict";
import test from "node:test";
import {
  rebaseCanvasDocument,
  resolveNodeConflicts,
} from "../../../apps/web/src/backend/canvasRebase.ts";
import { SaveQueue } from "../../../apps/web/src/features/canvas/saveQueue.ts";
import type { CanvasDocument, CanvasNode } from "../../../apps/web/src/features/providers/model.ts";

function makeNode(id: string, extra: Record<string, unknown> = {}, data: Record<string, unknown> = {}): CanvasNode {
  return {
    id,
    type: "image",
    position: { x: 0, y: 0 },
    data: { title: id, prompt: "base", ...data },
    ...extra,
  } as unknown as CanvasNode;
}

function makeDoc(nodes: CanvasNode[], edges: CanvasDocument["edges"] = []): CanvasDocument {
  return {
    id: "proj-1",
    title: "Test",
    nodes,
    edges,
    viewport: { x: 0, y: 0, zoom: 1 },
    settings: {},
  } as unknown as CanvasDocument;
}

test("rebaseCanvasDocument auto-merges disjoint node edits and deletes removed coupling keys on ungroup", () => {
  const base = makeDoc([
    makeNode("n1", { parentId: "g1", extent: "parent", position: { x: 10, y: 20 } }, { prompt: "v0" }),
    makeNode("n2", { position: { x: 100, y: 0 } }, { prompt: "v0" }),
  ]);
  // Local ungroups n1 (deletes parentId & extent, updates position); remote edits n2 prompt.
  const local = makeDoc([
    makeNode("n1", { position: { x: 200, y: 300 } }, { prompt: "v0" }),
    makeNode("n2", { position: { x: 100, y: 0 } }, { prompt: "v0" }),
  ]);
  const remote = makeDoc([
    makeNode("n1", { parentId: "g1", extent: "parent", position: { x: 10, y: 20 } }, { prompt: "v0" }),
    makeNode("n2", { position: { x: 100, y: 0 } }, { prompt: "remote-v1" }),
  ]);

  const result = rebaseCanvasDocument(base, local, remote);
  assert.equal(result.conflicts.length, 0);
  const n1 = result.merged.nodes.find((n) => n.id === "n1") as unknown as Record<string, unknown>;
  const n2 = result.merged.nodes.find((n) => n.id === "n2") as unknown as Record<string, unknown>;
  assert.equal("parentId" in n1, false);
  assert.equal("extent" in n1, false);
  assert.deepEqual(n1.position, { x: 200, y: 300 });
  assert.equal((n2.data as Record<string, unknown>).prompt, "remote-v1");
});

test("rebaseCanvasDocument performs 3-way edge merge without dropping remote edges", () => {
  const e0 = { id: "e0", source: "n1", target: "n2" };
  const eLocal = { id: "eLocal", source: "n1", target: "n3" };
  const eRemote = { id: "eRemote", source: "n2", target: "n3" };
  const nodes = [makeNode("n1"), makeNode("n2"), makeNode("n3")];
  const base = makeDoc(nodes, [e0] as CanvasDocument["edges"]);
  const local = makeDoc(nodes, [e0, eLocal] as CanvasDocument["edges"]);
  const remote = makeDoc(nodes, [e0, eRemote] as CanvasDocument["edges"]);

  const result = rebaseCanvasDocument(base, local, remote);
  assert.equal(result.conflicts.length, 0);
  const edgeIds = result.merged.edges.map((e) => e.id).sort();
  assert.deepEqual(edgeIds, ["e0", "eLocal", "eRemote"]);
});

test("rebaseCanvasDocument flags same-group conflicts and resolveNodeConflicts applies per-node choices", () => {
  const base = makeDoc([makeNode("n1", {}, { model: "m0", parameters: { steps: 20 } })]);
  const local = makeDoc([makeNode("n1", {}, { model: "m-local", parameters: { steps: 30 } })]);
  const remote = makeDoc([makeNode("n1", {}, { model: "m-remote", parameters: { steps: 40 } })]);

  const rebased = rebaseCanvasDocument(base, local, remote);
  assert.equal(rebased.conflicts.length, 1);
  assert.deepEqual(rebased.conflicts[0]!.groups, ["model_parameters"]);

  const keepMine = resolveNodeConflicts(rebased, { n1: "keepMine" });
  assert.equal((keepMine.nodes[0]!.data as Record<string, unknown>).model, "m-local");

  const takeTheirs = resolveNodeConflicts(rebased, { n1: "takeTheirs" });
  assert.equal((takeTheirs.nodes[0]!.data as Record<string, unknown>).model, "m-remote");
});

test("SaveQueue.runWhenIdle serializes async rebase ahead of subsequent saves", async () => {
  const events: string[] = [];
  const queue = new SaveQueue<string>(async (value) => {
    events.push(`save:${value}`);
    return true;
  });

  let releaseRebase!: () => void;
  const gate = new Promise<void>((resolve) => (releaseRebase = resolve));

  const accepted = queue.runWhenIdle(async () => {
    events.push("rebase:start");
    await gate;
    events.push("rebase:end");
  });
  assert.equal(accepted, true);
  assert.equal(queue.inFlight, true);
  // A second concurrent runWhenIdle is deferred while the first is in flight.
  assert.equal(queue.runWhenIdle(() => { events.push("rebase:second"); }), false);

  const savePromise = queue.enqueue("doc-1");
  await new Promise((r) => setTimeout(r, 10));
  assert.deepEqual(events, ["rebase:start"]);

  releaseRebase();
  await savePromise;
  assert.deepEqual(events, ["rebase:start", "rebase:end", "save:doc-1"]);
});
