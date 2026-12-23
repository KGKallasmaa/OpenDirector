import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, json, request } from "./api.ts";
import {
  compareLocalDeployments,
  localDeploymentBaseline,
  localSubmissionAtBaseline,
  localSubmissionSettled,
  mergeLocalDeployment,
  type LocalDeploymentBaseline,
} from "./localModelProgress.ts";

export type LocalAction = "deploy" | "start" | "stop" | "restart" | "remove";
export type DeploymentState =
  | "preparing"
  | "downloading"
  | "starting"
  | "running"
  | "ready"
  | "stopping"
  | "stopped"
  | "failed";
export interface LocalRecipe {
  id: string;
  name: string;
  modelId: string;
  kind: "image" | "audio" | "video";
  operation: "image" | "tts" | "asr" | "music" | "video";
  downloadBytes: number | null;
  experimental: boolean;
  referenceAudio: boolean;
}
export interface LibraryModel {
  modelId: string;
  name: string;
  kind: LocalRecipe["kind"];
  recipes: {
    id: string;
    acceleration?: "available" | "missing";
    adapterBytes?: number;
    memoryProfile?: "bf16" | "int8" | "int8-lowvram";
    capabilities: string[];
    actions: LocalAction[];
    engine: string;
    setup: string;
    requirement: string;
    dependencies: string[];
    backend: string;
    license: string | null;
    platformSupported: boolean;
    experimental: boolean;
    referenceAudio: boolean;
    downloadBytes: number | null;
  }[];
}
export interface LocalDeployment {
  accelerated?: boolean | null;
  id: string;
  recipeId: string;
  configId: string | null;
  state: DeploymentState;
  errorCode: string | null;
  installed: boolean;
  revision: string | null;
  attempt?: number;
  statusRevision?: number;
  totalBytes: number | null;
  progress: {
    step?: string;
    percent?: number;
    phase?: string;
    phaseStartedAt?: number;
    artifact?: string;
    sourceHost?: string;
    fileHost?: string;
    completedBytes?: number;
    totalBytes?: number;
    bytesPerSecond?: number | null;
    sampledAt?: number;
    completed?: number;
    total?: number;
    unit?: string;
  } | null;
}
interface DeviceMemory {
  gpuName: string | null;
  totalBytes: number;
  usedBytes: number | null;
}

