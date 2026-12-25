import type { LocalDeployment } from "../../backend/localModels.ts";
import type { MessageKey } from "../../i18n/types.ts";

export const localModelErrorKeys: Record<string, MessageKey> = {
  local_moss_cuda: "localModels.error.cuda",
  local_model_platform: "localModels.error.platform",
  local_runtime_in_use: "localModels.error.runtimeInUse",
  local_model_busy: "localModels.error.busy",
  local_framework_busy: "localModels.error.frameworkBusy",
  local_model_disk: "localModels.error.disk",
  local_model_runtime: "localModels.error.runtime",
  local_model_download: "localModels.error.download",
  local_model_integrity: "localModels.error.integrity",
  local_model_register: "localModels.error.register",
  local_cuda_memory: "localModels.cuda.memory",
  local_cuda_probe: "localModels.cuda.probe",
  local_cuda_weights: "localModels.cuda.weights",
  local_model_state: "localModels.error.state",
  local_model_start: "localModels.error.start",
};

export function localModelActionLabelKey(
  deployment: Pick<LocalDeployment, "state" | "installed"> | null | undefined,
): MessageKey {
  if (deployment?.state === "failed") return "localLogs.retry";
  if (deployment?.installed) return "localModels.start";
  return deployment ? "localModels.resume" : "localModels.setUp";
}
