import type { CanvasDocument, CanvasNode } from "../providers/model.ts";
import type { LinkedMediaResult } from "../canvas/linkedResults.ts";
import type { MessageKey } from "../../i18n/types.ts";
import {
  copyMotion,
  defaultMotionData,
  type MotionData,
  type MotionInputData,
} from "./motionPresets.ts";
import type { MotionThinkingEffort } from "./motionGenerate.ts";
import {
  copyMotionWebDoc,
  createEmptyMotionWebDoc,
} from "./motionWebDoc.ts";
import {
  attachMotionRun,
  buildPersistableMotionData,
  detachMotionRunIfIdle,
  getMotionRunSnapshot,
  markMotionRunSaved,
  motionPersistSignature,
  motionRunKey,
  startMotionExport,
  updateMotionRun,
  type MotionExportRunEnv,
} from "./motionRunStore.ts";

export const STUDIO_RATIO_PRESETS = [
  { key: "1920x1080", label: "16:9 1080P", w: 1920, h: 1080 },
  { key: "1280x720", label: "16:9 720P", w: 1280, h: 720 },
  { key: "1080x1920", label: "9:16 1080P", w: 1080, h: 1920 },
  { key: "1080x1080", label: "1:1 1080P", w: 1080, h: 1080 },
  { key: "2560x1440", label: "16:9 2K", w: 2560, h: 1440 },
] as const;

export const MOTION_DURATION_PRESETS = [4, 6, 8, 12] as const;

export const MOTION_THINKING_OPTIONS: readonly MotionThinkingEffort[] = [
  "auto",
  "off",
  "low",
  "medium",
  "high",
];

export const MAX_MOTION_REFERENCE_IMAGES = 6;

export const MOTION_MODEL_STORAGE_KEY = "opendirector.motion.modelId.v1";
export const MOTION_THINKING_STORAGE_KEY = "opendirector.motion.thinking.v1";

export function loadSavedMotionModelId(): string {
  try {
    return (localStorage.getItem(MOTION_MODEL_STORAGE_KEY) || "").trim();
  } catch {
    return "";
  }
}

export function saveMotionModelId(id: string): void {
  try {
    localStorage.setItem(MOTION_MODEL_STORAGE_KEY, id);
  } catch {
  }
}

export function loadSavedMotionThinking(): MotionThinkingEffort {
  try {
    const raw = (localStorage.getItem(MOTION_THINKING_STORAGE_KEY) || "").trim();
    if (
      raw === "auto" ||
      raw === "off" ||
      raw === "low" ||
      raw === "medium" ||
      raw === "high"
    ) {
      return raw;
    }
  } catch {
  }
  return "auto";
}

export function saveMotionThinking(thinking: MotionThinkingEffort): void {
  try {
    localStorage.setItem(MOTION_THINKING_STORAGE_KEY, thinking);
  } catch {
  }
}

export function clampMotionDuration(nextDuration: number): number {
  if (!Number.isFinite(nextDuration)) return 6;
  return Math.max(1, Math.min(300, Math.round(nextDuration * 10) / 10));
}

export function applyMotionCanvasDimensions(
  prev: MotionData,
  width: number,
  height: number,
): MotionData {
  const safeW = Math.max(16, Math.round(width));
  const safeH = Math.max(16, Math.round(height));
  if (prev.width === safeW && prev.height === safeH) {
    if (!prev.web || (prev.web.baseWidth === safeW && prev.web.baseHeight === safeH)) {
      return prev;
    }
  }
  return {
    ...prev,
    width: safeW,
    height: safeH,
    ...(prev.web
      ? {
          web: {
            ...copyMotionWebDoc(prev.web),
            baseWidth: safeW,
            baseHeight: safeH,
          },
        }
      : {}),
  };
}

export function applyMotionDuration(prev: MotionData, nextDuration: number): MotionData {
  if (!Number.isFinite(nextDuration)) return prev;
  const clamped = clampMotionDuration(nextDuration);
  if (prev.duration === clamped) return prev;
  return { ...prev, duration: clamped };
}

export function applyMotionTransparentBackground(
  prev: MotionData,
  transparent: boolean,
): MotionData {
  const current = Boolean(prev.web?.transparentBackground);
  if (current === transparent) return prev;
  if (!prev.web) {
    if (!transparent) return prev;
    return {
      ...prev,
      web: {
        ...createEmptyMotionWebDoc(prev.width || 1920, prev.height || 1080),
        transparentBackground: true,
      },
    };
  }
  const nextWeb = copyMotionWebDoc(prev.web);
  if (transparent) {
    nextWeb.transparentBackground = true;
  } else {
    delete nextWeb.transparentBackground;
  }
  return { ...prev, web: nextWeb };
}

export function buildMotionLiveTextOverrides(
  doc: Pick<CanvasDocument, "nodes" | "edges">,
  nodeId: string,
): Record<string, { title: string; content: string }> {
  const entries: Array<[string, { title: string; content: string }]> = [];
  for (const edge of doc.edges) {
    if (
      edge.target !== nodeId ||
      edge.intent !== "assembly_input" ||
      !edge.assemblySlotId
    ) {
      continue;
    }
    const srcNode = doc.nodes.find((n) => n.id === edge.source);
    if (srcNode?.type === "text" && srcNode.data.text !== undefined) {
      entries.push([
        edge.assemblySlotId,
        { title: srcNode.data.title, content: srcNode.data.text },
      ]);
    }
  }
  return Object.fromEntries(entries);
}

