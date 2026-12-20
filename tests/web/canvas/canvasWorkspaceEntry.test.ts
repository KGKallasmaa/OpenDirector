import assert from "node:assert/strict";
import test from "node:test";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import {
  beginTransaction,
  commitTransaction,
  executeCommand,
  undo,
} from "../../../apps/web/src/features/canvas/history.ts";
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { generationEditIdentity } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import {
  generationPrepareBlock,
  importedNodeIds,
  uploadPickerPlan,
  uploadTargetUnchanged,
} from "../../../apps/web/src/features/canvas/workspace/entryPoints.ts";
import { createWorkspaceState, workspaceReducer } from "../../../apps/web/src/features/canvas/workspace/state.ts";
import {
  readWorkspaceMode,
  saveWorkspaceMode,
  WORKSPACE_MODE_KEY,
} from "../../../apps/web/src/features/canvas/workspaceMode.ts";
import type { ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";
import type { WorkspaceProject } from "../../../apps/web/src/backend/workspace.ts";
import { deleteOpenProject } from "../../../apps/web/src/features/canvas/projectManagement.ts";

// Canvas Workspace Entry
setActiveLocale("zh-CN");

test("Canvas Workspace Entry — image defaults from save receipts preserve upload and edit identity", () => {
  // image defaults from save receipts preserve upload and edit identity
  {
    for (const locale of ["zh-CN", "en-US"] as const) {
      setActiveLocale(locale);
      const draft = createNode("image", undefined, {
        settings: { ...generationDefaults("image"), modelConfigId: "image-model" },
      });
      const saved = { ...draft, data: { ...draft.data,
        settings: { ...draft.data.settings!, imageQuality: "auto" as const, faceEmphasis: false } } };
      assert.equal(uploadTargetUnchanged(saved, draft), true, locale);
      assert.equal(uploadTargetUnchanged(draft, saved), true, locale);
      assert.equal(generationEditIdentity(saved, []), generationEditIdentity(draft, []), locale);
      const emphasized = { ...saved, data: { ...saved.data,
        settings: { ...saved.data.settings, faceEmphasis: true } } };
      assert.equal(uploadTargetUnchanged(emphasized, draft), false, locale);
      assert.notEqual(generationEditIdentity(emphasized, []), generationEditIdentity(draft, []), locale);
      for (const imageQuality of ["low", "medium", "high"] as const) {
        const edited = { ...saved, data: { ...saved.data,
          settings: { ...saved.data.settings, imageQuality } } };
        assert.equal(uploadTargetUnchanged(edited, draft), false, imageQuality);
        assert.notEqual(generationEditIdentity(edited, []), generationEditIdentity(draft, []));
      }
    }
    setActiveLocale("zh-CN");
  }
  // upload guards accept saved defaults but reject edits to content and settings
  {
    const draft = createNode("image", undefined, {
      settings: { ...generationDefaults("image"), model: "Configured image model", modelConfigId: "image-model", resolution: "auto", voiceName: undefined },
    });
    const saved = {
      ...draft,
      data: { ...draft.data, promptContent: [], promptMentions: [], settings: {
        mode: "image" as const, model: "本地交互演示", modelConfigId: "image-model",
        aspectRatio: "1:1", durationSeconds: 5, resolution: "auto", prompt: "", count: 1, imagePreset: "none" as const,
      } },
    };
    assert.equal(uploadTargetUnchanged(saved, draft), true);
    assert.equal(generationEditIdentity(saved, []), generationEditIdentity(draft, []));
    for (const patch of [
      { title: "Renamed" }, { src: "blob:other" }, { prompt: "Changed prompt" },
      { settings: { ...saved.data.settings, modelConfigId: "other-model" } },
      { settings: { ...saved.data.settings, resolution: "2K" } },
      { settings: { ...saved.data.settings, aspectRatio: "16:9" } },
    ]) {
      const edited = { ...saved, data: { ...saved.data, ...patch } };
      assert.equal(uploadTargetUnchanged(edited, draft), false, JSON.stringify(patch));
    }
    for (const patch of [
      { modelConfigId: "other-model" }, { resolution: "2K" }, { aspectRatio: "16:9" },
    ]) assert.notEqual(generationEditIdentity({ ...saved, data: { ...saved.data,
      settings: { ...saved.data.settings, ...patch } } }, []), generationEditIdentity(draft, []));
  }
  // video references ignore irrelevant slot initialization but retain explicit frame choices
  {
    const draft = createNode("video", undefined, { settings: generationDefaults("video") });
    const saved = { ...draft, data: { ...draft.data,
      settings: { ...draft.data.settings!, frameSlotsInitialized: true } } };
    assert.equal(uploadTargetUnchanged(saved, draft), true);
    assert.equal(generationEditIdentity(saved, []), generationEditIdentity(draft, []));
    const changed = { ...saved, data: { ...saved.data,
      settings: { ...saved.data.settings, firstFrameNodeId: "source" } } };
    assert.equal(uploadTargetUnchanged(changed, draft), false);
    const firstLast = { ...draft, data: { ...draft.data,
      settings: { ...draft.data.settings!, videoMode: "first-last" as const } } };
    assert.equal(uploadTargetUnchanged({ ...firstLast, data: { ...firstLast.data,
      settings: { ...firstLast.data.settings, frameSlotsInitialized: true } } }, firstLast), false);
  }
  // upload picker blocks locked, generation output, and running nodes
  {
    assert.deepEqual(
      uploadPickerPlan({
        hasTarget: true,
        locked: true,
        generating: true,
        nodeType: "image",
        hasSrc: true,
        mediaRole: "generation",
      }),
      { blocked: "locked" },
    );
    assert.deepEqual(
      uploadPickerPlan({
        hasTarget: true,
        locked: false,
        generating: false,
        nodeType: "image",
        hasSrc: true,
        mediaRole: "generation",
      }),
      { blocked: "generation-output" },
    );
    assert.deepEqual(
      uploadPickerPlan({
        hasTarget: true,
        locked: false,
        generating: false,
        nodeType: "text",
        hasSrc: true,
        mediaRole: "generation",
      }).blocked,
      null,
    );
    assert.deepEqual(
      uploadPickerPlan({
        hasTarget: true,
        locked: false,
        generating: true,
        nodeType: "video",
      }),
      { blocked: "generating" },
    );
  }
});

test("Canvas Workspace Entry — upload picker accept follows node kind and subject slot", () => {
  // upload picker accept follows node kind and subject slot
  {
    assert.deepEqual(
      uploadPickerPlan({ hasTarget: false, locked: false, generating: false }),
      { blocked: null, multiple: true, accept: "" },
    );
    const image = uploadPickerPlan({
      hasTarget: true,
      locked: false,
      generating: false,
      nodeType: "image",
    });
    assert.deepEqual(image, { blocked: null, multiple: false, accept: "image/*,.heic,.heif" });
    assert.equal(
      uploadPickerPlan({
        hasTarget: true,
        locked: false,
        generating: false,
        nodeType: "text",
      }).blocked,
      null,
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "text",
        }) as { accept: string }
      ).accept,
      ".txt,.md,.markdown,.srt",
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "video",
        }) as { accept: string }
      ).accept,
      "video/*,.mkv",
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "file",
        }) as { accept: string }
      ).accept,
      "",
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "subject",
          subjectSlot: "voice",
        }) as { accept: string }
      ).accept,
      "audio/*",
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "subject",
          subjectSlot: "auxiliary",
        }) as { accept: string }
      ).accept,
      "image/*,.heic,.heif",
    );
    assert.equal(
      (
        uploadPickerPlan({
          hasTarget: true,
          locked: false,
          generating: false,
          nodeType: "subject",
          subjectSlot: "main",
        }) as { accept: string }
      ).accept,
      "image/*,.heic,.heif,video/*,.mkv",
    );
  }
  // import selection prefers the replace target, then the reference target, then created nodes
  {
    assert.deepEqual(
      importedNodeIds({
        targetId: "replaced",
        referenceTargetId: "ref",
        createdIds: ["a", "b"],
      }),
      ["replaced"],
    );
    assert.deepEqual(
      importedNodeIds({
        targetId: null,
        referenceTargetId: "ref",
        createdIds: ["a"],
      }),
      ["ref"],
    );
    assert.deepEqual(
      importedNodeIds({
        targetId: null,
        referenceTargetId: null,
        createdIds: ["a", "b"],
      }),
      ["a", "b"],
    );
  }
  // generation prepare stops on a missing, locked, or already running node
  {
    assert.equal(
      generationPrepareBlock({
        nodeFound: false,
        locked: false,
        alreadyRunning: false,
      }),
      "missing",
    );
    assert.equal(
      generationPrepareBlock({
        nodeFound: true,
        locked: true,
        alreadyRunning: true,
      }),
      "locked",
    );
    assert.equal(
      generationPrepareBlock({
        nodeFound: true,
        locked: false,
        alreadyRunning: true,
      }),
      "running",
    );
    assert.equal(
      generationPrepareBlock({
        nodeFound: true,
        locked: false,
        alreadyRunning: false,
      }),
      null,
    );
  }
  // workspace reducer keeps selection independent of history undo
  {
    const initial = createWorkspaceState();
    const node = createNode("image", { x: 3, y: 4 });
    let state = workspaceReducer(initial, {
      type: "set",
      key: "history",
      value: (history) =>
        executeCommand(history, { type: "add-nodes", nodes: [node] }),
    });
    state = workspaceReducer(state, {
      type: "set",
      key: "selected",
      value: [node.id],
    });
    state = workspaceReducer(state, {
      type: "set",
      key: "menu",
      value: null,
    });
    assert.equal(state.history.present.nodes.length, 1);
    assert.equal(state.history.present.nodes[0]!.position.x, 3);
    assert.deepEqual(state.selected, [node.id]);
    const same = workspaceReducer(state, {
      type: "set",
      key: "selected",
      value: state.selected,
    });
    assert.equal(same, state);

    state = workspaceReducer(state, {
      type: "set",
      key: "history",
      value: beginTransaction,
    });
    assert.equal(state.history.transaction, state.history.present);
    state = workspaceReducer(state, {
      type: "set",
      key: "history",
      value: commitTransaction,
    });
    assert.equal(state.history.transaction, null);
    assert.deepEqual(state.selected, [node.id]);

    state = workspaceReducer(state, {
      type: "set",
      key: "selected",
      value: (ids) => ids.filter((id) => id !== "gone"),
    });
    assert.deepEqual(state.selected, [node.id]);
    const undone = workspaceReducer(state, {
      type: "set",
      key: "history",
      value: (history) => undo(history),
    });
    assert.equal(undone.history.present.nodes.length, 0);
    assert.deepEqual(undone.selected, [node.id]);
    assert.equal(undone.ready, false);
  }
  // a collapsed assistant stays collapsed when the workspace is recreated
  {
    const values = new Map([
      ["opendirector.assistant-layout.v1", JSON.stringify({ open: false })],
    ]);
    const previous = globalThis.window;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: {
        localStorage: {
          getItem: (key: string) => values.get(key) ?? null,
          setItem: (key: string, value: string) => values.set(key, value),
        },
      },
    });
    try {
      assert.equal(createWorkspaceState().assistantOpen, false);
    } finally {
      if (previous === undefined) Reflect.deleteProperty(globalThis, "window");
      else
        Object.defineProperty(globalThis, "window", {
          configurable: true,
          value: previous,
        });
    }
  }
});

