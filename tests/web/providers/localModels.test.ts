import assert from "node:assert/strict";
import test from "node:test";
import {
  localDeploymentErrorKey,
  localDeploymentStatusKey,
  localSubmissionSettled,
  localSubmissionWaiting,
  mergeLocalDeployment,
} from "../../../apps/web/src/backend/localModelProgress.ts";
import type {
  LocalDeployment,
  LocalModelsSnapshot,
  LocalSubmission,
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
test("Local deployment submissions wait for an action-specific result", () => {
  const stopped = deployment({ id: "existing", state: "stopped" });
  const failed = deployment({
    id: "existing",
    state: "failed",
    errorCode: "local_model_download",
  });
  const preparing = deployment({
    id: "existing",
    state: "preparing",
    progress: { phase: "creating_environment" },
  });
  const downloading = deployment({
    id: "existing",
    state: "downloading",
    progress: { phase: "downloading_weights" },
  });
  const deploy: LocalSubmission = {
    action: "deploy",
    state: "accepted",
    previousState: "failed",
    previousErrorCode: "local_model_download",
  };
  assert.equal(localSubmissionSettled(undefined, deploy), false);
  assert.equal(localSubmissionSettled(failed, deploy), false);
  assert.equal(localSubmissionSettled(stopped, deploy), false);
  assert.equal(localSubmissionSettled(preparing, deploy), true);

  const receipt: LocalSubmission = {
    action: "deploy",
    state: "accepted",
    previousState: "failed",
    previousErrorCode: "local_model_download",
    receipt: downloading,
  };
  assert.equal(localSubmissionSettled(preparing, receipt), false);
  assert.equal(localSubmissionWaiting(receipt, downloading), undefined);
  assert.equal(localSubmissionWaiting(receipt, preparing), receipt);
  assert.equal(localSubmissionSettled(failed, receipt), true);
  assert.equal(localSubmissionWaiting(receipt, failed), undefined);
  assert.equal(localSubmissionSettled(downloading, receipt), true);

  const retrying: LocalSubmission = {
    action: "deploy",
    state: "accepted",
    previousState: "failed",
    previousErrorCode: "local_model_download",
    receipt: preparing,
  };
  assert.equal(localSubmissionSettled(failed, retrying), true);
  assert.equal(localSubmissionWaiting(retrying, failed), undefined);

  const failedReceipt: LocalSubmission = {
    action: "deploy",
    state: "accepted",
    previousState: "failed",
    previousErrorCode: "local_model_download",
    receipt: failed,
  };
  const otherFailed = deployment({
    id: "other",
    state: "failed",
    errorCode: "local_model_download",
  });
  assert.equal(localSubmissionSettled(failed, failedReceipt), true);
  assert.equal(localSubmissionSettled(otherFailed, failedReceipt), true);
  assert.equal(localSubmissionSettled(preparing, failedReceipt), true);
  assert.equal(localSubmissionSettled(undefined, failedReceipt), true);
  assert.equal(localSubmissionWaiting(failedReceipt, otherFailed), undefined);

  const restartFailed: LocalSubmission = {
    action: "restart",
    state: "accepted",
    previousState: "ready",
    receipt: preparing,
  };
  assert.equal(localSubmissionSettled(failed, restartFailed), true);

  const stop: LocalSubmission = {
    action: "stop",
    state: "accepted",
    previousState: "ready",
  };
  assert.equal(localSubmissionSettled(deployment({ state: "ready" }), stop), false);
  assert.equal(localSubmissionSettled(deployment({ state: "stopped" }), stop), true);

  const restart: LocalSubmission = {
    action: "restart",
    state: "accepted",
    previousState: "ready",
  };
  assert.equal(localSubmissionSettled(deployment({ state: "ready" }), restart), false);
  assert.equal(localSubmissionSettled(preparing, restart), true);
  const restarting: LocalSubmission = {
    action: "restart",
    state: "accepted",
    previousState: "ready",
    previousRevision: 4,
    receipt: preparing,
  };
  assert.equal(localSubmissionSettled(deployment({ state: "ready" }), restarting, 4), false);
  assert.equal(localSubmissionSettled(deployment({ state: "ready" }), restarting, 5), true);

  const remove: LocalSubmission = {
    action: "remove",
    state: "accepted",
  };
  assert.equal(localSubmissionSettled(stopped, remove), false);
  assert.equal(localSubmissionSettled(undefined, remove), true);
});
