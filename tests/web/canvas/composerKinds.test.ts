import assert from "node:assert/strict";
import test from "node:test";

import {
  COMPOSER_NODE_KINDS,
  supportsGenerationComposer,
} from "../../../apps/web/src/features/canvas/workspace/composerKinds.ts";

test("COMPOSER_NODE_KINDS enables text, image, video, audio and excludes timeline/motion by default", () => {
  for (const kind of ["text", "image", "video", "audio"] as const) {
    assert.equal(COMPOSER_NODE_KINDS.has(kind), true, kind);
    assert.equal(supportsGenerationComposer(kind), true, kind);
  }
  for (const kind of ["timeline", "motion", "group", "subject", "stack", "tool", "external"] as const) {
    assert.equal(supportsGenerationComposer(kind), false, kind);
  }
});

test("supportsGenerationComposer allows registering extension kinds such as motion", () => {
  const extra = new Set(["motion"] as const);
  assert.equal(supportsGenerationComposer("motion", extra), true);
  assert.equal(supportsGenerationComposer("timeline", extra), false);
});