export function useDeviceMemory(enabled: boolean) {
  const [memory, setMemory] = useState<DeviceMemory | null>(null);
  useEffect(() => {
    if (!enabled) return;
    let timer: ReturnType<typeof setTimeout>;
    let pending: AbortController | undefined;
    async function sample() {
      const controller = new AbortController();
      pending = controller;
      const signal = controller.signal;
      const next = await request<DeviceMemory | null>("/local-models/memory", {
        signal: AbortSignal.any([signal, AbortSignal.timeout(8000)]),
        cache: "no-store",
      }).catch(() => null);
      if (signal.aborted) return;
      setMemory(previous => next ?? (previous && { ...previous, usedBytes: null }));
      timer = setTimeout(sample, 3000);
    }
    function stop() {
      clearTimeout(timer);
      pending?.abort();
    }
    function sync() {
      stop();
      if (!document.hidden) void sample();
    }
    sync();
    document.addEventListener("visibilitychange", sync);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);
  return memory;
}

export interface LocalModelsSnapshot {
  revision: number;
  catalogRevision: number;
  device: {
    supported: boolean;
    platform: string;
    arch: string;
    memoryBytes: number | null;
    gpuName?: string;
    vramBytes?: number;
    runtimeFreeBytes: number;
    weightsFreeBytes: number;
  };
  directory: string;
  modelCacheDirectory: string;
  runtime: { id: string; state: string; shared: boolean };
  library?: LibraryModel[];
  directories?: Record<
    string,
    { weights: string; runtime: string; logs: string }
  >;
  recipes: LocalRecipe[];
  deployments: LocalDeployment[];
}
export function deploymentBusy(state: DeploymentState) {
  return ["preparing", "downloading", "starting", "stopping"].includes(state);
}

export type LocalSubmissionState = "submitting" | "accepted" | "reconciling";

export interface LocalSubmission {
  operationId: string;
  action: LocalAction;
  state: LocalSubmissionState;
  baseline?: LocalDeploymentBaseline;
  receipt?: LocalDeployment;
  reconcileDeadline?: number;
  reconcileError?: string;
  releaseOnBaseline?: boolean;
}

const reconciliationTimeoutMs = 8000;

function receiptDeployment(value: unknown): LocalDeployment | null {
  if (!value || typeof value !== "object") return null;
  const candidate =
    "deployment" in value
      ? (value as { deployment?: unknown }).deployment
      : value;
  if (!candidate || typeof candidate !== "object") return null;
  const record = candidate as Partial<LocalDeployment>;
  return typeof record.id === "string" &&
    typeof record.recipeId === "string" &&
    typeof record.state === "string"
    ? (record as LocalDeployment)
    : null;
}

export function useLocalModels(onCatalogChanged: () => Promise<void>) {
  const [snapshot, setSnapshot] = useState<LocalModelsSnapshot | null>(null);
  const [error, setError] = useState("");
  const [submitting, setSubmitting] = useState<Record<string, LocalSubmission>>({});
  const current = useRef<LocalModelsSnapshot | null>(null);
  const submissions = useRef<Record<string, LocalSubmission>>({});
  const receipts = useRef<Record<string, LocalDeployment>>({});
  const operationSerial = useRef(0);
  const changed = useRef(onCatalogChanged);
  changed.current = onCatalogChanged;
  const alive = useRef(true);
  const requestId = useRef(0);
  const libraryOpen = useRef(false);
  const updateSubmission = useCallback(
    (recipe: string | undefined, value: LocalSubmission | null) => {
      if (!recipe) return;
      const next = { ...submissions.current };
      if (value) next[recipe] = value;
      else delete next[recipe];
      submissions.current = next;
      if (alive.current) setSubmitting(next);
    },
    [],
  );
  const expireReconciling = useCallback((): {
    expired: boolean;
    message: string;
  } => {
    const now = Date.now();
    const updated = { ...submissions.current };
    let expired = false;
    let message = "";
    for (const [recipe, submission] of Object.entries(updated)) {
      if (
        submission.state === "reconciling" &&
        submission.reconcileDeadline !== undefined &&
        now >= submission.reconcileDeadline
      ) {
        if (!message && submission.reconcileError)
          message = submission.reconcileError;
        delete updated[recipe];
        expired = true;
      }
    }
    if (!expired) return { expired: false, message: "" };
    submissions.current = updated;
    if (alive.current) setSubmitting(updated);
    return { expired: true, message };
  }, []);
  const load = useCallback(async (): Promise<LocalModelsSnapshot | null> => {
    const serial = ++requestId.current;
    let next: LocalModelsSnapshot;
    try {
      next = await request<LocalModelsSnapshot>(
        libraryOpen.current ? "/local-models?library=true" : "/local-models",
      );
    } catch (failure) {
      if (alive.current && serial === requestId.current) {
        const expired = expireReconciling();
        if (expired.expired) {
          setError(expired.message || errorMessage(failure));
        } else {
          const reconciling = Object.values(submissions.current).find(
            (submission) =>
              submission.state === "reconciling" && submission.reconcileError,
          );
          setError(
            reconciling?.reconcileError || errorMessage(failure),
          );
        }
      }
      return null;
    }
    if (!alive.current || serial !== requestId.current) return null;
    const previous = current.current;
    const byRecipe = new Map(
      next.deployments.map((item) => [item.recipeId, item] as const),
    );
    if (previous) {
      for (const existing of previous.deployments) {
        const candidate = byRecipe.get(existing.recipeId);
        if (
          candidate &&
          compareLocalDeployments(candidate, existing) === "stale"
        )
          byRecipe.set(existing.recipeId, existing);
      }
    }
    for (const [recipe, receipt] of Object.entries(receipts.current)) {
      const existing = byRecipe.get(recipe);
      if (!existing) byRecipe.set(recipe, receipt);
      else if (compareLocalDeployments(receipt, existing) === "newer")
        byRecipe.set(recipe, receipt);
    }
    const deployments = next.deployments.map(
      (item) => byRecipe.get(item.recipeId) ?? item,
    );
    for (const [recipe, deployment] of byRecipe) {
      if (!next.deployments.some((item) => item.recipeId === recipe))
        deployments.push(deployment);
    }
    const applied =
      deployments.length === next.deployments.length &&
      deployments.every((item, index) => item === next.deployments[index])
        ? next
        : { ...next, deployments };
    const resolved: string[] = [];
    const expired: string[] = [];
    const now = Date.now();
    for (const [recipe, submission] of Object.entries(submissions.current)) {
      const deployment = applied.deployments.find(
        (item) => item.recipeId === recipe,
      );
      if (localSubmissionSettled(deployment, submission)) {
        resolved.push(recipe);
        continue;
      }
      if (
        submission.state === "reconciling" &&
        ((submission.releaseOnBaseline &&
          localSubmissionAtBaseline(deployment, submission)) ||
          (submission.reconcileDeadline !== undefined &&
            now >= submission.reconcileDeadline))
      )
        expired.push(recipe);
    }
    const expiredMessage =
      expired
        .map((recipe) => submissions.current[recipe]?.reconcileError)
        .find(Boolean) ?? "";
    const updatedReceipts = { ...receipts.current };
    for (const [recipe, receipt] of Object.entries(updatedReceipts)) {
      const snapshotDeployment = next.deployments.find(
        (item) => item.recipeId === recipe,
      );
      if (
        snapshotDeployment &&
        compareLocalDeployments(snapshotDeployment, receipt) !== "stale"
      )
        delete updatedReceipts[recipe];
    }
    for (const recipe of resolved) {
      const submission = submissions.current[recipe];
      if (submission?.action === "remove") delete updatedReceipts[recipe];
    }
    receipts.current = updatedReceipts;
    current.current = applied;
    setSnapshot(applied);
    if (resolved.length || expired.length) {
      const updated = { ...submissions.current };
      for (const recipe of [...resolved, ...expired]) delete updated[recipe];
      submissions.current = updated;
      setSubmitting(updated);
    }
    const reconcilingError =
      expiredMessage ||
      Object.values(submissions.current).find(
        (submission) =>
          submission.state === "reconciling" && submission.reconcileError,
      )?.reconcileError ||
      "";
    setError(reconcilingError);
    if (previous && applied.catalogRevision !== previous.catalogRevision) {
      try {
        await changed.current();
      } catch (failure) {
        if (alive.current) setError(errorMessage(failure));
      }
    }
    return applied;
  }, []);
  const refresh = useCallback(async () => {
    await load();
  }, [load]);
  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;
    const poll = async () => {
      await refresh();
      if (!disposed)
        timer = setTimeout(
          poll,
          current.current?.deployments.some((item) =>
            deploymentBusy(item.state),
          ) ||
          Object.keys(submissions.current).length ||
          Object.keys(receipts.current).length
            ? 1000
            : 5000,
        );
    };
    void poll();
    return () => {
      disposed = true;
      alive.current = false;
      requestId.current++;
      clearTimeout(timer);
    };
  }, [refresh]);
  const watchLibrary = useCallback(() => {
    libraryOpen.current = true;
    void refresh();
    return () => {
      libraryOpen.current = false;
    };
  }, [refresh]);
  const act = async (
    path: string,
    options: RequestInit,
    action: LocalAction,
    knownRecipe?: string,
  ) => {
    if (knownRecipe && submissions.current[knownRecipe]) return;
    const operationId = String(++operationSerial.current);
    let trackedRecipe = knownRecipe;
    const previousSnapshot = current.current;
    const previous = knownRecipe
      ? previousSnapshot?.deployments.find(
          (item) => item.recipeId === knownRecipe,
        )
      : undefined;
    if (knownRecipe)
      updateSubmission(knownRecipe, {
        operationId,
        action,
        state: "submitting",
        baseline: localDeploymentBaseline(previous),
      });
    try {
      setError("");
      const receipt = await request<unknown>(path, options);
      const deployment = receiptDeployment(receipt);
      const recipe = deployment?.recipeId ?? knownRecipe;
      trackedRecipe = recipe;
      if (deployment) {
        const existing = current.current?.deployments.find(
          (item) => item.recipeId === deployment.recipeId,
        );
        if (
          !existing ||
          compareLocalDeployments(deployment, existing) !== "stale"
        ) {
          requestId.current++;
          receipts.current = {
            ...receipts.current,
            [deployment.recipeId]: deployment,
          };
          const merged = mergeLocalDeployment(current.current, deployment);
          if (merged && merged !== current.current) {
            current.current = merged;
            if (alive.current) {
              setSnapshot(merged);
              setError("");
            }
          }
        }
      }
      if (recipe) {
        const pending = submissions.current[recipe];
        if (pending?.operationId === operationId)
          updateSubmission(recipe, {
            ...pending,
            state: "accepted",
            ...(deployment ? { receipt: deployment } : {}),
          });
      }
      if (knownRecipe && knownRecipe !== recipe) {
        const known = submissions.current[knownRecipe];
        if (known?.operationId === operationId)
          updateSubmission(knownRecipe, null);
      }
      await load();
    } catch (failure) {
      const recipe = trackedRecipe;
      if (!recipe) {
        if (alive.current) setError(errorMessage(failure));
        throw failure;
      }
      const pending = submissions.current[recipe];
      if (pending?.operationId !== operationId) return;
      const status = failure instanceof ApiError ? failure.status : null;
      const rejected =
        status !== null && status >= 400 && status < 500 && status !== 408;
      const serverError = status !== null && status >= 500;
      const failureMessage = errorMessage(failure);
      updateSubmission(recipe, {
        ...pending,
        state: "reconciling",
        reconcileDeadline: Date.now() + reconciliationTimeoutMs,
        reconcileError: failureMessage,
        releaseOnBaseline: serverError,
      });
      if (alive.current) setError(failureMessage);
      const refreshed = await load();
      const remaining = submissions.current[recipe];
      if (remaining?.operationId === operationId) {
        if (rejected) {
          updateSubmission(recipe, null);
          if (alive.current) setError(failureMessage);
          throw failure;
        }
        return;
      }
      const deployment = current.current?.deployments.find(
        (item) => item.recipeId === recipe,
      );
      if (
        refreshed &&
        deployment &&
        localSubmissionSettled(deployment, pending)
      )
        return;
      if (!submissions.current[recipe]) return;
      throw failure;
    }
    try {
      await changed.current();
    } catch (failure) {
      if (alive.current) setError(errorMessage(failure));
    }
  };
  return {
    snapshot,
    watchLibrary,
    execute: (
      recipe: string,
      action: LocalAction,
      deploymentId?: string,
      accelerated?: boolean,
    ) =>
      act(
        "/local-models/recipes/" + encodeURIComponent(recipe) + "/actions",
        json("POST", { action, deploymentId, accelerated }),
        action,
        recipe,
      ),
    error,
    refresh,
    submitting,
    start: (id: string) => {
      const recipe = current.current?.deployments.find(
        (item) => item.id === id,
      )?.recipeId;
      return act(`/local-models/${id}/start`, { method: "POST" }, "start", recipe);
    },
  };
}

