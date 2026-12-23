import { useCallback, useEffect, useRef, useState } from "react";
import { errorMessage, json, request } from "./api.ts";
import {
  localSubmissionSettled,
  mergeLocalDeployment,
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

export type LocalSubmissionState = "submitting" | "accepted";

export interface LocalSubmission {
  action: LocalAction;
  state: LocalSubmissionState;
  previousState?: DeploymentState;
  previousErrorCode?: string | null;
  previousRevision?: number;
  receipt?: LocalDeployment;
}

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
  const load = useCallback(async (): Promise<LocalModelsSnapshot | null> => {
    const serial = ++requestId.current;
    let next: LocalModelsSnapshot;
    try {
      next = await request<LocalModelsSnapshot>(
        libraryOpen.current ? "/local-models?library=true" : "/local-models",
      );
    } catch (failure) {
      if (alive.current && serial === requestId.current)
        setError(errorMessage(failure));
      return null;
    }
    if (!alive.current || serial !== requestId.current) return null;
    const previous = current.current;
    const resolved: string[] = [];
    let applied = next;
    for (const [recipe, submission] of Object.entries(submissions.current)) {
      const deployment = next.deployments.find(
        (item) => item.recipeId === recipe,
      );
      if (localSubmissionSettled(deployment, submission, next.revision)) {
        resolved.push(recipe);
        const receipt = submission.receipt;
        if (
          receipt?.state === "failed" &&
          !(
            deployment?.state === "failed" &&
            deployment.id === receipt.id &&
            deployment.errorCode === receipt.errorCode
          )
        )
          applied = mergeLocalDeployment(applied, receipt) ?? applied;
      } else if (submission.receipt) {
        applied = mergeLocalDeployment(applied, submission.receipt) ?? applied;
      }
    }
    current.current = applied;
    setSnapshot(applied);
    setError("");
    if (resolved.length) {
      const updated = { ...submissions.current };
      for (const recipe of resolved) delete updated[recipe];
      submissions.current = updated;
      setSubmitting(updated);
    }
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
          ) || Object.keys(submissions.current).length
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
    let trackedRecipe = knownRecipe;
    const previousSnapshot = current.current;
    const previous = knownRecipe
      ? previousSnapshot?.deployments.find(
          (item) => item.recipeId === knownRecipe,
        )
      : undefined;
    if (knownRecipe)
      updateSubmission(knownRecipe, {
        action,
        state: "submitting",
        previousState: previous?.state,
        previousErrorCode: previous?.errorCode ?? null,
        previousRevision: previousSnapshot?.revision,
      });
    try {
      setError("");
      const receipt = await request<unknown>(path, options);
      const deployment = receiptDeployment(receipt);
      const recipe = deployment?.recipeId ?? knownRecipe;
      trackedRecipe = recipe;
      if (deployment) {
        requestId.current++;
        const merged = mergeLocalDeployment(current.current, deployment);
        if (merged) {
          current.current = merged;
          if (alive.current) {
            setSnapshot(merged);
            setError("");
          }
        }
      }
      if (recipe) {
        const pending = submissions.current[recipe];
        updateSubmission(recipe, {
          action,
          state: "accepted",
          previousState: pending?.previousState,
          previousErrorCode: pending?.previousErrorCode,
          previousRevision: pending?.previousRevision,
          ...(deployment ? { receipt: deployment } : {}),
        });
      }
      if (knownRecipe && knownRecipe !== recipe)
        updateSubmission(knownRecipe, null);
      await load();
      await changed.current();
    } catch (failure) {
      if (trackedRecipe) {
        if (submissions.current[trackedRecipe]?.state === "submitting")
          updateSubmission(trackedRecipe, null);
      }
      if (alive.current) setError(errorMessage(failure));
      throw failure;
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