export function resolveMotionConnectedInputs(
  inputs: readonly MotionInputData[] | undefined,
  liveTextOverrides?: Record<string, { title: string; content: string }>,
): MotionInputData[] {
  const raw = inputs ? [...inputs] : [];
  if (!liveTextOverrides) return raw;
  return raw.map((entry) => {
    const override = liveTextOverrides[entry.id];
    if (!override || entry.resource.kind !== "text") return entry;
    return {
      ...entry,
      resource: {
        ...entry.resource,
        title: override.title || entry.resource.title,
        text: override.content,
      },
    };
  });
}

export function buildMotionHtmlTagAttributes(options: {
  lang: string;
  exportMode?: boolean;
  transparentBackground?: boolean;
}): string {
  const parts = [`lang="${options.lang}"`];
  if (options.exportMode) parts.push('data-export-mode="true"');
  if (options.transparentBackground) parts.push('data-transparent="true"');
  return parts.join(" ");
}

export async function commitMotionComposerDraft(params: {
  projectId: string;
  nodeId: string;
  updater: (prev: MotionData) => MotionData;
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  commitNodeMotion: (
    projectId: string,
    nodeId: string,
    motion: MotionData,
    opts?: { silent?: boolean },
  ) => Promise<boolean>;
}): Promise<boolean> {
  const { projectId, nodeId, updater, t, commitNodeMotion } = params;
  const runKey = motionRunKey(projectId, nodeId);
  let previousDraft: MotionData | null = null;
  let updatedMotion: MotionData | null = null;
  updateMotionRun(runKey, (state) => {
    const nextDraft = updater(state.draft);
    if (nextDraft === state.draft) return state;
    previousDraft = copyMotion(state.draft);
    updatedMotion = buildPersistableMotionData(nextDraft, state.chatMessages);
    return {
      ...state,
      draft: nextDraft,
      actionError: null,
    };
  });
  if (!updatedMotion || !previousDraft) return true;
  const savedMotion = updatedMotion as MotionData;
  const rollbackDraft = previousDraft as MotionData;
  const optimisticSig = motionPersistSignature(savedMotion);
  const rollback = (errorMessage: string) => {
    updateMotionRun(runKey, (state) => {
      const currentSig = motionPersistSignature(
        buildPersistableMotionData(state.draft, state.chatMessages),
      );
      return {
        ...state,
        ...(currentSig === optimisticSig ? { draft: copyMotion(rollbackDraft) } : {}),
        actionError: errorMessage,
      };
    });
  };
  try {
    const ok = await commitNodeMotion(projectId, nodeId, copyMotion(savedMotion), {
      silent: true,
    });
    if (ok !== false) {
      markMotionRunSaved(runKey, optimisticSig);
      return true;
    }
    rollback(t("motion.editor.saveFailed"));
    return false;
  } catch (err) {
    const msg = err instanceof Error && err.message.trim() ? err.message : t("motion.editor.saveFailed");
    rollback(msg);
    return false;
  }
}

export async function runCanvasMotionExport(params: {
  projectId: string;
  node: CanvasNode;
  mode: "canvas" | "download";
  t: (key: MessageKey, params?: Record<string, string | number>) => string;
  commitNodeMotion: (
    projectId: string,
    nodeId: string,
    motion: MotionData,
    opts?: { silent?: boolean },
  ) => Promise<boolean>;
  publishNodeMotionResult: (
    target: { documentId: string; nodeId: string; kind: "motion" },
    result: LinkedMediaResult,
  ) => Promise<boolean>;
  onError?: (message: string) => void;
  runRenderJobFn?: MotionExportRunEnv["runRenderJobFn"];
  downloadBlobFn?: MotionExportRunEnv["downloadBlobFn"];
}): Promise<void> {
  const {
    projectId,
    node,
    mode,
    t,
    commitNodeMotion,
    publishNodeMotionResult,
    onError,
    runRenderJobFn,
    downloadBlobFn,
  } = params;
  const runKey = motionRunKey(projectId, node.id);
  const existing = getMotionRunSnapshot(projectId, node.id);
  if (
    existing &&
    (existing.generating ||
      existing.renderProgress !== null ||
      existing.queuedTurns.length > 0)
  ) {
    onError?.(t("motion.ai.generating"));
    return;
  }
  const persistedMotion = node.data.motion ? copyMotion(node.data.motion) : defaultMotionData();
  const snap =
    existing ??
    attachMotionRun({
      projectId,
      nodeId: node.id,
      persistedMotion,
      notify: true,
    });
  const savedDraft = buildPersistableMotionData(snap.draft, snap.chatMessages);
  const savedDraftSig = motionPersistSignature(savedDraft);
  const needsDownloadPersist = savedDraftSig !== snap.savedSig;
  const env: MotionExportRunEnv = {
    projectId,
    nodeTitle: node.data.title,
    t,
    persistMotion: (motion) =>
      mode === "download" && !needsDownloadPersist
        ? Promise.resolve(true)
        : commitNodeMotion(projectId, node.id, motion, { silent: true }),
    prepareRender: async (motion) => {
      const ok = await commitNodeMotion(projectId, node.id, motion, { silent: true });
      if (ok === false) {
        throw new Error(t("motion.editor.saveFailed"));
      }
      return (result) =>
        publishNodeMotionResult(
          { documentId: projectId, nodeId: node.id, kind: "motion" },
          result,
        );
    },
    ...(runRenderJobFn ? { runRenderJobFn } : {}),
    ...(downloadBlobFn ? { downloadBlobFn } : {}),
  };
  try {
    await startMotionExport(runKey, mode, savedDraft, env);
    const after = getMotionRunSnapshot(projectId, node.id);
    if (after?.actionError) {
      onError?.(after.actionError);
    }
  } finally {
    if (!existing) {
      detachMotionRunIfIdle(runKey);
    }
  }
}
