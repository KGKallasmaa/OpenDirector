import assert from "node:assert/strict";
import test from "node:test";
import { workspaceFolderControls, type FolderLocations } from "../../../apps/web/src/backend/folders.ts";

const base = {
  source: "user" as const,
  nextSource: "user" as const,
  current: "/shared",
  next: "/shared",
  custom: true,
  restartRequired: false,
  change: null,
};

test("desktop project override disables shared project folder controls and exposes storage locations", () => {
  const location = { ...base, projectsRoot: "/custom/projects", stateRoot: "/original/data" };
  const controls = workspaceFolderControls({ key: "OPENDIRECTOR_ROOT", location });
  assert.equal(controls.overridden, true);
  assert.equal(controls.canChoose, false);
  assert.equal(controls.canReset, false);
  assert.deepEqual(controls.overrideNote, { path: "/custom/projects", state: "/original/data" });
  const other = workspaceFolderControls({ key: "HF_HOME", location: base });
  assert.equal(other.overridden, false);
  assert.equal(other.canChoose, true);
  assert.equal(other.canReset, true);
  assert.equal(other.overrideNote, null);
});

test("shared project folder remains editable without a desktop override and follows deployment visibility", () => {
  const locations: FolderLocations = {
    OPENDIRECTOR_ROOT: base,
    HF_HOME: { ...base, custom: false },
  };
  const root = workspaceFolderControls({ key: "OPENDIRECTOR_ROOT", location: locations.OPENDIRECTOR_ROOT! });
  assert.equal(root.canChoose, true);
  assert.equal(root.canReset, true);
  assert.equal(root.overrideNote, null);
  const deployment = workspaceFolderControls({
    key: "OPENDIRECTOR_ROOT", location: locations.OPENDIRECTOR_ROOT!, deployment: true,
  });
  assert.equal(deployment.canChoose, false);
  assert.equal(deployment.canReset, false);
  const models = workspaceFolderControls({ key: "HF_HOME", location: locations.HF_HOME!, deployment: true });
  assert.equal(models.canChoose, true);
  assert.equal(models.canReset, false);
});