// Workspace Mode
test("Workspace Mode — readWorkspaceMode", () => {
  // an unset or unsupported preference keeps the canvas entry point
  {
    for (const value of [null, "", "simple", "professional", '"agent"']) {
      assert.equal(readWorkspaceMode({ getItem: () => value }), "canvas");
    }
  }
  // each saved mode is restored without writing project or other preferences
  {
    const values = new Map([["opendirector.locale.v1", "zh-CN"]]);
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => { values.set(key, value); },
    };
    for (const mode of ["agent", "canvas"] as const) {
      assert.equal(saveWorkspaceMode(mode, storage), true);
      assert.equal(readWorkspaceMode(storage), mode);
      assert.deepEqual([...values], [
        ["opendirector.locale.v1", "zh-CN"],
        [WORKSPACE_MODE_KEY, mode],
      ]);
    }
  }
  // a denied storage read still opens the canvas
  {
    assert.equal(readWorkspaceMode({ getItem: () => { throw new Error("denied"); } }), "canvas");
  }
  // a failed write is reported without replacing the previous preference
  {
    const storage = {
      getItem: () => "canvas",
      setItem: () => { throw new Error("quota exceeded"); },
    };
    assert.equal(saveWorkspaceMode("agent", storage), false);
    assert.equal(readWorkspaceMode(storage), "canvas");
  }
});

