import assert from "node:assert/strict";
import test from "node:test";
import {
  beginCanvasNavigation,
  canvasCandidateAction,
  canvasLabel,
  canvasLinkAction,
  canvasLinkHintKey,
  canvasNodeState,
  liveFocusInstallAllowed,
  sameCanvasDocument,
} from "../../../apps/web/src/features/assistant/assistantCanvasLink.ts";
import type { ChatCanvasLinkCandidate } from "../../../apps/web/src/backend/chat.ts";
import type { ChatCanvasLink } from "../../../apps/web/src/backend/chat.ts";

const id = "11111111-1111-4111-8111-111111111111";
const other = "22222222-2222-4222-8222-222222222222";

function link(overrides: Partial<ChatCanvasLink>): ChatCanvasLink {
  return {
    target: "notes.md",
    turnId: null,
    status: "focused",
    nodeId: null,
    assetId: null,
    projectId: null,
    kind: null,
    action: null,
    candidates: null,
    ...overrides,
  };
}

test("a visible target navigates without asking for a reveal", () => {
  assert.deepEqual(canvasLinkAction(link({ status: "focused", nodeId: id })), {
    kind: "focus",
    nodeId: id,
  });
  assert.equal(canvasLinkHintKey(canvasLinkAction(link({ status: "focused", nodeId: id }))), null);
});

test("a hidden target asks for an explicit reveal instead of navigating", () => {
  const action = canvasLinkAction(link({ status: "hidden", nodeId: id, action: "reveal" }));
  assert.deepEqual(action, { kind: "reveal", nodeId: id });
  assert.equal(canvasLinkHintKey(action), "assistant.reply.canvasLink.hiddenHint");
});

test("an unplaced asset asks for an explicit materialize", () => {
  const action = canvasLinkAction(link({ status: "materialize", assetId: id, action: "materialize" }));
  assert.deepEqual(action, { kind: "materialize", assetId: id });
});

test("ambiguous links offer every candidate instead of a bare hint", () => {
  const candidates = [
    { nodeId: id, assetId: null, kind: "text", title: "Scene 1", hidden: false },
    { nodeId: other, assetId: null, kind: "text", title: "Scene 2", hidden: true },
  ];
  assert.deepEqual(canvasLinkAction(link({ status: "ambiguous", candidates })), {
    kind: "choose",
    candidates,
  });
});

test("live canvas state distinguishes visible, hidden, and missing targets", () => {
  const visible = [{ id }];
  const hidden = [{ id: other }];
  assert.equal(canvasNodeState(visible, hidden, id), "visible");
  assert.equal(canvasNodeState([], hidden, other), "hidden");
  assert.equal(canvasNodeState(visible, hidden, "missing"), "missing");
  assert.equal(canvasNodeState([], undefined, other), "missing");
});

test("choosing a hidden or removed candidate asks for the reveal or reports missing", () => {
  const hidden = { nodeId: id, assetId: null, kind: "text", title: "Scene", hidden: true };
  const visible = { nodeId: other, assetId: null, kind: "text", title: "Scene 2", hidden: false };
  assert.deepEqual(canvasCandidateAction(hidden, "hidden"), { kind: "reveal", nodeId: id });
  assert.deepEqual(canvasCandidateAction(hidden, undefined), { kind: "reveal", nodeId: id });
  assert.deepEqual(canvasCandidateAction(visible, "visible"), { kind: "focus" });
  assert.deepEqual(canvasCandidateAction(visible, "missing"), { kind: "missing" });
  assert.deepEqual(canvasCandidateAction({ nodeId: null, assetId: id, kind: null, title: null, hidden: null }, undefined), { kind: "materialize", assetId: id });
});

test("a link without a usable identity reports a translated notice", () => {
  const projectId = "33333333-3333-4333-8333-333333333333";
  assert.deepEqual(canvasLinkAction(link({ status: "cross-project", nodeId: id, projectId })), {
    kind: "open-project",
    projectId,
    nodeId: id,
  });
  assert.deepEqual(canvasLinkAction(link({ status: "cross-project", projectId })), {
    kind: "open-project",
    projectId,
  });
  assert.deepEqual(canvasLinkAction(link({ status: "focused", nodeId: null })), {
    kind: "notice",
    hintKey: "assistant.reply.canvasLink.missing",
  });
  assert.deepEqual(canvasLinkAction(link({ status: "ambiguous", candidates: [] })), {
    kind: "notice",
    hintKey: "assistant.reply.canvasLink.ambiguous",
  });
  for (const status of ["missing", "external"] as const) {
    assert.deepEqual(canvasLinkAction(link({ status })), {
      kind: "notice",
      hintKey: "assistant.reply.canvasLink.missing",
    });
  }
});

test("duplicate and hidden candidates stay distinguishable", () => {
  const candidates = [
    { nodeId: "a", kind: "text", title: "Same title" },
    { nodeId: "b", kind: "text", title: "Same title", hidden: true },
    { nodeId: "c", kind: "text", title: "Unique" },
  ] as ChatCanvasLinkCandidate[];
  assert.deepEqual(
    candidates.map((candidate, index) => canvasLabel(candidate, index, candidates, "hidden")),
    ["Same title · #1", "Same title · #2 · hidden", "Unique"],
  );
});

test("live focus installs only the unchanged pending document and snapshot", () => {
  const docId = "44444444-4444-4444-8444-444444444444";
  const pending = { id: docId };
  const edited = { id: docId };
  const snapshot = {};
  assert.equal(liveFocusInstallAllowed(docId, pending, pending, snapshot, snapshot), true);
  assert.equal(liveFocusInstallAllowed(docId, pending, edited, snapshot, snapshot), false);
  assert.equal(liveFocusInstallAllowed(docId, pending, pending, {}, snapshot), false);
  assert.equal(liveFocusInstallAllowed(docId, pending, { id: other }, snapshot, snapshot), false);
});

test("the live canvas document guard includes hidden nodes", () => {
  const base = {
    nodes: [{ id }],
    hiddenNodes: [{ id: other, data: { text: "old" } }],
    edges: [{ id: "edge" }],
  };
  assert.equal(sameCanvasDocument(base, { ...base, hiddenNodes: base.hiddenNodes }), true);
  assert.equal(
    sameCanvasDocument(base, {
      ...base,
      hiddenNodes: [{ id: other, data: { text: "edited" } }],
    }),
    false,
  );
  assert.equal(
    sameCanvasDocument(base, { ...base, hiddenNodes: [] }),
    false,
  );
  assert.equal(
    sameCanvasDocument(base, { ...base, nodes: [{ id: other }] }),
    false,
  );
});

test("one shared navigation sequence invalidates earlier reply clicks", () => {
  const sequence = { current: 0 };
  const earlier = beginCanvasNavigation(sequence);
  assert.equal(earlier(), true);
  const later = beginCanvasNavigation(sequence);
  assert.equal(earlier(), false);
  assert.equal(later(), true);
});
