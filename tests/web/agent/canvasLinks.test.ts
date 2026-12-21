import assert from "node:assert/strict";
import test from "node:test";
import { canvasTargets, parseCanvasLinks } from "../../../apps/web/src/features/assistant/canvasLinks.ts";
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
import type { ChatCanvasLinkCandidate, ChatCanvasLink } from "../../../apps/web/src/backend/chat.ts";
import { translate } from "../../../apps/web/src/i18n/messages.ts";
import { zhCN } from "../../../apps/web/src/i18n/messages/zh-CN/index.ts";
import { enUS } from "../../../apps/web/src/i18n/messages/en-US/index.ts";
import {
  prepareCanvasReferences,
  renderCanvasReferences,
} from "../../../apps/web/src/features/assistant/canvasReferences.ts";

// Canvas Links
{
  const project = "4e045cae-3ee6-46bf-bade-b9096c0b92e2";
  const scene = "de40961c-86d5-5e14-9764-65c88b620cd6";
  const shot = "e0d2a77d-f7ec-5444-b53a-8b6ae4b93d6b";
  const other = "d104429c-1668-43b6-ad9e-4636b4c52102";
  const marker = `[opendirector-canvas]: #${project}/${scene}/${shot}/${other}`;
  const reply = "已放入 3 场，共 60 秒。[参考](https://example.org)";

  test("Canvas Links — parseCanvasLinks", () => {
    // a final canvas definition preserves reply text and ordered placement IDs
    {
      assert.deepEqual(parseCanvasLinks(reply + "\n\n" + marker + "\n"), {
        text: reply, projectId: project, ids: [scene, shot, other],
      });
      assert.equal(parseCanvasLinks(reply), null);
      assert.equal(parseCanvasLinks(marker.replace(other, shot)), null);
      assert.equal(parseCanvasLinks(marker.replace(other, "not-an-id")), null);
      assert.equal(parseCanvasLinks(marker.replace(project, "https://example.org")), null);
      assert.equal(parseCanvasLinks(marker + "/" + Array.from({ length: 10 }, () => crypto.randomUUID()).join("/")), null);
    }
    // examples, quotations, and ordinary links are not navigation controls
    {
      for (const value of ["> " + marker, "    " + marker, "\x60\x60\x60md\n" + marker,
        marker + "\n\nmore", marker + ' "title"', "[web](https://example.org/#" + shot + ")"]) {
        assert.equal(parseCanvasLinks(value), null);
      }
    }
    // history uses current visible text and group IDs even when two titles match
    {
      const links = parseCanvasLinks(reply + "\n\n" + marker)!;
      const nodes = [
        { id: other, type: "text", data: { title: "037" } },
        { id: shot, type: "text", data: { title: "037" } },
        { id: scene, type: "group", data: { title: "第二场" } },
      ];
      assert.deepEqual(canvasTargets(links, project, nodes), [nodes[2], nodes[1], nodes[0]]);
      assert.deepEqual(canvasTargets(links, other, nodes), []);
      const renamed = { ...nodes[1], data: { title: "07 · 8 s" } };
      assert.deepEqual(canvasTargets(links, project, [renamed, { ...nodes[0], type: "video" }]),
        [undefined, renamed, undefined]);
    }
  });
}

// Canvas Link Click
{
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

  test("Canvas Link Click — a visible target navigates without asking for a reveal", () => {
    // a visible target navigates without asking for a reveal
    {
      assert.deepEqual(canvasLinkAction(link({ status: "focused", nodeId: id })), {
        kind: "focus",
        nodeId: id,
      });
      assert.equal(canvasLinkHintKey(canvasLinkAction(link({ status: "focused", nodeId: id }))), null);
    }
    // a hidden target asks for an explicit reveal instead of navigating
    {
      const action = canvasLinkAction(link({ status: "hidden", nodeId: id, action: "reveal" }));
      assert.deepEqual(action, { kind: "reveal", nodeId: id });
      assert.equal(canvasLinkHintKey(action), "assistant.reply.canvasLink.hiddenHint");
    }
    // an unplaced asset asks for an explicit materialize
    {
      const action = canvasLinkAction(link({ status: "materialize", assetId: id, action: "materialize" }));
      assert.deepEqual(action, { kind: "materialize", assetId: id });
    }
    // ambiguous links offer every candidate instead of a bare hint
    {
      const candidates = [
        { nodeId: id, assetId: null, kind: "text", title: "Scene 1", hidden: false },
        { nodeId: other, assetId: null, kind: "text", title: "Scene 2", hidden: true },
      ];
      assert.deepEqual(canvasLinkAction(link({ status: "ambiguous", candidates })), {
        kind: "choose",
        candidates,
      });
    }
    // live canvas state distinguishes visible, hidden, and missing targets
    {
      const visible = [{ id }];
      const hidden = [{ id: other }];
      assert.equal(canvasNodeState(visible, hidden, id), "visible");
      assert.equal(canvasNodeState([], hidden, other), "hidden");
      assert.equal(canvasNodeState(visible, hidden, "missing"), "missing");
      assert.equal(canvasNodeState([], undefined, other), "missing");
    }
  });

  test("Canvas Link Click — choosing a hidden or removed candidate asks for the reveal or reports missing", () => {
    // choosing a hidden or removed candidate asks for the reveal or reports missing
    {
      const hidden = { nodeId: id, assetId: null, kind: "text", title: "Scene", hidden: true };
      const visible = { nodeId: other, assetId: null, kind: "text", title: "Scene 2", hidden: false };
      assert.deepEqual(canvasCandidateAction(hidden, "hidden"), { kind: "reveal", nodeId: id });
      assert.deepEqual(canvasCandidateAction(hidden, undefined), { kind: "reveal", nodeId: id });
      assert.deepEqual(canvasCandidateAction(visible, "visible"), { kind: "focus" });
      assert.deepEqual(canvasCandidateAction(visible, "missing"), { kind: "missing" });
      assert.deepEqual(canvasCandidateAction({ nodeId: null, assetId: id, kind: null, title: null, hidden: null }, undefined), { kind: "materialize", assetId: id });
    }
    // a link without a usable identity reports a translated notice
    {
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
    }
    // duplicate and hidden candidates stay distinguishable
    {
      const candidates = [
        { nodeId: "a", kind: "text", title: "Same title" },
        { nodeId: "b", kind: "text", title: "Same title", hidden: true },
        { nodeId: "c", kind: "text", title: "Unique" },
      ] as ChatCanvasLinkCandidate[];
      assert.deepEqual(
        candidates.map((candidate, index) => canvasLabel(candidate, index, candidates, "hidden")),
        ["Same title · #1", "Same title · #2 · hidden", "Unique"],
      );
    }
    // live focus installs only the unchanged pending document and snapshot
    {
      const docId = "44444444-4444-4444-8444-444444444444";
      const pending = { id: docId };
      const edited = { id: docId };
      const snapshot = {};
      assert.equal(liveFocusInstallAllowed(docId, pending, pending, snapshot, snapshot), true);
      assert.equal(liveFocusInstallAllowed(docId, pending, edited, snapshot, snapshot), false);
      assert.equal(liveFocusInstallAllowed(docId, pending, pending, {}, snapshot), false);
      assert.equal(liveFocusInstallAllowed(docId, pending, { id: other }, snapshot, snapshot), false);
    }
    // the live canvas document guard includes hidden nodes
    {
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
    }
  });

  test("one shared navigation sequence invalidates earlier reply clicks", () => {
    const sequence = { current: 0 };
    const earlier = beginCanvasNavigation(sequence);
    assert.equal(earlier(), true);
    const later = beginCanvasNavigation(sequence);
    assert.equal(earlier(), false);
    assert.equal(later(), true);
  });
}

