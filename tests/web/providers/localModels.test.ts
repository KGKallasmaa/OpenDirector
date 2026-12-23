import assert from "node:assert/strict";
import test from "node:test";
import {
  localDeploymentErrorKey,
  localDeploymentStatusKey,
  mergeLocalDeployment,
} from "../../../apps/web/src/backend/localModelProgress.ts";
import type {
  LocalDeployment,
  LocalModelsSnapshot,
} from "../../../apps/web/src/backend/localModels.ts";

const deployment = (
  changes: Partial<LocalDeployment> = {},
): LocalDeployment => ({
  id: "deployment-one",
  recipeId: "recipe-one",
  configId: null,
  state: "preparing",
  errorCode: null,
  installed: false,
  revision: null,
  totalBytes: null,
  progress: null,
  ...changes,
});

const snapshot = (
  deployments: LocalDeployment[],
): LocalModelsSnapshot => ({
  revision: 1,
  catalogRevision: 1,
  device: {
    supported: true,
    platform: "Windows",
    arch: "AMD64",
    memoryBytes: 32 * 1024 ** 3,
    runtimeFreeBytes: 80 * 1024 ** 3,
    weightsFreeBytes: 40 * 1024 ** 3,
  },
  directory: "runtime",
  modelCacheDirectory: "weights",
  runtime: { id: "runtime-one", state: "ready", shared: true },
  recipes: [],
  deployments,
});

test("Local deployment status unifies preparation phases and failures", () => {
  assert.equal(
    localDeploymentStatusKey(
      deployment({ state: "preparing", progress: { phase: "creating_environment" } }),
    ),
    "localModels.phase.creatingEnvironment",
  );
  assert.equal(
    localDeploymentStatusKey(
      deployment({ state: "downloading", progress: { phase: "downloading_package" } }),
    ),
    "localModels.phase.downloadingPackage",
  );
  assert.equal(
    localDeploymentStatusKey(
      deployment({ state: "downloading", progress: { phase: "downloading_weights" } }),
    ),
    "localModels.phase.downloadingWeights",
  );
  assert.equal(
    localDeploymentStatusKey(deployment({ state: "downloading" })),
    "localModels.state.downloading",
  );
  assert.equal(
    localDeploymentStatusKey(deployment({ state: "failed" })),
    "localLogs.setupFailed",
  );
  assert.equal(
    localDeploymentErrorKey("local_model_download"),
    "localModels.error.download",
  );
  assert.equal(
    localDeploymentErrorKey("unknown_failure"),
    "localModels.error.generic",
  );
  assert.equal(localDeploymentErrorKey(null), null);
});

test("Local deployment receipts update the matching snapshot record immediately", () => {
  const previous = deployment({
    state: "downloading",
    progress: { phase: "downloading_package" },
  });
  const receipt = deployment({
    state: "preparing",
    progress: { phase: "creating_environment" },
  });
  const added = mergeLocalDeployment(snapshot([]), receipt);
  assert.deepEqual(added?.deployments, [receipt]);
  const replaced = mergeLocalDeployment(snapshot([previous]), receipt);
  assert.deepEqual(replaced?.deployments, [receipt]);
  assert.equal(snapshot([previous]).deployments[0].state, "downloading");
  assert.equal(mergeLocalDeployment(null, receipt), null);
});
