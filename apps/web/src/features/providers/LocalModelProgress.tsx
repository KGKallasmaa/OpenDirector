import { deploymentBusy, type LocalDeployment } from "../../backend/localModels.ts";
import { formatTransferBytes, localProgressMetrics } from "../../backend/localModelProgress.ts";
import { useT } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/types.ts";

export function localStateKey(deployment: LocalDeployment): MessageKey {
  if (deployment.progress?.phase === "merging_adapter") return "localModels.state.preparingWeights";
  if (deployment.state === "downloading" && deployment.progress?.phase === "downloading_package")
    return "localModels.state.preparing";
  return `localModels.state.${deployment.state}`;
}

export const phaseKeys: Record<string, MessageKey> = {
  waiting_runtime: "localModels.phase.waitingRuntime",
  creating_environment: "localModels.phase.creatingEnvironment",
  installing_dependencies: "localModels.phase.installingDependencies",
  checking_environment: "localModels.phase.checkingEnvironment",
  extracting_environment: "localModels.phase.extractingEnvironment",
  resolving_files: "localModels.phase.resolvingFiles",
  downloading_weights: "localModels.phase.downloadingWeights",
  downloading_dependency: "localModels.phase.downloadingDependency",
  downloading_package: "localModels.phase.downloadingPackage",
  merging_adapter: "localModels.phase.mergingAdapter",
  finalizing_download: "localModels.phase.finalizingDownload",
  launching_process: "localModels.phase.launchingProcess",
  waiting_service: "localModels.phase.waitingService",
  checking_service: "localModels.phase.checkingService",
  registering_model: "localModels.phase.registeringModel",
};

const milestoneKeys: Record<string, MessageKey> = {
  waiting_runtime: "localModels.milestone.waitingRuntime",
  creating_environment: "localModels.milestone.checkingEnvironment",
  checking_environment: "localModels.milestone.checkingEnvironment",
  downloading_package: "localModels.milestone.downloadingPackage",
  package_downloaded: "localModels.milestone.packageDownloaded",
  extracting_environment: "localModels.milestone.extractingEnvironment",
  environment_extracted: "localModels.milestone.environmentExtracted",
  installing_dependencies: "localModels.milestone.installingDependencies",
  dependencies_installed: "localModels.milestone.dependenciesInstalled",
  environment_ready: "localModels.milestone.environmentReady",
  resolving_files: "localModels.milestone.resolvingFiles",
  downloading_weights: "localModels.milestone.downloadingWeights",
  downloading_dependency: "localModels.milestone.downloadingDependency",
  weights_ready: "localModels.milestone.weightsReady",
  merging_adapter: "localModels.milestone.mergingAdapter",
  finalizing_download: "localModels.milestone.finalizingDownload",
  installation_complete: "localModels.milestone.installationComplete",
  launching_process: "localModels.milestone.launchingProcess",
  process_launched: "localModels.milestone.processLaunched",
  service_ready: "localModels.milestone.serviceReady",
  waiting_service: "localModels.milestone.waitingService",
  checking_service: "localModels.milestone.checkingService",
  registering_model: "localModels.milestone.registeringModel",
  model_registered: "localModels.milestone.modelRegistered",
};

