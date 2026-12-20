import assert from "node:assert/strict";
import test from "node:test";
import { prepareCanvasReferences, renderCanvasReferences } from "../../../apps/web/src/features/assistant/canvasReferences.ts";
import { canvasLinkAction } from "../../../apps/web/src/features/assistant/assistantCanvasLink.ts";
import type { ChatCanvasLink } from "../../../apps/web/src/backend/chat.ts";

type HastText = { type: "text"; value: string };
type HastElement = {
  type: "element";
  tagName: string;
  properties: Record<string, unknown>;
  children: HastNode[];
};
type HastNode = HastText | HastElement | { type: string };
type HastRoot = { type: "root"; children: HastNode[] };

const nodeId = "11111111-1111-4111-8111-111111111111";

function link(overrides: Partial<ChatCanvasLink>): ChatCanvasLink {
  return {
    target: `canvas:${nodeId}`,
    turnId: null,
    status: "focused",
    nodeId,
    assetId: null,
    projectId: null,
    kind: "text",
    action: null,
    candidates: null,
    ...overrides,
  };
}

function anchorTree(href: string, label = "Finished note"): HastRoot {
  return {
    type: "root",
    children: [{
      type: "element",
      tagName: "p",
      properties: {},
      children: [{
        type: "element",
        tagName: "a",
        properties: { href },
        children: [{ type: "text", value: label }],
      }],
    }],
  };
}

function anchor(tree: HastRoot): HastElement {
  return (tree.children[0] as HastElement).children[0] as HastElement;
}

function chain(tree: HastRoot, targets: string[]): void {
  prepareCanvasReferences({ targets })(tree as never);
  renderCanvasReferences({ targets })(tree as never);
}

test("a persisted markdown reference becomes a clickable canvas-reference", () => {
  const persisted = link({});
  const links = new Map([[persisted.target, persisted]]);
  const targets = Array.from(links.keys());
  const tree = anchorTree(persisted.target);

  prepareCanvasReferences({ targets })(tree as never);
  assert.equal(anchor(tree).tagName, "a");
  assert.match(String(anchor(tree).properties.href),
    /^https:\/\/opendirector\.invalid\/canvas-reference\/0$/);

  renderCanvasReferences({ targets })(tree as never);
  const reference = anchor(tree);
  assert.equal(reference.tagName, "canvas-reference");
  assert.equal(reference.properties.href, persisted.target);
  assert.deepEqual(reference.children, [{ type: "text", value: "Finished note" }]);

  assert.deepEqual(canvasLinkAction(links.get(String(reference.properties.href))!), {
    kind: "focus",
    nodeId,
  });
});

test("a reference target that is not persisted stays an ordinary anchor", () => {
  const links = new Map<string, ChatCanvasLink>();
  const targets = Array.from(links.keys());
  const href = `canvas:${nodeId}`;
  const tree = anchorTree(href);

  chain(tree, targets);

  const untouched = anchor(tree);
  assert.equal(untouched.tagName, "a");
  assert.equal(untouched.properties.href, href);
  assert.equal(links.get(String(untouched.properties.href)), undefined);
});

test("streamed project references stay plain until resolution", () => {
  for (const [href, label] of [
    ["notes.md", "notes.md"],
    [`canvas:${nodeId}`, "Finished note"],
  ]) {
    const tree = anchorTree(href, label);
    prepareCanvasReferences({ targets: [], neutral: true })(tree as never);
    assert.deepEqual((tree.children[0] as HastElement).children, [{ type: "text", value: label }]);
  }
  const external = anchorTree("https://example.test/x", "site");
  prepareCanvasReferences({ targets: [], neutral: true })(external as never);
  assert.equal(anchor(external).tagName, "a");
  assert.equal(anchor(external).properties.href, "https://example.test/x");
});

test("a materialize reference renders but reports a declarative hint", () => {
  const persisted = link({ target: "notes.md", status: "materialize", nodeId: null,
    assetId: "22222222-2222-4222-8222-222222222222", action: "materialize" });
  const links = new Map([[persisted.target, persisted]]);
  const targets = Array.from(links.keys());
  const tree = anchorTree(persisted.target, "notes.md");

  chain(tree, targets);
  const reference = anchor(tree);
  assert.equal(reference.tagName, "canvas-reference");

  assert.deepEqual(canvasLinkAction(links.get(String(reference.properties.href))!), {
    kind: "materialize",
    assetId: "22222222-2222-4222-8222-222222222222",
  });
});
