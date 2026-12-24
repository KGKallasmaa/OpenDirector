import assert from "node:assert/strict";
import test from "node:test";
import {
  compareLocalDeployments,
  localDeploymentBaseline,
  localDeploymentErrorKey,
  localSubmissionAtBaseline,
  localDeploymentStatusKey,
  localSubmissionDeadlineOutcome,
  localSubmissionObservedProgress,
  localSubmissionSettled,
  localSubmissionSnapshotOutcome,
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
  attempt: 1,
  statusRevision: 1,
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

const submission = (
  changes: Partial<LocalSubmission> = {},
): LocalSubmission => ({
  operationId: "operation-one",
  action: "deploy",
  state: "accepted",
  ...changes,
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

test("Local deployment freshness uses authoritative attempt and status revision", () => {
  const oldFailure = deployment({
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const retryReceipt = deployment({
    state: "preparing",
    progress: { phase: "creating_environment" },
    attempt: 2,
    statusRevision: 1,
  });
  const delayedReceipt = deployment({
    state: "preparing",
    progress: { phase: "creating_environment" },
    attempt: 2,
    statusRevision: 1,
  });
  const ready = deployment({
    state: "ready",
    attempt: 2,
    statusRevision: 4,
  });
  assert.equal(compareLocalDeployments(retryReceipt, oldFailure), "newer");
  assert.equal(compareLocalDeployments(oldFailure, retryReceipt), "stale");
  assert.equal(compareLocalDeployments(delayedReceipt, ready), "stale");
  assert.equal(compareLocalDeployments(ready, delayedReceipt), "newer");

  const packageDownload = deployment({
    state: "downloading",
    progress: { phase: "downloading_package" },
    attempt: 3,
    statusRevision: 2,
  });
  const preparingEnvironment = deployment({
    state: "preparing",
    progress: { phase: "creating_environment" },
    attempt: 3,
    statusRevision: 3,
  });
  assert.equal(
    compareLocalDeployments(preparingEnvironment, packageDownload),
    "newer",
  );
  assert.equal(
    compareLocalDeployments(packageDownload, preparingEnvironment),
    "stale",
  );

  const initial = snapshot([oldFailure]);
  const withReceipt = mergeLocalDeployment(initial, retryReceipt);
  assert.deepEqual(withReceipt?.deployments, [retryReceipt]);
  const afterDelayedOldFailure = mergeLocalDeployment(withReceipt, oldFailure);
  assert.deepEqual(afterDelayedOldFailure?.deployments, [retryReceipt]);
  const withNewerSnapshot = mergeLocalDeployment(
    afterDelayedOldFailure,
    preparingEnvironment,
  );
  assert.deepEqual(withNewerSnapshot?.deployments, [preparingEnvironment]);
  assert.equal(
    mergeLocalDeployment(withNewerSnapshot, packageDownload)?.deployments[0],
    preparingEnvironment,
  );
  assert.deepEqual(mergeLocalDeployment(snapshot([]), retryReceipt)?.deployments, [
    retryReceipt,
  ]);
  assert.equal(mergeLocalDeployment(null, retryReceipt), null);
  assert.equal(initial.deployments[0].state, "failed");
});

test("Old failure snapshots do not settle an accepted retry", () => {
  const oldFailure = deployment({
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const retrying = submission({
    baseline: localDeploymentBaseline(oldFailure),
    receipt: deployment({
      state: "preparing",
      progress: { phase: "creating_environment" },
      attempt: 2,
      statusRevision: 1,
    }),
  });

  assert.equal(localSubmissionSettled(oldFailure, retrying), false);
  assert.equal(localSubmissionWaiting(retrying, oldFailure), retrying);

  const currentProgress = deployment({
    state: "downloading",
    progress: { phase: "downloading_weights", completedBytes: 3, totalBytes: 5 },
    attempt: 2,
    statusRevision: 2,
  });
  assert.equal(localSubmissionSettled(currentProgress, retrying), true);
  assert.equal(localSubmissionWaiting(retrying, currentProgress), undefined);

  const state = mergeLocalDeployment(snapshot([currentProgress]), oldFailure);
  assert.deepEqual(state?.deployments, [currentProgress]);
});

test("A genuine same-error terminal retry settles on the new attempt", () => {
  const oldFailure = deployment({
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const retrying = submission({
    baseline: localDeploymentBaseline(oldFailure),
  });
  const newFailure = deployment({
    state: "failed",
    errorCode: "local_model_download",
    attempt: 2,
    statusRevision: 1,
  });
  assert.equal(localSubmissionSettled(oldFailure, retrying), false);
  assert.equal(localSubmissionSettled(newFailure, retrying), true);
  assert.equal(localSubmissionWaiting(retrying, newFailure), undefined);
});

test("Local deployment submissions settle by action and authoritative revision", () => {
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
    attempt: 2,
    statusRevision: 1,
  });

  const deployFromEmpty = submission({ baseline: undefined });
  assert.equal(localSubmissionSettled(undefined, deployFromEmpty), false);
  assert.equal(localSubmissionSettled(preparing, deployFromEmpty), true);

  const deployAfterFailure = submission({
    baseline: localDeploymentBaseline(deployment({ id: "existing", state: "failed", attempt: 1 })),
  });
  assert.equal(localSubmissionSettled(failed, deployAfterFailure), false);
  assert.equal(
    localSubmissionSettled(deployment({ ...failed, attempt: 2 }), deployAfterFailure),
    true,
  );
  assert.equal(localSubmissionSettled(preparing, deployAfterFailure), true);
  assert.equal(localSubmissionSettled(stopped, deployAfterFailure), false);

  const readyBaseline = localDeploymentBaseline(
    deployment({ state: "ready", attempt: 4, statusRevision: 8 }),
  );
  const stop = submission({
    action: "stop",
    baseline: readyBaseline,
  });
  assert.equal(localSubmissionSettled(deployment({ state: "ready", attempt: 4, statusRevision: 8 }), stop), false);
  assert.equal(localSubmissionSettled(deployment({ state: "stopped", attempt: 4, statusRevision: 8 }), stop), false);
  assert.equal(localSubmissionSettled(deployment({ state: "stopped", attempt: 4, statusRevision: 9 }), stop), true);

  const restart = submission({
    action: "restart",
    baseline: readyBaseline,
  });
  assert.equal(localSubmissionSettled(deployment({ state: "ready", attempt: 4, statusRevision: 9 }), restart), false);
  assert.equal(localSubmissionSettled(deployment({ state: "preparing", attempt: 5, statusRevision: 1 }), restart), true);
  assert.equal(localSubmissionSettled(failed, restart), false);

  const failedReceipt = submission({
    baseline: localDeploymentBaseline(deployment({ state: "failed", attempt: 1 })),
    receipt: deployment({ state: "failed", errorCode: "local_model_download", attempt: 2, statusRevision: 1 }),
  });
  assert.equal(localSubmissionSettled(deployment({ state: "failed", attempt: 1, statusRevision: 5 }), failedReceipt), false);
  assert.equal(localSubmissionSettled(deployment({ state: "failed", errorCode: "local_model_download", attempt: 2, statusRevision: 1 }), failedReceipt), true);

  const remove = submission({
    action: "remove",
    baseline: localDeploymentBaseline(stopped),
  });
  assert.equal(localSubmissionSettled(stopped, remove), false);
  assert.equal(localSubmissionSettled(undefined, remove), true);
});

test("Delayed start and restart snapshots cannot settle on the previous state", () => {
  const stoppedBaseline = deployment({
    state: "stopped",
    installed: true,
    attempt: 1,
    statusRevision: 4,
  });
  const start = submission({
    action: "start",
    state: "submitting",
    baseline: localDeploymentBaseline(stoppedBaseline),
  });
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "stopped", attempt: 2, statusRevision: 1 }),
      start,
    ),
    false,
  );
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "stopping", attempt: 2, statusRevision: 2 }),
      start,
    ),
    false,
  );
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "starting", attempt: 2, statusRevision: 3 }),
      start,
    ),
    true,
  );
  assert.equal(
    localSubmissionSettled(
      deployment({
        state: "failed",
        errorCode: "local_model_start",
        attempt: 2,
        statusRevision: 3,
      }),
      start,
    ),
    true,
  );

  const readyBaseline = deployment({
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
  });
  const restart = submission({
    action: "restart",
    state: "submitting",
    baseline: localDeploymentBaseline(readyBaseline),
  });
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "stopped", attempt: 5, statusRevision: 1 }),
      restart,
    ),
    false,
  );
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "starting", attempt: 5, statusRevision: 2 }),
      restart,
    ),
    true,
  );
  assert.equal(
    localSubmissionSettled(
      deployment({ state: "ready", attempt: 5, statusRevision: 5 }),
      restart,
    ),
    true,
  );
});

