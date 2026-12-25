import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError, errorMessage, json, request } from "./api.ts";
import type { LocalH3SpacePlan } from "./localH3.ts";
import {
  compareLocalDeployments,
  localDeploymentBaseline,
  localSubmissionAtBaseline,
  localSubmissionDeadlineOutcome,
  localSubmissionObservedProgress,
  localSubmissionSettled,
  localSubmissionSnapshotOutcome,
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
export interface LocalFramework {
  id: string;
  engine: string;
  backend: string;
  name: string;
  version?: string | null;
  requirement: string;
  supported: boolean;
  installed: boolean;
  installing: boolean;
  state: string;
  progress?: LocalDeployment["progress"];
  error?: string | null;
  directory?: string | null;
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
    os?: string;
    memoryBytes: number | null;
    gpuName?: string;
    vramBytes?: number;
    runtimeFreeBytes: number;
    weightsFreeBytes: number;
  };
  directory: string;
  modelCacheDirectory: string;
  runtime: {
    id: string;
    state: string;
    shared: boolean;
    progress?: LocalDeployment["progress"];
    error?: string | null;
    directory?: string | null;
  };
  library?: LibraryModel[];
  directories?: Record<
    string,
    { weights: string; runtime: string; logs: string }
  >;
  recipes: LocalRecipe[];
  deployments: LocalDeployment[];
  frameworks?: LocalFramework[];
}
export function deploymentBusy(state: DeploymentState) {
  return ["preparing", "downloading", "starting", "stopping"].includes(state);
}

export type LocalSubmissionState =
  | "submitting"
  | "accepted"
  | "reconciling"
  | "unknown";

export interface LocalSubmission {
  operationId: string;
  action: LocalAction;
  state: LocalSubmissionState;
  baseline?: LocalDeploymentBaseline;
  receipt?: LocalDeployment;
  reconcileDeadline?: number;
  reconcileError?: string;
  releaseOnBaseline?: boolean;
  requestPending?: boolean;
}

