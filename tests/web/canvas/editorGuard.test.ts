import assert from "node:assert/strict";
import test from "node:test";

import { createEditorGuardController } from "../../../apps/web/src/features/canvas/workspace/editorGuard.ts";

test("EditorGuardController closes synchronously when no prepareClose guard is registered", () => {
  let closed = 0;
  const controller = createEditorGuardController(() => {
    closed += 1;
  });

  const result = controller.requestClose();
  assert.equal(result, true);
  assert.equal(closed, 1);
});

test("EditorGuardController blocks close when prepareClose resolves false and closes when true", async () => {
  let closed = 0;
  let allow = false;
  const controller = createEditorGuardController(() => {
    closed += 1;
    controller.clear();
  });

  controller.register({
    prepareClose: async () => allow,
  });

  assert.equal(await controller.requestClose(), false);
  assert.equal(closed, 0);

  allow = true;
  assert.equal(await controller.requestClose(), true);
  assert.equal(closed, 1);

  assert.equal(controller.requestClose(), true);
  assert.equal(closed, 2);
});

test("EditorGuardController preserves a child guard across parent mount and clears on cleanup", async () => {
  let closed = 0;
  const controller = createEditorGuardController(() => {
    closed += 1;
  });

  controller.register({
    prepareClose: async () => false,
  });

  const parentCleanup = () => controller.register(null);
  assert.equal(await controller.requestClose(), false);
  assert.equal(closed, 0);

  parentCleanup();
  assert.equal(controller.requestClose(), true);
  assert.equal(closed, 1);
});

test("EditorGuardController ignores stale async close when guard changes mid-flight", async () => {
  let closed = 0;
  let resolveFirst!: (allowed: boolean) => void;
  const controller = createEditorGuardController(() => {
    closed += 1;
    return true;
  });

  controller.register({
    prepareClose: () =>
      new Promise<boolean>((resolve) => {
        resolveFirst = resolve;
      }),
  });

  const pending = controller.requestClose();
  controller.register({
    prepareClose: async () => false,
  });

  resolveFirst(true);
  assert.equal(await pending, false);
  assert.equal(closed, 0);
});

test("EditorGuardController propagates close refusal when closeEditor returns false", async () => {
  let allowClose = false;
  const controller = createEditorGuardController(() => allowClose);

  assert.equal(controller.requestClose(), false);

  controller.register({
    prepareClose: async () => true,
  });
  assert.equal(await controller.requestClose(), false);

  allowClose = true;
  assert.equal(await controller.requestClose(), true);
});

test("EditorGuardController coordinates prepareForAssistant flush checks", async () => {
  const controller = createEditorGuardController(() => {});
  assert.equal(await controller.prepareForAssistant(), true);

  let flushed = 0;
  controller.register({
    prepareAssistant: async () => {
      flushed += 1;
      return false;
    },
  });
  assert.equal(await controller.prepareForAssistant(), false);
  assert.equal(flushed, 1);

  controller.register({
    prepareAssistant: async () => {
      flushed += 1;
      return true;
    },
  });
  assert.equal(await controller.prepareForAssistant(), true);
  assert.equal(flushed, 2);
});