// Canvas Link Messages
{
  const keys = [
    "assistant.reply.canvasLink.materialize",
    "assistant.reply.canvasLink.ambiguous",
    "assistant.reply.canvasLink.missing",
    "assistant.reply.canvasLink.unavailable",
    "assistant.reply.canvasLink.crossProject",
    "assistant.reply.canvasLink.hiddenHint",
    "assistant.reply.canvasLink.reveal",
    "assistant.reply.canvasLink.showOnCanvas",
    "assistant.reply.canvasLink.actions",
    "assistant.reply.canvasLink.openProject",
    "assistant.reply.canvasLink.hiddenCandidate",
  ] as const;

  test("Canvas Link Messages — canvas link messages exist in both catalogs", () => {
    // canvas link messages exist in both catalogs
    {
      for (const key of keys) {
        assert.ok(key in zhCN, `missing zh-CN key ${key}`);
        assert.ok(key in enUS, `missing en-US key ${key}`);
      }
    }
    // canvas link messages resolve in both locales without leaking the other language
    {
      for (const key of keys) {
        const zh = translate("zh-CN", key);
        const en = translate("en-US", key);
        assert.ok(zh.length > 0 && en.length > 0);
        assert.match(zh, /[㐀-鿿]/, `${key} should be Chinese`);
        assert.doesNotMatch(en, /[㐀-鿿]/, `${key} must not contain Chinese`);
        assert.notEqual(zh, en);
      }
    }
    // canvas link outcome copy states the condition without promising an action
    {
      assert.equal(translate("en-US", "assistant.reply.canvasLink.materialize"),
        "This item is not on the canvas yet.");
      assert.equal(translate("zh-CN", "assistant.reply.canvasLink.materialize"),
        "该对象尚未放置在画布中。");
      assert.doesNotMatch(translate("en-US", "assistant.reply.canvasLink.ambiguous"), /choose/i);
      assert.doesNotMatch(translate("zh-CN", "assistant.reply.canvasLink.ambiguous"), /请选择/);
    }
  });
}

// Canvas Link References
{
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

  test("Canvas Link References — anchorTree / anchor", () => {
    // a persisted markdown reference becomes a clickable canvas-reference
    {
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
    }
    // a reference target that is not persisted stays an ordinary anchor
    {
      const links = new Map<string, ChatCanvasLink>();
      const targets = Array.from(links.keys());
      const href = `canvas:${nodeId}`;
      const tree = anchorTree(href);

      chain(tree, targets);

      const untouched = anchor(tree);
      assert.equal(untouched.tagName, "a");
      assert.equal(untouched.properties.href, href);
      assert.equal(links.get(String(untouched.properties.href)), undefined);
    }
    // streamed project references stay plain until resolution
    {
      for (const [href, label] of [
        ["notes.md", "notes.md"],
        [`canvas:${nodeId}`, "Finished note"],
        [`#canvas:${nodeId}`, "Anchored note"],
      ]) {
        const tree = anchorTree(href, label);
        prepareCanvasReferences({ targets: [], neutral: true })(tree as never);
        assert.deepEqual((tree.children[0] as HastElement).children, [{ type: "text", value: label }]);
      }
      const external = anchorTree("https://example.test/x", "site");
      prepareCanvasReferences({ targets: [], neutral: true })(external as never);
      assert.equal(anchor(external).tagName, "a");
      assert.equal(anchor(external).properties.href, "https://example.test/x");
    }
    // a materialize reference renders but reports a declarative hint
    {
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
    }
  });
}