const reconciliationTimeoutMs = 8000;
const readTimeoutMs = 10000;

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
  const notices = useRef<Record<string, string>>({});
  const operationSerial = useRef(0);
  const changed = useRef(onCatalogChanged);
  changed.current = onCatalogChanged;
  const alive = useRef(true);
  const requestId = useRef(0);
  const loadController = useRef<AbortController | null>(null);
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
  const expireSubmissions = useCallback((): string => {
    const now = Date.now();
    const updated = { ...submissions.current };
    let changed = false;
    let message = "";
    for (const [recipe, submission] of Object.entries(updated)) {
      const deployment = current.current?.deployments.find(
        (item) => item.recipeId === recipe,
      );
      if (
        localSubmissionDeadlineOutcome(deployment, submission, now) === "unknown"
      ) {
        updated[recipe] = { ...submission, state: "unknown" };
        changed = true;
        if (!message && submission.reconcileError)
          message = submission.reconcileError;
      }
    }
    if (!changed) return message;
    submissions.current = updated;
    if (alive.current) setSubmitting(updated);
    return message;
  }, []);
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const arm = () => {
      if (!alive.current) return;
      const now = Date.now();
      let next: number | undefined;
      for (const [recipe, submission] of Object.entries(submissions.current)) {
        if (
          submission.state === "unknown" ||
          submission.reconcileDeadline === undefined
        )
          continue;
        const deployment = current.current?.deployments.find(
          (item) => item.recipeId === recipe,
        );
        if (
          localSubmissionDeadlineOutcome(deployment, submission, now) ===
          "unknown"
        ) {
          expireSubmissions();
          return;
        }
        if (submission.reconcileDeadline > now)
          next =
            next === undefined
              ? submission.reconcileDeadline
              : Math.min(next, submission.reconcileDeadline);
      }
      if (next === undefined) return;
      timer = setTimeout(arm, next - now);
    };
    arm();
    return () => {
      if (timer !== undefined) clearTimeout(timer);
    };
  }, [expireSubmissions, submitting]);
  const load = useCallback(async (
    reconcileRecipe?: string,
  ): Promise<LocalModelsSnapshot | null> => {
    const serial = ++requestId.current;
    loadController.current?.abort();
    const controller = new AbortController();
    loadController.current = controller;
    const timeout = setTimeout(() => controller.abort(), readTimeoutMs);
    let next: LocalModelsSnapshot;
    try {
      next = await request<LocalModelsSnapshot>(
        libraryOpen.current ? "/local-models?library=true" : "/local-models",
        { signal: controller.signal },
      );
    } catch (failure) {
      clearTimeout(timeout);
      if (loadController.current === controller)
        loadController.current = null;
      if (alive.current && serial === requestId.current) {
        const expiredMessage = expireSubmissions();
        const pendingError =
          Object.values(submissions.current).find(
            (submission) =>
              (submission.state === "reconciling" ||
                submission.state === "unknown") &&
              submission.reconcileError,
          )?.reconcileError || "";
        const noticeError =
          Object.values(notices.current).find(Boolean) || "";
        setError(
          expiredMessage ||
            pendingError ||
            noticeError ||
            (controller.signal.aborted ? "" : errorMessage(failure)),
        );
      }
      return null;
    }
    clearTimeout(timeout);
    if (loadController.current === controller) loadController.current = null;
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
    const released: string[] = [];
    const updatedSubmissions = { ...submissions.current };
    let submissionsChanged = false;
    const now = Date.now();
    for (const [recipe, submission] of Object.entries(submissions.current)) {
      const deployment = applied.deployments.find(
        (item) => item.recipeId === recipe,
      );
      const outcome = localSubmissionSnapshotOutcome(deployment, submission, {
        now,
        manual: reconcileRecipe === recipe,
      });
      if (outcome === "settled") {
        resolved.push(recipe);
        delete updatedSubmissions[recipe];
        delete notices.current[recipe];
        submissionsChanged = true;
      } else if (outcome === "release") {
        released.push(recipe);
        delete updatedSubmissions[recipe];
        if (submission.reconcileError)
          notices.current[recipe] = submission.reconcileError;
        submissionsChanged = true;
      } else if (outcome === "unknown") {
        updatedSubmissions[recipe] = { ...submission, state: "unknown" };
        submissionsChanged = true;
      } else if (outcome === "reconcile") {
        updatedSubmissions[recipe] = {
          ...submission,
          state: "reconciling",
        };
        submissionsChanged = true;
      }
    }
    const releasedMessage =
      released
        .map((recipe) => submissions.current[recipe]?.reconcileError)
        .find(Boolean) || "";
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
    if (submissionsChanged) {
      submissions.current = updatedSubmissions;
      if (alive.current) setSubmitting(updatedSubmissions);
    }
    const pendingError =
      Object.values(submissions.current).find(
        (submission) =>
          (submission.state === "reconciling" ||
            submission.state === "unknown") &&
          submission.reconcileError,
      )?.reconcileError || "";
    const noticeError = Object.values(notices.current).find(Boolean) || "";
    setError(releasedMessage || pendingError || noticeError);
    if (previous && applied.catalogRevision !== previous.catalogRevision) {
      try {
        await changed.current();
      } catch (failure) {
        if (alive.current) setError(errorMessage(failure));
      }
    }
    return applied;
  }, [expireSubmissions]);
  const refresh = useCallback(async () => {
    notices.current = {};
    await load();
  }, [load]);
  const reconcile = useCallback(async (recipe: string) => {
    delete notices.current[recipe];
    await load(recipe);
  }, [load]);
  useEffect(() => {
    alive.current = true;
    let timer: ReturnType<typeof setTimeout>;
    let disposed = false;
    const poll = async () => {
      if (!loadController.current) await load();
      if (!disposed)
        timer = setTimeout(
          poll,
          current.current?.deployments.some((item) =>
            deploymentBusy(item.state),
          ) ||
          Object.keys(submissions.current).length ||
          Object.keys(receipts.current).length ||
          current.current?.frameworks?.some((item) => item.installing)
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
      loadController.current?.abort();
      loadController.current = null;
    };
  }, [load]);
  const watchLibrary = useCallback(() => {
    libraryOpen.current = true;
    void load();
    return () => {
      libraryOpen.current = false;
    };
  }, [load]);
  const act = async (
    path: string,
    options: RequestInit,
    action?: LocalAction,
    knownRecipe?: string,
  ) => {
    if (knownRecipe && action && submissions.current[knownRecipe]) return;
    const operationId = String(++operationSerial.current);
    let trackedRecipe = knownRecipe;
    const previousSnapshot = current.current;
    const previous = knownRecipe
      ? previousSnapshot?.deployments.find(
          (item) => item.recipeId === knownRecipe,
        )
      : undefined;
    if (knownRecipe && action) {
      delete notices.current[knownRecipe];
      updateSubmission(knownRecipe, {
        operationId,
        action,
        state: "submitting",
        baseline: localDeploymentBaseline(previous),
        reconcileDeadline: Date.now() + reconciliationTimeoutMs,
        requestPending: true,
      });
    }
    try {
      setError("");
      const receipt = await request<unknown>(path, options);
      const deployment = receiptDeployment(receipt);
      const recipe = deployment?.recipeId ?? knownRecipe;
      trackedRecipe = recipe;
      const pending = recipe ? submissions.current[recipe] : undefined;
      if (pending && pending.operationId !== operationId) return;
      let acceptedDeployment: LocalDeployment | null = null;
      if (deployment) {
        const existing = current.current?.deployments.find(
          (item) => item.recipeId === deployment.recipeId,
        );
        if (
          !existing ||
          compareLocalDeployments(deployment, existing) !== "stale"
        ) {
          acceptedDeployment = deployment;
          requestId.current++;
          loadController.current?.abort();
          loadController.current = null;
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
      if (recipe && pending && pending.operationId === operationId) {
        const settled =
          acceptedDeployment !== null &&
          localSubmissionSettled(acceptedDeployment, pending);
        const observed =
          acceptedDeployment !== null &&
          localSubmissionObservedProgress(acceptedDeployment, pending);
        if (pending.state === "unknown") {
          if (settled) {
            updateSubmission(recipe, null);
            delete notices.current[recipe];
          } else if (observed) {
            updateSubmission(recipe, {
              ...pending,
              state: "accepted",
              receipt: acceptedDeployment ?? pending.receipt,
              requestPending: false,
            });
          } else {
            updateSubmission(recipe, {
              ...pending,
              requestPending: false,
            });
          }
        } else if (settled) {
          updateSubmission(recipe, null);
          delete notices.current[recipe];
        } else {
          updateSubmission(recipe, {
            ...pending,
            state: "accepted",
            requestPending: false,
            ...(acceptedDeployment ? { receipt: acceptedDeployment } : {}),
          });
        }
      }
      if (action && knownRecipe && knownRecipe !== recipe) {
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
      if (pending.state === "unknown") {
        const preserved = pending.reconcileError || failureMessage;
        updateSubmission(recipe, {
          ...pending,
          reconcileError: preserved,
          releaseOnBaseline: pending.releaseOnBaseline || serverError,
          requestPending: false,
        });
        if (alive.current) setError(preserved);
        return;
      }
      const deadline =
        pending.reconcileDeadline ?? Date.now() + reconciliationTimeoutMs;
      if (!rejected) {
        const deployment = current.current?.deployments.find(
          (item) => item.recipeId === recipe,
        );
        if (
          localSubmissionDeadlineOutcome(
            deployment,
            { ...pending, reconcileDeadline: deadline },
            Date.now(),
          ) === "unknown"
        ) {
          updateSubmission(recipe, {
            ...pending,
            state: "unknown",
            reconcileDeadline: deadline,
            reconcileError: failureMessage,
            releaseOnBaseline: serverError,
            requestPending: false,
          });
          if (alive.current) setError(failureMessage);
          return;
        }
      }
      updateSubmission(recipe, {
        ...pending,
        state: "reconciling",
        reconcileDeadline: deadline,
        reconcileError: failureMessage,
        releaseOnBaseline: serverError,
        requestPending: false,
      });
      if (alive.current) setError(failureMessage);
      const refreshed = await load();
      const remaining = submissions.current[recipe];
      if (remaining?.operationId === operationId) {
        if (rejected && remaining.state !== "unknown") {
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
    reconcile,
    submitting,
    start: (id: string) => {
      const recipe = current.current?.deployments.find(
        (item) => item.id === id,
      )?.recipeId;
      return act(`/local-models/${id}/start`, { method: "POST" }, "start", recipe);
    },
    installFramework: (id: string) =>
      act(`/local-models/frameworks/${encodeURIComponent(id)}/install`, {
        method: "POST",
      }),
    removeFramework: (id: string) =>
      act(`/local-models/frameworks/${encodeURIComponent(id)}/remove`, {
        method: "POST",
      }),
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

export function useInstallationSpace(id: string | undefined, accelerated: boolean) {
  const [revision, setRevision] = useState(0);
  const [result, setResult] = useState<{ key: string; plan: LocalH3SpacePlan | null }>();
  const key = id ? [id, accelerated, revision].join(":") : "";
  useEffect(() => {
    if (!id) {
      setResult(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    void request<LocalH3SpacePlan>(`/local-models/recipes/${encodeURIComponent(id)}/space?accelerated=${accelerated}`, {
      signal, cache: "no-store",
    }).catch(() => null).then(plan => {
      if (!signal.aborted) setResult({ key, plan });
    });
    return () => controller.abort();
  }, [key, id, accelerated]);
  const plan = result?.key === key ? result.plan : undefined;
  return {
    plan,
    blocked: Boolean(id && (!plan || !plan.ok)),
    recheck: () => setRevision(value => value + 1),
  };
}