export function LocalDeploymentProgress({
  deployment,
  compact = false,
}: {
  deployment: LocalDeployment;
  compact?: boolean;
}) {
  const t = useT();
  if (!deploymentBusy(deployment.state)) return null;
  const metrics = localProgressMetrics(deployment);
  const phase = deployment.progress?.phase;
  const milestone = deployment.progress?.milestone;
  const recent: MessageKey | undefined =
    (milestone
      ? milestoneKeys[milestone] ?? phaseKeys[milestone]
      : undefined) ??
    (phase ? phaseKeys[phase] : undefined) ??
    localStateKey(deployment);
  const { sourceHost, fileHost } = deployment.progress ?? {};
  const merging = phase === "merging_adapter";
  const download = deployment.state === "downloading" && !merging;
  const fallback = metrics.completed === null ? deployment.progress?.percent : undefined;
  const completed = merging ? deployment.progress?.completed : fallback ?? metrics.completed;
  const total = merging ? deployment.progress?.total : fallback != null ? 100 : metrics.total;
  const measured = (download || merging) && completed != null && total != null && total > 0;
  const transferMilestone = milestone === "downloading_weights" || milestone === "downloading_dependency";
  const recentProgress = transferMilestone && metrics.completed !== null
    ? t(metrics.total !== null && metrics.percent !== null
        ? "localModels.recentDownloaded"
        : "localModels.recentDownloadedBytes", {
        completed: formatTransferBytes(metrics.completed),
        total: metrics.total !== null ? formatTransferBytes(metrics.total) : "",
        percent: metrics.percent ?? 0,
      })
    : recent ? t(recent) : null;
  const scope = phase === "downloading_package" ? t("localModels.stage.file")
    : phase === "downloading_weights" && deployment.progress?.step === "weights"
      ? t("localModels.stage.allWeights") : null;
  return (
    <div
      className="cw-local-operation"
      aria-label={t("localModels.deploymentProgress")}
    >
      <div className="cw-local-operation-phase">
        <span role="status">
          {t((phase && phaseKeys[phase]) || localStateKey(deployment))}
        </span>
        {metrics.elapsed !== null && (
          <small>{t("localModels.phaseElapsed", { time: metrics.elapsed })}</small>
        )}
        {merging && completed != null && total != null && (
          <strong>{completed} / {total}</strong>
        )}
        {download && (metrics.percent ?? fallback) != null && (
          <strong>{scope && `${scope} `}{metrics.percent ?? fallback}%</strong>
        )}
      </div>
      {recentProgress && (
        <small className="cw-local-recent" role="status" aria-live="polite" aria-atomic="true">
          {t("localModels.recentProgress", { progress: recentProgress })}
        </small>
      )}
      <div
        className="cw-local-wave"
        aria-hidden={measured || undefined}
        role={measured ? undefined : "progressbar"}
        aria-label={measured ? undefined : t("localModels.deploymentProgress")}
      />
      {measured && (
        <progress
          aria-label={scope ?? t(merging ? "localModels.phase.mergingAdapter" : "localModels.downloadProgress")}
          max={total}
          value={completed}
        />
      )}
      {download && fallback == null && (
        <div className="cw-local-transfer">
          <span>
            {metrics.completed === null
              ? t("localModels.waitingTransfer")
              : metrics.total === null
                ? formatTransferBytes(metrics.completed)
                : `${formatTransferBytes(metrics.completed)} / ${formatTransferBytes(metrics.total)}`}
          </span>
          <span>
            {t("localModels.downloadSpeed", {
              speed:
                metrics.speed === null
                  ? t("localModels.measuringSpeed")
                  : `${formatTransferBytes(metrics.speed)}/s`,
            })}
          </span>
        </div>
      )}
      {(phase === "downloading_dependency" || (!compact && phase === "downloading_package")) && deployment.progress?.artifact && (
        <small className="cw-local-operation-artifact">
          {deployment.progress.artifact}
        </small>
      )}
      {!compact && sourceHost && (
        <small className="cw-local-operation-artifact">
          {t("localModels.downloadSource", { host: sourceHost })}
        </small>
      )}
      {!compact && fileHost && fileHost !== sourceHost && (
        <small className="cw-local-operation-artifact">
          {t("localModels.fileHost", { host: fileHost })}
        </small>
      )}
      {metrics.stalled && (
        <p className="cw-local-stall" role="status">
          {t("localModels.stallHint", {
            time: metrics.sinceProgress ?? metrics.elapsed ?? "",
          })}
        </p>
      )}
    </div>
  );
}
