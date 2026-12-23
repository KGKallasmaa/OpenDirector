import type { LocalDeployment } from "./localModels.ts";
import type { MessageKey, MessageParams } from "../i18n/types.ts";

const STALL_FALLBACK_MS = 12000;
const PROGRESS_STATUSES = [
  "transferring",
  "waiting_retry",
  "verifying",
  "stalled",
] as const;
type ProgressStatus = (typeof PROGRESS_STATUSES)[number];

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

export function formatProgressDuration(seconds: number): string {
  const value = Math.max(0, Math.floor(seconds));
  return `${Math.floor(value / 60)}:${String(value % 60).padStart(2, "0")}`;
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
    ? progress.bytesPerSecond
    : null;
  const seconds = valid(progress?.phaseStartedAt)
    ? Math.max(0, Math.floor((now - progress.phaseStartedAt) / 1000))
    : null;
  const elapsed = seconds === null ? null : formatProgressDuration(seconds);
  const phase = progress?.phase;
  const declaredStatus =
    progress?.status && PROGRESS_STATUSES.includes(progress.status)
      ? progress.status
      : null;
  const sampledAt = valid(progress?.sampledAt) ? progress.sampledAt : null;
  const heartbeatAt =
    valid(progress?.heartbeatAt)
      ? progress.heartbeatAt
      : sampledAt;
  const stale =
    (sampledAt !== null && now - sampledAt > STALL_FALLBACK_MS) ||
    (heartbeatAt !== null && now - heartbeatAt > STALL_FALLBACK_MS);
  const downloadPhase =
    phase === "downloading_package" ||
    phase === "downloading_weights" ||
    phase === "downloading_dependency";
  const status: ProgressStatus | null = declaredStatus
    ? stale || (declaredStatus === "transferring" && speed === 0)
      ? "stalled"
      : declaredStatus
    : phase === "finalizing_download"
      ? "verifying"
      : downloadPhase
        ? speed === 0 || stale
          ? "stalled"
          : "transferring"
        : null;
  let etaSeconds: number | null = null;
  if (
    status === "transferring" &&
    valid(progress?.etaSeconds)
  ) {
    etaSeconds = progress.etaSeconds;
  } else if (
    status === "transferring" &&
    speed !== null &&
    speed > 0 &&
    total !== null &&
    completed !== null
  ) {
    etaSeconds = Math.max(0, Math.ceil((total - completed) / speed));
  }
  const etaReason = etaSeconds !== null || status === null
    ? null
    : status !== "transferring"
      ? status
      : total === null
        ? "unknown_total"
        : speed === null || speed <= 0
          ? "sampling"
          : null;
  const retryAttempt =
    status === "waiting_retry" &&
    valid(progress?.retryAttempt) &&
    progress.retryAttempt >= 1
      ? Math.floor(progress.retryAttempt)
      : null;
  const nextRetryAt =
    status === "waiting_retry" && valid(progress?.nextRetryAt)
      ? progress.nextRetryAt
      : null;
  const retrySeconds =
    nextRetryAt !== null
      ? Math.max(0, Math.ceil((nextRetryAt - now) / 1000))
      : null;
  const heartbeatSeconds =
    heartbeatAt !== null
      ? Math.max(0, Math.floor((now - heartbeatAt) / 1000))
      : null;
  const lastProgressAt =
    valid(progress?.lastProgressAt)
      ? progress.lastProgressAt
      : heartbeatAt ?? sampledAt;
  const stalledSeconds =
    lastProgressAt !== null
      ? Math.max(0, Math.floor((now - lastProgressAt) / 1000))
      : null;
  return {
    total,
    completed,
    speed,
    elapsed,
    percent:
      total !== null && completed !== null
        ? Math.floor((completed / total) * 100)
        : null,
    status,
    etaSeconds,
    etaReason,
    retryAttempt,
    nextRetryAt,
    retrySeconds,
    heartbeatSeconds,
    stalledSeconds,
  };
}

const etaReasonKeys: Record<string, MessageKey> = {
  sampling: "localModels.eta.sampling",
  unknown_total: "localModels.eta.unknownTotal",
  waiting_retry: "localModels.eta.waitingRetry",
  verifying: "localModels.eta.verifying",
  stalled: "localModels.eta.stalled",
};

export function localTransferLabels(
  metrics: ReturnType<typeof localProgressMetrics>,
  download: boolean,
  t: (key: MessageKey, params?: MessageParams) => string,
) {
  const retryAttempt = metrics.retryAttempt ?? 1;
  const statusLabel = metrics.status === "waiting_retry"
    ? metrics.retrySeconds !== null
      ? t("localModels.transfer.waitingRetryIn", { seconds: metrics.retrySeconds, attempt: retryAttempt })
      : t("localModels.transfer.waitingRetry", { attempt: retryAttempt })
    : metrics.status === "verifying"
      ? t("localModels.transfer.verifying")
      : metrics.status === "stalled"
        ? metrics.heartbeatSeconds !== null
          ? t("localModels.transfer.stalled", {
              seconds: metrics.stalledSeconds ?? 0,
              heartbeat: metrics.heartbeatSeconds,
            })
          : t("localModels.transfer.stalledPlain", { seconds: metrics.stalledSeconds ?? 0 })
        : null;
  const speedValue = metrics.speed === null
    ? t("localModels.measuringSpeed")
    : `${formatTransferBytes(metrics.speed)}/s`;
  const speedLabel = statusLabel !== null
    ? metrics.speed !== null && metrics.speed > 0
      ? `${statusLabel} · ${t("localModels.lastMeasuredSpeed", { speed: speedValue })}`
      : statusLabel
    : t("localModels.downloadSpeed", { speed: speedValue });
  const etaLabel = download
    ? metrics.etaSeconds !== null
      ? t("localModels.downloadEta", { time: formatProgressDuration(metrics.etaSeconds) })
      : metrics.etaReason !== null
        ? t(etaReasonKeys[metrics.etaReason] ?? "localModels.eta.unavailable")
        : null
    : null;
  return { statusLabel, speedLabel, etaLabel };
}