test("Revisions advance across restarts so restored snapshots are not stale", () => {
  const beforeRestart = deployment({
    id: "moss-image-sft-comfyui",
    recipeId: "moss-image-sft-comfyui",
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
    configId: "config-one",
  });
  const afterRestart = deployment({
    ...beforeRestart,
    state: "stopped",
    statusRevision: 9,
  });
  assert.equal(
    compareLocalDeployments(afterRestart, beforeRestart),
    "newer",
  );
  assert.equal(
    compareLocalDeployments(beforeRestart, afterRestart),
    "stale",
  );
  assert.equal(
    compareLocalDeployments(
      deployment({ ...afterRestart, statusRevision: 8 }),
      beforeRestart,
    ),
    "stale",
  );
  assert.equal(
    mergeLocalDeployment(snapshot([beforeRestart]), afterRestart)
      ?.deployments[0],
    afterRestart,
  );

  const omniBefore = deployment({
    id: "omni-deployment",
    recipeId: "qwen3-omni",
    state: "running",
    installed: true,
    attempt: 2,
    statusRevision: 12,
  });
  const omniAfter = deployment({
    ...omniBefore,
    state: "stopped",
    statusRevision: 13,
  });
  assert.equal(compareLocalDeployments(omniAfter, omniBefore), "newer");
  assert.equal(
    mergeLocalDeployment(snapshot([omniBefore]), omniAfter)?.deployments[0],
    omniAfter,
  );
});

