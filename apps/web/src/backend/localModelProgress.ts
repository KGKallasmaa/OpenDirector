import type { LocalDeployment } from "./localModels.ts";
import type { MessageKey } from "../i18n/types.ts";

export const LOCAL_STALL_THRESHOLD_MS = 120_000;

const environmentPhases = new Set([
  "waiting_runtime",
  "creating_environment",
  "checking_environment",
  "installing_dependencies",
  "extracting_environment",
  "extracting_package",
  "downloading_package",
]);

export function localStateKey(deployment: LocalDeployment): MessageKey {
  if (deployment.state === "failed") return "localModels.state.failed";
  if (deployment.progress?.phase === "merging_adapter") return "localModels.state.preparingWeights";
  if (deployment.state === "downloading" && deployment.progress?.phase === "downloading_package")
    return "localModels.state.preparing";
  return `localModels.state.${deployment.state}`;
}

export function comfySetupStage(deployment: LocalDeployment) {
  if (deployment.installed) return null;
  const phase = deployment.progress?.phase;
  if (deployment.state === "preparing") return 1;
  if (deployment.state === "downloading") {
    return phase === "downloading_weights" ||
      phase === "downloading_dependency" ||
      phase === "merging_adapter"
      ? 2
      : phase === "downloading_package" || (phase && environmentPhases.has(phase))
        ? 1
        : null;
  }
  if (deployment.state === "starting") {
    return phase === "launching_process" ||
      phase === "waiting_service" ||
      phase === "checking_service" ||
      phase === "registering_model"
      ? 3
      : null;
  }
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
  const legacyTransfer = progress?.downloaded !== undefined;
  const total =
    valid(progress?.totalBytes) && progress.totalBytes > 0
      ? progress.totalBytes
      : legacyTransfer && valid(progress?.total) && progress.total > 0
        ? progress.total
        : null;
  const completed = valid(progress?.completedBytes)
    ? Math.min(progress.completedBytes, total ?? Infinity)
    : valid(progress?.downloaded)
      ? Math.min(progress.downloaded, total ?? Infinity)
      : null;
  const speed = valid(progress?.bytesPerSecond)
    ? valid(progress?.sampledAt) && now - progress.sampledAt > 6000
      ? 0
      : progress.bytesPerSecond
    : null;
  const phaseStartedAt = valid(progress?.phaseStartedAt)
    ? progress.phaseStartedAt
    : null;
  const lastProgressAt = valid(progress?.lastProgressAt)
    ? progress.lastProgressAt
    : valid(progress?.sampledAt)
      ? progress.sampledAt
      : phaseStartedAt;
  const time = (start: number | null) => {
    const value = start === null ? null : Math.max(0, Math.floor((now - start) / 1000));
    return value === null
      ? null
      : `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
  };
  const elapsed = time(phaseStartedAt);
  const sinceProgress = time(lastProgressAt);
  const stalled =
    lastProgressAt !== null && now - lastProgressAt >= LOCAL_STALL_THRESHOLD_MS;
  return {
    total,
    completed,
    speed,
    elapsed,
    percent:
      total !== null && completed !== null
        ? Math.floor((completed / total) * 100)
        : null,
    lastProgressAt,
    sinceProgress,
    stalled,
  };
}