export type LocalModelsClient = ReturnType<typeof useLocalModels>;

export interface CachedWeight {
  modelId: string;
  revision: string;
  bytes: number;
  complete: boolean;
  inUse: boolean;
  cleanupAvailable: boolean;
  recipeIds: string[];
  path: string;
}

export function cachedWeights() {
  return request<CachedWeight[]>("/local-models/weights");
}

export function deleteWeights({ modelId, revision }: CachedWeight) {
  return request<void>(
    "/local-models/weights/remove",
    json("POST", { modelId, revision, confirm: true }),
  );
}

interface SpaceVolume {
  volume: string;
  runtimeBytes: number;
  weightsBytes: number;
  freeBytes: number;
  requiredBytes: number;
  deficitBytes: number;
}

export function useInstallationSpace(id: string | undefined, accelerated: boolean) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; rows: SpaceVolume[] | null }>();
  const key = id ? [id, accelerated, revision].join(":") : "";
  useEffect(() => {
    if (!id) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void request<SpaceVolume[]>(`/local-models/recipes/${encodeURIComponent(id)}/space?accelerated=${accelerated}`, {
      signal, cache: "no-store",
    }).catch(() => null).then(rows => {
      if (!signal.aborted) setResult({ key, rows });
    });
    return () => controller.abort();
  }, [key, id, accelerated]);
  const rows = result?.key === key ? result.rows : undefined;
  return {
    rows,
    blocked: Boolean(id && (!rows || rows.some(row => row.deficitBytes > 0))),
    recheck: () => setRevision(value => value + 1),
  };
}