test("Reconciling failure release requires a confirmed baseline snapshot", () => {
  const baseline = deployment({
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const server = submission({
    action: "deploy",
    state: "reconciling",
    baseline: localDeploymentBaseline(baseline),
    releaseOnBaseline: true,
    reconcileError: "server error",
  });
  assert.equal(localSubmissionAtBaseline(baseline, server), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...baseline, attempt: 2, state: "preparing" }),
      server,
    ),
    false,
  );
  assert.equal(localSubmissionAtBaseline(undefined, server), false);

  const empty = submission({
    action: "deploy",
    state: "reconciling",
    baseline: undefined,
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(undefined, empty), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ attempt: 1, state: "preparing" }),
      empty,
    ),
    false,
  );

  const readyBaseline = deployment({
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
  });
  const restart = submission({
    action: "restart",
    state: "reconciling",
    baseline: localDeploymentBaseline(readyBaseline),
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(readyBaseline, restart), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...readyBaseline, state: "starting", attempt: 5 }),
      restart,
    ),
    false,
  );

  const stop = submission({
    action: "stop",
    state: "reconciling",
    baseline: localDeploymentBaseline(readyBaseline),
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(readyBaseline, stop), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...readyBaseline, state: "stopping", statusRevision: 9 }),
      stop,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...readyBaseline, state: "stopped", statusRevision: 10 }),
      stop,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...readyBaseline, state: "stopped", attempt: 5 }),
      stop,
    ),
    false,
  );
  assert.equal(localSubmissionAtBaseline(undefined, stop), false);

  const stoppedBaseline = deployment({
    id: "deployment-remove",
    state: "stopped",
    installed: true,
    attempt: 3,
    statusRevision: 7,
  });
  const remove = submission({
    action: "remove",
    state: "reconciling",
    baseline: localDeploymentBaseline(stoppedBaseline),
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(stoppedBaseline, remove), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...stoppedBaseline, id: "other-deployment" }),
      remove,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...stoppedBaseline, statusRevision: 8, state: "stopping" }),
      remove,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...stoppedBaseline, attempt: 4 }),
      remove,
    ),
    false,
  );
  assert.equal(localSubmissionAtBaseline(undefined, remove), false);
  assert.equal(
    localSubmissionAtBaseline(
      undefined,
      submission({ action: "remove", state: "reconciling" }),
    ),
    true,
  );
});

test("Baseline confirmation rejects same-attempt progress and respects remove identity", () => {
  const ready = deployment({
    id: "deployment-stop",
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
  });
  const stop = submission({
    action: "stop",
    state: "reconciling",
    baseline: localDeploymentBaseline(ready),
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(ready, stop), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...ready, state: "stopping", statusRevision: 9 }),
      stop,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...ready, state: "ready", statusRevision: 9 }),
      stop,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...ready, state: "stopped", attempt: 5 }),
      stop,
    ),
    false,
  );

  const stopped = deployment({
    id: "deployment-remove",
    state: "stopped",
    installed: true,
    attempt: 2,
    statusRevision: 5,
  });
  const remove = submission({
    action: "remove",
    state: "reconciling",
    baseline: localDeploymentBaseline(stopped),
    releaseOnBaseline: true,
  });
  assert.equal(localSubmissionAtBaseline(stopped, remove), true);
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...stopped, id: "other", statusRevision: 5 }),
      remove,
    ),
    false,
  );
  assert.equal(
    localSubmissionAtBaseline(
      deployment({ ...stopped, statusRevision: 6 }),
      remove,
    ),
    false,
  );
  assert.equal(localSubmissionAtBaseline(undefined, remove), false);
});

