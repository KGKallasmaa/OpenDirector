import type { DeploymentState, LocalDeployment, LocalProgressNotice } from "./localModels.ts";

export function comfySetupStage(deployment: LocalDeployment) {
  if (deployment.installed) return null;
  const phase = deployment.progress?.phase;
  if (deployment.state === "preparing" || (deployment.state === "downloading" && phase === "downloading_package"))
    return 1;
  if (deployment.state === "downloading" && phase === "downloading_weights") return 2;
  if (deployment.state === "starting" && phase === "launching_process") return 3;
  return null;
}

export function formatTransferBytes(bytes: number): string {
  const units = ["B", "KiB", "MiB", "GiB", "TiB"];
  const value = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
  const unit =
    value > 0
      ? Math.max(
          0,
          Math.min(
            units.length - 1,
            Math.floor(Math.log(value) / Math.log(1024)),
          ),
        )
      : 0;
  const scaled = value / 1024 ** unit;
  return `${scaled.toFixed(unit === 0 ? 0 : scaled < 10 ? 2 : 1)} ${units[unit]}`;
}

export function localProgressMetrics(
  deployment: LocalDeployment,
  now = Date.now(),
) {
  const progress = deployment.progress;
  const valid = (value: unknown): value is number =>
    typeof value === "number" && Number.isFinite(value) && value >= 0;
  const total =
    valid(progress?.totalBytes) && progress.totalBytes > 0
      ? progress.totalBytes
      : null;
  const completed = valid(progress?.completedBytes)
    ? Math.min(progress.completedBytes, total ?? Infinity)
    : null;
  const speed = valid(progress?.bytesPerSecond)
    ? valid(progress?.sampledAt) && now - progress.sampledAt > 6000
      ? 0
      : progress.bytesPerSecond
    : null;
  const seconds = valid(progress?.phaseStartedAt)
    ? Math.max(0, Math.floor((now - progress.phaseStartedAt) / 1000))
    : null;
  const elapsed =
    seconds === null
      ? null
      : `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
  return {
    total,
    completed,
    speed,
    elapsed,
    percent:
      total !== null && completed !== null
        ? Math.floor((completed / total) * 100)
        : null,
  };
}

export interface LocalProgressCacheEntry {
  deploymentId: string;
  recipeId: string;
  state: DeploymentState;
  progress: LocalDeployment["progress"];
  updatedAt: number | null;
  observedAt: number;
  notice: LocalProgressNotice | null;
  hadProgress: boolean;
}

export type LocalProgressCache = Record<string, LocalProgressCacheEntry>;

const clearingStates = new Set<DeploymentState>([
  "failed",
  "stopped",
  "ready",
  "running",
  "stopping",
]);

const busyStates = new Set<DeploymentState>([
  "preparing",
  "downloading",
  "starting",
  "stopping",
]);

function validNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

function validText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

export function localProgressKey(deployment: Pick<LocalDeployment, "id" | "recipeId">) {
  return `${deployment.recipeId}:${deployment.id}`;
}

export function hasLocalProgress(
  progress: LocalDeployment["progress"] | null | undefined,
): boolean {
  if (!progress || typeof progress !== "object") return false;
  return (
    validText(progress.phase) ||
    validText(progress.step) ||
    validNumber(progress.completedBytes) ||
    validNumber(progress.totalBytes) ||
    validNumber(progress.percent)
  );
}

export function localProgressSampledAt(
  progress: LocalDeployment["progress"] | null | undefined,
): number | null {
  return validNumber(progress?.sampledAt) ? progress!.sampledAt! : null;
}

function hasTransferMetrics(
  progress: LocalDeployment["progress"] | null | undefined,
): boolean {
  return Boolean(
    progress &&
      (validNumber(progress.completedBytes) ||
        validNumber(progress.totalBytes) ||
        validNumber(progress.percent)),
  );
}

function carriesMissingMetrics(
  previous: NonNullable<LocalDeployment["progress"]>,
  next: NonNullable<LocalDeployment["progress"]>,
  previousHasMetrics: boolean,
): boolean {
  return (
    (previousHasMetrics && !hasTransferMetrics(next)) ||
    (validNumber(previous.completedBytes) && !validNumber(next.completedBytes)) ||
    (validNumber(previous.totalBytes) && !validNumber(next.totalBytes)) ||
    (validNumber(previous.percent) && !validNumber(next.percent))
  );
}

function isCumulativeWeightProgress(
  progress: NonNullable<LocalDeployment["progress"]>,
): boolean {
  return progress.step === "weights" || progress.phase === "downloading_weights";
}

function inheritsTransferObservation(
  previous: NonNullable<LocalDeployment["progress"]>,
  next: NonNullable<LocalDeployment["progress"]>,
): boolean {
  return (
    (validNumber(previous.completedBytes) && !validNumber(next.completedBytes)) ||
    (validNumber(previous.bytesPerSecond) && !validNumber(next.bytesPerSecond)) ||
    (validNumber(previous.percent) &&
      !validNumber(next.percent) &&
      !validNumber(next.completedBytes))
  );
}

function compatibleProgress(
  previous: NonNullable<LocalDeployment["progress"]>,
  next: NonNullable<LocalDeployment["progress"]>,
): boolean {
  const previousAttempt = validNumber(previous.attemptStartedAt)
    ? previous.attemptStartedAt
    : null;
  const nextAttempt = validNumber(next.attemptStartedAt)
    ? next.attemptStartedAt
    : null;
  if (
    previousAttempt !== null &&
    nextAttempt !== null &&
    previousAttempt !== nextAttempt
  )
    return false;
  const previousPhase = validText(previous.phase) ? previous.phase : null;
  const nextPhase = validText(next.phase) ? next.phase : null;
  if (previousPhase && nextPhase && previousPhase !== nextPhase) return false;
  const previousStep = validText(previous.step) ? previous.step : null;
  const nextStep = validText(next.step) ? next.step : null;
  if (previousStep && nextStep && previousStep !== nextStep) return false;
  const previousArtifact = validText(previous.artifact)
    ? previous.artifact
    : null;
  const nextArtifact = validText(next.artifact) ? next.artifact : null;
  if (previousArtifact && nextArtifact && previousArtifact !== nextArtifact)
    return (
      isCumulativeWeightProgress(previous) &&
      isCumulativeWeightProgress(next)
    );
  return true;
}

function mergeProgress(
  previous: NonNullable<LocalDeployment["progress"]>,
  next: NonNullable<LocalDeployment["progress"]>,
): NonNullable<LocalDeployment["progress"]> {
  const merged = { ...previous, ...next };
  if (!validNumber(next.completedBytes) && validNumber(previous.completedBytes))
    merged.completedBytes = previous.completedBytes;
  if (!validNumber(next.totalBytes) && validNumber(previous.totalBytes))
    merged.totalBytes = previous.totalBytes;
  if (!validNumber(next.percent) && validNumber(previous.percent))
    merged.percent = previous.percent;
  if (!validNumber(next.bytesPerSecond) && validNumber(previous.bytesPerSecond))
    merged.bytesPerSecond = previous.bytesPerSecond;
  if (inheritsTransferObservation(previous, next)) {
    const previousSampledAt = localProgressSampledAt(previous);
    if (previousSampledAt !== null) merged.sampledAt = previousSampledAt;
  }
  return merged;
}

export function isProgressReset(
  previous: LocalDeployment["progress"],
  next: LocalDeployment["progress"],
): boolean {
  if (!previous || !next) return false;
  const previousAttempt = validNumber(previous.attemptStartedAt)
    ? previous.attemptStartedAt
    : null;
  const nextAttempt = validNumber(next.attemptStartedAt)
    ? next.attemptStartedAt
    : null;
  return (
    previousAttempt !== null &&
    nextAttempt !== null &&
    previousAttempt !== nextAttempt
  );
}

export function localProgressAgeSeconds(
  updatedAt: number | null | undefined,
  now = Date.now(),
): number | null {
  if (!validNumber(updatedAt)) return null;
  return Math.max(0, Math.floor((now - updatedAt) / 1000));
}

export function reconcileLocalProgress(
  previous: LocalProgressCache,
  deployments: LocalDeployment[],
  now = Date.now(),
): { cache: LocalProgressCache; deployments: LocalDeployment[] } {
  const cache: LocalProgressCache = {};
  const reconciled = deployments.map((deployment) => {
    const key = localProgressKey(deployment);
    const prior = previous[key];
    const progress = hasLocalProgress(deployment.progress)
      ? deployment.progress
      : null;

    if (clearingStates.has(deployment.state)) {
      const hadProgress = Boolean(prior?.progress) || Boolean(prior?.hadProgress);
      let notice: LocalProgressNotice | null = null;
      if (hadProgress) {
        if (deployment.state === "failed") notice = "failed";
        else if (deployment.state === "stopped") notice = "stopped";
        else if (deployment.state === "stopping") notice = "stopping";
      }
      cache[key] = {
        deploymentId: deployment.id,
        recipeId: deployment.recipeId,
        state: deployment.state,
        progress: null,
        updatedAt: null,
        observedAt: now,
        notice,
        hadProgress,
      };
      return {
        ...deployment,
        progress: null,
        progressRetained: false,
        progressUpdatedAt: null,
        progressNotice: notice,
      };
    }

    const carriedReset =
      prior?.notice === "reset" && prior.state === deployment.state;
    let notice: LocalProgressNotice | null = carriedReset ? "reset" : null;

    if (progress) {
      const reset = Boolean(
        prior?.progress && isProgressReset(prior.progress, progress),
      );
      if (
        prior?.hadProgress &&
        !busyStates.has(prior.state) &&
        (deployment.state === "preparing" || deployment.state === "downloading")
      )
        notice = "reset";
      if (reset) notice = "reset";
      let effective = progress;
      let retained = false;
      let updatedAt = localProgressSampledAt(progress) ?? now;
      if (prior?.progress && !reset && compatibleProgress(prior.progress, progress)) {
        const previousHasMetrics = hasTransferMetrics(prior.progress);
        if (carriesMissingMetrics(prior.progress, progress, previousHasMetrics)) {
          const inheritedObservation = inheritsTransferObservation(
            prior.progress,
            progress,
          );
          effective = mergeProgress(prior.progress, progress);
          if (inheritedObservation) {
            retained = true;
            const preserved =
              localProgressSampledAt(prior.progress) ?? prior.updatedAt ?? now;
            updatedAt = preserved;
            effective = { ...effective, sampledAt: preserved };
          }
        }
      }
      cache[key] = {
        deploymentId: deployment.id,
        recipeId: deployment.recipeId,
        state: deployment.state,
        progress: effective,
        updatedAt,
        observedAt: now,
        notice,
        hadProgress: true,
      };
      return {
        ...deployment,
        progress: effective,
        progressRetained: retained,
        progressUpdatedAt: updatedAt,
        progressNotice: notice,
      };
    }

    if (prior?.progress && prior.state === deployment.state) {
      const updatedAt = prior.updatedAt ?? now;
      cache[key] = {
        ...prior,
        state: deployment.state,
        observedAt: now,
        notice,
        hadProgress: true,
      };
      return {
        ...deployment,
        progress: prior.progress,
        progressRetained: true,
        progressUpdatedAt: updatedAt,
        progressNotice: notice,
      };
    }

    if (
      !notice &&
      prior?.hadProgress &&
      !busyStates.has(prior.state) &&
      (deployment.state === "preparing" || deployment.state === "downloading")
    )
      notice = "reset";
    cache[key] = {
      deploymentId: deployment.id,
      recipeId: deployment.recipeId,
      state: deployment.state,
      progress: null,
      updatedAt: null,
      observedAt: now,
      notice,
      hadProgress: Boolean(prior?.hadProgress),
    };
    return {
      ...deployment,
      progress: deployment.progress,
      progressRetained: false,
      progressUpdatedAt: null,
      progressNotice: notice,
    };
  });
  return { cache, deployments: reconciled };
}