// Project Management
const project = (name: string): WorkspaceProject => ({
  id: crypto.randomUUID(),
  name,
  path: `/projects/${name}`,
});
const snapshot = (id: string): ProjectSnapshot =>
  ({ project: { id, name: "Open", revision: 3 } }) as ProjectSnapshot;

test("Project Management — project / snapshot", async () => {
  // deleting the open project resolves once trash is accepted, not after the next canvas
  {
    const open = project("Open"),
      next = project("Next");
    const known = snapshot(open.id);
    const order: string[] = [];
    let finishOpening!: () => void;
    const opening = new Promise<void>((resolve) => {
      finishOpening = resolve;
    });
    let settled = false;
    await deleteOpenProject(open, {
      snapshot: known,
      flush: async () => {
        order.push("flush");
      },
      list: async () => ({ projects: [open, next] }),
      trash: async (item, value) => {
        order.push("trash");
        assert.equal(item, open);
        // The open project's in-memory snapshot is the delete basis: no reread.
        assert.equal(value, known);
      },
      openNext: async (item, taken) => {
        order.push("open");
        assert.equal(item, next);
        assert.ok(taken.has("next"));
        await opening;
      },
      fail: () => order.push("fail"),
      settle: () => {
        settled = true;
      },
    });
    assert.deepEqual(order, ["flush", "trash", "open"]);
    // The confirmation dialog may close while the replacement canvas loads.
    assert.equal(settled, false);
    finishOpening();
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, true);
  }
  // a failed flush never deletes the project or starts another canvas
  {
    const open = project("Open");
    const order: string[] = [];
    await assert.rejects(
      deleteOpenProject(open, {
        snapshot: snapshot(open.id),
        flush: async () => {
          throw new Error("flush failed");
        },
        list: async () => {
          order.push("list");
          return { projects: [] };
        },
        trash: async () => {
          order.push("trash");
        },
        openNext: async () => {
          order.push("open");
        },
        fail: () => order.push("fail"),
        settle: () => order.push("settle"),
      }),
      /flush failed/,
    );
    assert.deepEqual(order, []);
  }
  // a failed replacement open surfaces and still settles the switching state
  {
    const open = project("Open");
    const failures: unknown[] = [];
    let settled = false;
    await deleteOpenProject(open, {
      snapshot: snapshot(open.id),
      flush: async () => {},
      list: async () => ({ projects: [open] }),
      trash: async () => {},
      openNext: async () => {
        throw new Error("next canvas unavailable");
      },
      fail: (error) => failures.push(error),
      settle: () => {
        settled = true;
      },
    });
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.equal(settled, true);
    assert.equal(failures.length, 1);
    assert.match(String(failures[0]), /next canvas unavailable/);
  }
});