test("Local deployment waiting hides the submitting state once progress is authoritative", () => {
  const baseline = deployment({ state: "failed", errorCode: "local_model_download", attempt: 1 });
  const pending = submission({ state: "submitting", baseline: localDeploymentBaseline(baseline) });
  assert.equal(localSubmissionWaiting(pending, baseline), pending);
  const receipt = deployment({ state: "preparing", attempt: 2, statusRevision: 1 });
  assert.equal(localSubmissionWaiting({ ...pending, state: "accepted", receipt }, receipt), undefined);
  assert.equal(localSubmissionWaiting(undefined, receipt), undefined);
});

test("Submitting and accepted deadlines become unknown without observed progress", () => {
  const baseline = deployment({
    id: "deployment-deploy",
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const submitting = submission({
    action: "deploy",
    state: "submitting",
    baseline: undefined,
    reconcileDeadline: 1000,
  });
  assert.equal(localSubmissionDeadlineOutcome(undefined, submitting, 999), "wait");
  assert.equal(localSubmissionDeadlineOutcome(undefined, submitting, 1000), "unknown");
  assert.equal(
    localSubmissionSnapshotOutcome(undefined, submitting, { now: 1000 }),
    "unknown",
  );

  const accepted = submission({
    action: "deploy",
    state: "accepted",
    baseline: localDeploymentBaseline(baseline),
    reconcileDeadline: 1000,
  });
  assert.equal(localSubmissionDeadlineOutcome(baseline, accepted, 999), "wait");
  assert.equal(localSubmissionDeadlineOutcome(baseline, accepted, 1000), "unknown");
  assert.equal(
    localSubmissionSnapshotOutcome(baseline, accepted, { now: 1000 }),
    "unknown",
  );
  const progress = deployment({
    ...baseline,
    state: "preparing",
    errorCode: null,
    attempt: 2,
    statusRevision: 1,
  });
  assert.equal(localSubmissionDeadlineOutcome(progress, accepted, 9999), "wait");
  assert.equal(
    localSubmissionSnapshotOutcome(progress, accepted, { now: 9999 }),
    "settled",
  );

  const acceptedEmpty = submission({
    action: "deploy",
    state: "accepted",
    baseline: undefined,
    reconcileDeadline: 1000,
  });
  assert.equal(
    localSubmissionDeadlineOutcome(undefined, acceptedEmpty, 1000),
    "unknown",
  );
  assert.equal(
    localSubmissionSnapshotOutcome(undefined, acceptedEmpty, { now: 1000 }),
    "unknown",
  );
  assert.equal(
    localSubmissionSnapshotOutcome(
      deployment({ attempt: 1, state: "preparing" }),
      acceptedEmpty,
      { now: 9999 },
    ),
    "settled",
  );
});

test("Reconciliation deadline keeps the guard unknown without releasing", () => {
  const failedBaseline = deployment({
    id: "deployment-deploy",
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const reconciling = submission({
    action: "deploy",
    state: "reconciling",
    baseline: localDeploymentBaseline(failedBaseline),
    releaseOnBaseline: true,
    reconcileDeadline: 1000,
    reconcileError: "server error",
  });
  assert.equal(localSubmissionDeadlineOutcome(failedBaseline, reconciling, 999), "wait");
  assert.equal(localSubmissionDeadlineOutcome(failedBaseline, reconciling, 1000), "unknown");
  assert.equal(localSubmissionSnapshotOutcome(failedBaseline, reconciling, { now: 1000 }), "release");
  const unknown: LocalSubmission = { ...reconciling, state: "unknown" };
  assert.equal(localSubmissionWaiting(unknown, failedBaseline), unknown);
  assert.equal(localSubmissionSnapshotOutcome(failedBaseline, unknown, { now: 2000 }), "wait");
  assert.equal(localSubmissionDeadlineOutcome(failedBaseline, unknown, 9999), "wait");

  const ambiguous = submission({
    action: "deploy",
    state: "reconciling",
    baseline: localDeploymentBaseline(failedBaseline),
    reconcileDeadline: 1000,
    reconcileError: "request timeout",
  });
  assert.equal(localSubmissionSnapshotOutcome(failedBaseline, ambiguous, { now: 1000 }), "unknown");

  const ready = deployment({
    id: "deployment-stop",
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
  });
  const stop = submission({
    action: "stop",
    state: "reconciling",
    baseline: localDeploymentBaseline(ready),
    releaseOnBaseline: true,
    reconcileDeadline: 1000,
    reconcileError: "server error",
  });
  const stopping = deployment({ ...ready, state: "stopping", statusRevision: 9 });
  assert.equal(localSubmissionObservedProgress(stopping, stop), true);
  assert.equal(localSubmissionDeadlineOutcome(stopping, stop, 9999), "wait");
  assert.equal(localSubmissionSnapshotOutcome(stopping, stop, { now: 9999 }), "wait");
  assert.equal(localSubmissionWaiting(stop, stopping), stop);
  const stopped = deployment({ ...ready, state: "stopped", statusRevision: 10 });
  assert.equal(localSubmissionSnapshotOutcome(stopped, stop, { now: 9999 }), "settled");
  assert.equal(localSubmissionWaiting(stop, stopped), undefined);
});

test("Pending initial action blocks baseline release until its request settles", () => {
  const failedBaseline = deployment({
    id: "deployment-deploy",
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const pendingUnknown = submission({
    action: "deploy",
    state: "unknown",
    baseline: localDeploymentBaseline(failedBaseline),
    requestPending: true,
    reconcileDeadline: 1000,
    reconcileError: "server error",
  });
  assert.equal(
    localSubmissionSnapshotOutcome(failedBaseline, pendingUnknown, {
      now: 2000,
      manual: true,
    }),
    "wait",
  );
  const emptyPending = submission({
    action: "deploy",
    state: "unknown",
    baseline: undefined,
    requestPending: true,
  });
  assert.equal(
    localSubmissionSnapshotOutcome(undefined, emptyPending, {
      now: 2000,
      manual: true,
    }),
    "wait",
  );
  const settledRequest = { ...pendingUnknown, requestPending: false };
  assert.equal(
    localSubmissionSnapshotOutcome(failedBaseline, settledRequest, {
      now: 2000,
      manual: true,
    }),
    "release",
  );
  const newAttempt = deployment({
    ...failedBaseline,
    state: "preparing",
    errorCode: null,
    attempt: 2,
    statusRevision: 1,
  });
  assert.equal(
    localSubmissionSnapshotOutcome(newAttempt, pendingUnknown, {
      now: 2000,
      manual: true,
    }),
    "settled",
  );
});

test("Manual reconciliation releases confirmed baseline and settles new attempts", () => {
  const failedBaseline = deployment({
    id: "deployment-deploy",
    state: "failed",
    errorCode: "local_model_download",
    attempt: 1,
    statusRevision: 5,
  });
  const unknown = submission({
    action: "deploy",
    state: "unknown",
    baseline: localDeploymentBaseline(failedBaseline),
    releaseOnBaseline: true,
    reconcileDeadline: 1000,
    reconcileError: "server error",
  });
  assert.equal(localSubmissionSnapshotOutcome(failedBaseline, unknown, { now: 2000 }), "wait");
  assert.equal(localSubmissionSnapshotOutcome(failedBaseline, unknown, { now: 2000, manual: true }), "release");
  const newAttempt = deployment({
    ...failedBaseline,
    attempt: 2,
    statusRevision: 1,
    state: "preparing",
  });
  assert.equal(localSubmissionSnapshotOutcome(newAttempt, unknown, { now: 2000, manual: true }), "settled");

  const ready = deployment({
    id: "deployment-stop",
    state: "ready",
    installed: true,
    attempt: 4,
    statusRevision: 8,
  });
  const stopUnknown = submission({
    action: "stop",
    state: "unknown",
    baseline: localDeploymentBaseline(ready),
    reconcileError: "server error",
  });
  const stopping = deployment({ ...ready, state: "stopping", statusRevision: 9 });
  assert.equal(localSubmissionSnapshotOutcome(stopping, stopUnknown, { now: 2000, manual: true }), "reconcile");
  assert.equal(localSubmissionWaiting(stopUnknown, stopping), stopUnknown);
  const stopped = deployment({ ...ready, state: "stopped", statusRevision: 10 });
  assert.equal(localSubmissionSnapshotOutcome(stopped, stopUnknown, { now: 2000, manual: true }), "settled");
});
