import { useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { LinkedMediaResult } from "../canvas/linkedResults.ts";
import type { CanvasNode } from "../providers/model.ts";
import { displayNodeTitle } from "../canvas/nodeTitle.ts";
import { CanvasIcon } from "../canvas/CanvasIcon.tsx";
import { TooltipButton } from "../canvas/TooltipButton.tsx";
import { loadLocalSystemFonts } from "./localFonts.ts";
import {
  compileMotionPreviewAudioPlan,
  MotionPreviewAudioMixer,
} from "./motionAudioMixer.ts";
import {
  MOTION_PRESETS,
  copyMotion,
  defaultMotionData,
  type MotionData,
  type MotionInputData,
} from "./motionPresets.ts";
import {
  listMotionAgentModels,
  resolveMotionTextRefs,
  type MotionAgentModelOption,
  type MotionThinkingEffort,
  type ResolvedMotionTextRef,
} from "./motionGenerate.ts";
import {
  copyMotionWebDoc,
  createEmptyMotionWebDoc,
  duplicateClipInWebDoc,
  hasWebMotionContent,
  insertMediaClipInWebDoc,
  insertTextClipInWebDoc,
  mergeWebDocOverrides,
  parseWebDocClips,
  parseWebDocStructure,
  patchClipOverride,
  removeClipsFromWebDoc,
  splitClipInWebDoc,
  updateNestedTextInWebDoc,
  type MotionWebClipComputedStyle,
  type MotionWebClipOverride,
  type MotionWebDoc,
  type MotionWebMediaBinding,
} from "./motionWebDoc.ts";
import { MotionWebStage } from "./MotionWebStage.tsx";
import { MotionClipTrackPanel } from "./MotionClipTrackPanel.tsx";
import {
  MOTION_STYLE_PRESETS,
  type MotionStylePresetKey,
} from "./motionPresets.ts";
import {
  applyMotionCanvasDimensions,
  applyMotionTransparentBackground,
  loadSavedMotionModelId,
  loadSavedMotionThinking,
  saveMotionModelId,
  saveMotionThinking,
} from "./motionCanvasHelpers.ts";
import { MotionGenerationForm } from "./MotionGenerationForm.tsx";
import { MotionClipInspector } from "./MotionClipInspector.tsx";
import {
  MotionAdvancedDrawer,
  type MotionAdvancedTab,
} from "./MotionAdvancedDrawer.tsx";
import {
  attachMotionRun,
  buildPersistableMotionData,
  cancelMotionExport,
  detachMotionRunIfIdle,
  discardMotionRunIfIdle,
  enqueueMotionAiTurn,
  getMotionRunSnapshot,
  markMotionRunSaved,
  motionPersistSignature,
  motionRunKey,
  removeQueuedMotionTurn,
  resetMotionConversation,
  runQueuedMotionTurn,
  startMotionAiTurn,
  startMotionExport,
  stopMotionAiTurn,
  updateMotionRun,
  useMotionRunSnapshot,
  type MotionAiRunEnv,
  type MotionChatAttachment,
  type MotionExportRunEnv,
  type MotionNodeRunSnapshot,
  type QueuedMotionTurn,
} from "./motionRunStore.ts";
import { captureReferenceMediaAsJpeg } from "./referenceMedia.ts";
import "./motion-editor.css";
import "./motion-studio-3pane.css";

const MAX_CHAT_REFERENCE_IMAGES = 6;

const MOTION_TIMELINE_HEIGHT_KEY = "opendirector.motion.timelineHeight.v1";

function loadSavedPaneHeight(key: string, min: number, max: number): number | null {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const n = Number(raw);
    if (Number.isFinite(n) && n >= min && n <= max) return Math.round(n);
  } catch {
  }
  return null;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

interface MotionEditorProps {
  node: CanvasNode;
  projectId?: string;
  liveTextOverrides?: Record<string, { title: string; content: string }>;
  onApply: (motion: MotionData, opts?: { silent?: boolean }) => Promise<boolean>;
  onPrepareRender: (
    motion: MotionData,
  ) => Promise<(result: LinkedMediaResult) => Promise<boolean> | boolean>;
  onClose: () => void;
}

export function MotionEditor({
  node,
  projectId,
  liveTextOverrides,
  onApply,
  onPrepareRender,
  onClose,
}: MotionEditorProps) {
  const { t, locale } = useI18n();
  const runKey = motionRunKey(projectId, node.id);
  const initialSnapRef = useRef<MotionNodeRunSnapshot | null>(null);
  if (!initialSnapRef.current || initialSnapRef.current.key !== runKey) {
    const persistedMotion = node.data.motion ? copyMotion(node.data.motion) : defaultMotionData();
    initialSnapRef.current = attachMotionRun({
      projectId,
      nodeId: node.id,
      persistedMotion,
    });
  }
  const runSnap = useMotionRunSnapshot(runKey) ?? initialSnapRef.current;

  const draft = runSnap.draft;
  const draftRef = useRef(draft);
  draftRef.current = draft;
  const lastHistoryTagRef = useRef<{ tag: string; at: number } | null>(null);
  const historyMeta = {
    canUndo: runSnap.historyPast.length > 0,
    canRedo: runSnap.historyFuture.length > 0,
  };

  const commitDraft = (
    updater: MotionData | ((prev: MotionData) => MotionData),
    coalesceTag?: string,
  ) => {
    const prev = draftRef.current;
    const next = typeof updater === "function" ? updater(prev) : updater;
    if (next === prev) return;
    const now = Date.now();
    const shouldCoalesce = Boolean(
      coalesceTag &&
        lastHistoryTagRef.current &&
        lastHistoryTagRef.current.tag === coalesceTag &&
        now - lastHistoryTagRef.current.at < 650,
    );
    lastHistoryTagRef.current = coalesceTag ? { tag: coalesceTag, at: now } : null;
    draftRef.current = next;
    updateMotionRun(runKey, (state) => {
      const nextPast = shouldCoalesce
        ? state.historyPast
        : [...state.historyPast, copyMotion(prev)].slice(-40);
      return {
        ...state,
        draft: next,
        historyPast: nextPast,
        historyFuture: [],
      };
    });
  };

  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const timeRef = useRef(time);
  timeRef.current = time;
  const [saving, setSaving] = useState(false);

  const generating = runSnap.generating;
  const generatingRef = useRef(generating);
  generatingRef.current = generating;
  const queuedTurns = runSnap.queuedTurns;

  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [advancedTab, setAdvancedTab] = useState<MotionAdvancedTab>("chat");
  const chatMessages = runSnap.chatMessages;
  const chatMessagesRef = useRef(chatMessages);
  chatMessagesRef.current = chatMessages;
  const buildPersistableMotion = (
    base: MotionData,
    messages = chatMessagesRef.current,
  ): MotionData => buildPersistableMotionData(base, messages);
  const [localFonts, setLocalFonts] = useState<string[]>([]);

  const aiPrompt = runSnap.aiPrompt;
  const setAiPrompt = (next: string) => {
    updateMotionRun(runKey, (state) => (state.aiPrompt === next ? state : { ...state, aiPrompt: next }));
  };
  const userEditedPromptRef = useRef(Boolean(runSnap.aiPrompt.trim()));
  const lastAutoPromptRef = useRef("");
  const selectedStyleKey = runSnap.selectedStyleKey;
  const setSelectedStyleKey = (next: MotionStylePresetKey | null) => {
    updateMotionRun(runKey, (state) =>
      state.selectedStyleKey === next ? state : { ...state, selectedStyleKey: next },
    );
  };
  const attachedRefs = runSnap.attachedRefs;
  const attachedRefsRef = useRef<MotionChatAttachment[]>(attachedRefs);
  attachedRefsRef.current = attachedRefs;
  const setAttachedRefs = (
    updater: MotionChatAttachment[] | ((prev: MotionChatAttachment[]) => MotionChatAttachment[]),
  ) => {
    const next = typeof updater === "function" ? updater(attachedRefsRef.current) : updater;
    attachedRefsRef.current = next;
    updateMotionRun(runKey, (state) => ({ ...state, attachedRefs: next }));
  };
  const [attachingRef, setAttachingRef] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const attachRefsHandlerRef = useRef<((files: File[]) => Promise<void>) | null>(null);
  const [agentModels, setAgentModels] = useState<MotionAgentModelOption[]>([]);
  const [selectedModelId, setSelectedModelId] = useState<string>(() => loadSavedMotionModelId());
  const [selectedThinking, setSelectedThinking] = useState<MotionThinkingEffort>(() =>
    loadSavedMotionThinking(),
  );
  const [resolvedTexts, setResolvedTexts] = useState<ResolvedMotionTextRef[]>([]);
  const [computedStyles, setComputedStyles] = useState<Record<string, MotionWebClipComputedStyle>>({});
  const [stageScriptError, setStageScriptError] = useState<string | null>(null);

  const [selectedElementIds, setSelectedElementIds] = useState<string[]>([]);
  const [hoveredElementId, setHoveredElementId] = useState<string | null>(null);
  const [inlineEditing, setInlineEditing] = useState(false);
  const [editorParamsOpen, setEditorParamsOpen] = useState(false);

  const renderProgress = runSnap.renderProgress;
  const renderMode = runSnap.renderMode;
  const [confirmCloseOpen, setConfirmCloseOpen] = useState(false);
  const actionError = runSnap.actionError;
  const setActionError = (next: string | null) => {
    updateMotionRun(runKey, (state) =>
      state.actionError === next ? state : { ...state, actionError: next },
    );
  };
  const status = runSnap.status;
  const setStatus = (next: string | null) => {
    updateMotionRun(runKey, (state) => (state.status === next ? state : { ...state, status: next }));
  };
  const savedSig = runSnap.savedSig;

  const mainPaneRef = useRef<HTMLDivElement | null>(null);
  const timelineDockRef = useRef<HTMLElement | null>(null);
  const [timelineHeight, setTimelineHeight] = useState<number | null>(() =>
    loadSavedPaneHeight(MOTION_TIMELINE_HEIGHT_KEY, 148, 720),
  );
  const [resizingSplit, setResizingSplit] = useState<"timeline" | null>(null);
  const splitDragRef = useRef<{
    startY: number;
    startHeight: number;
    min: number;
    max: number;
    lastHeight: number;
  } | null>(null);
  const mountedRef = useRef(true);
  const audioMixerRef = useRef<MotionPreviewAudioMixer | null>(null);

  const safeDuration =
    typeof draft.duration === "number" && Number.isFinite(draft.duration) && draft.duration > 0
      ? draft.duration
      : 6;

  const connectedInputs = useMemo(() => {
    const raw = draft.inputs ?? [];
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
  }, [draft.inputs, liveTextOverrides]);

  const inputsSig = useMemo(
    () =>
      JSON.stringify(
        connectedInputs.map((e) => [
          e.id,
          e.resource.kind,
          e.resource.title,
          e.resource.src ?? "",
          e.resource.text ?? "",
        ]),
      ),
    [connectedInputs],
  );

  const connectedImages = useMemo(
    () => connectedInputs.filter((entry) => entry.resource.kind === "image"),
    [connectedInputs],
  );
  const connectedVideos = useMemo(
    () => connectedInputs.filter((entry) => entry.resource.kind === "video"),
    [connectedInputs],
  );
  const connectedAudios = useMemo(
    () => connectedInputs.filter((entry) => entry.resource.kind === "audio"),
    [connectedInputs],
  );
  const connectedTexts = useMemo<ResolvedMotionTextRef[]>(() => {
    const resolvedById = new Map(resolvedTexts.map((item) => [item.id, item]));
    return connectedInputs
      .filter((entry) => entry.resource.kind === "text")
      .map((entry) => {
        const liveOverride = liveTextOverrides?.[entry.id];
        const resolved = resolvedById.get(entry.id);
        const content =
          liveOverride !== undefined
            ? liveOverride.content.trim()
            : typeof entry.resource.text === "string" && entry.resource.text.trim().length > 0
              ? entry.resource.text.trim()
              : (resolved?.content ?? "");
        return {
          id: entry.id,
          title: entry.resource.title,
          content,
        };
      });
  }, [connectedInputs, liveTextOverrides, resolvedTexts]);

  const mediaBindings = useMemo<MotionWebMediaBinding[]>(() => {
    const out: MotionWebMediaBinding[] = [];
    for (const entry of connectedInputs) {
      if (
        (entry.resource.kind === "image" || entry.resource.kind === "video") &&
        entry.resource.src
      ) {
        out.push({
          id: entry.id,
          kind: entry.resource.kind,
          title: entry.resource.title,
          src: entry.resource.src,
          width: entry.resource.width,
          height: entry.resource.height,
          durationSeconds: entry.resource.durationSeconds,
        });
      }
    }
    return out;
  }, [connectedInputs]);

  const audioVolume = draft.audioVolume ?? 1;
  const videoAudioVolume = draft.videoAudioVolume ?? 1;

  const hasContent = hasWebMotionContent(draft.web);
  const exporting = renderProgress !== null;
  const editLocked = saving || generating;

  const webClipStructure = useMemo(
    () => parseWebDocStructure(draft.web?.html),
    [draft.web?.html],
  );
  const webClips = useMemo(
    () => mergeWebDocOverrides(webClipStructure, draft.web?.overrides, safeDuration),
    [webClipStructure, draft.web?.overrides, safeDuration],
  );

  const currentPersistSig = useMemo(
    () => motionPersistSignature(buildPersistableMotion(draft, chatMessages)),
    [draft, chatMessages],
  );
  const isDirty = currentPersistSig !== savedSig;

  const previewAudioPlan = useMemo(
    () =>
      compileMotionPreviewAudioPlan({
        clips: webClips,
        connectedVideos,
        connectedAudios,
        duration: safeDuration,
        audioVolume,
        videoAudioVolume,
      }),
    [webClips, connectedVideos, connectedAudios, safeDuration, audioVolume, videoAudioVolume],
  );
  const previewAudioPlanRef = useRef(previewAudioPlan);
  previewAudioPlanRef.current = previewAudioPlan;

  const selectedClips = useMemo(() => {
    if (selectedElementIds.length === 0) return [];
    const idSet = new Set(selectedElementIds);
    return webClips.filter((c) => idSet.has(c.id));
  }, [webClips, selectedElementIds]);

  const handleSelectElementIds = (ids: string[], autoSeekIfOffPlayhead = false) => {
    setSelectedElementIds(ids);
    if (ids.length > 0) {
      setEditorParamsOpen(false);
      if (autoSeekIfOffPlayhead && ids.length === 1) {
        const target = webClips.find((c) => c.id === ids[0]);
        if (target && (timeRef.current < target.start - 0.02 || timeRef.current > target.end + 0.02)) {
          const jump = clamp(
            target.start + Math.min(0.45, Math.max(0.05, (target.end - target.start) * 0.35)),
            0,
            safeDuration,
          );
          const rounded = Math.round(jump * 100) / 100;
          setPlaying(false);
          timeRef.current = rounded;
          setTime(rounded);
        }
      }
    }
  };

  const handleUndo = () => {
    if (runSnap.historyPast.length === 0) return;
    const previous = runSnap.historyPast[runSnap.historyPast.length - 1];
    const nextPast = runSnap.historyPast.slice(0, -1);
    const nextFuture = [...runSnap.historyFuture, copyMotion(draftRef.current)].slice(-40);
    lastHistoryTagRef.current = null;
    setPlaying(false);
    draftRef.current = previous;
    updateMotionRun(runKey, (state) => ({
      ...state,
      draft: previous,
      historyPast: nextPast,
      historyFuture: nextFuture,
      actionError: null,
      status: t("motion.editor.undone"),
    }));
    const prevDur = Number.isFinite(previous.duration) && previous.duration > 0 ? previous.duration : 6;
    setTime((cur) => {
      const clamped = Math.max(0, Math.min(cur, prevDur));
      timeRef.current = clamped;
      return clamped;
    });
    const prevIds = new Set(parseWebDocClips(previous.web, prevDur).map((c) => c.id));
    setSelectedElementIds((ids) => ids.filter((id) => prevIds.has(id)));
  };

  const handleRedo = () => {
    if (runSnap.historyFuture.length === 0) return;
    const next = runSnap.historyFuture[runSnap.historyFuture.length - 1];
    const nextFuture = runSnap.historyFuture.slice(0, -1);
    const nextPast = [...runSnap.historyPast, copyMotion(draftRef.current)].slice(-40);
    lastHistoryTagRef.current = null;
    setPlaying(false);
    draftRef.current = next;
    updateMotionRun(runKey, (state) => ({
      ...state,
      draft: next,
      historyPast: nextPast,
      historyFuture: nextFuture,
      actionError: null,
      status: t("motion.editor.redone"),
    }));
    const nextDur = Number.isFinite(next.duration) && next.duration > 0 ? next.duration : 6;
    setTime((cur) => {
      const clamped = Math.max(0, Math.min(cur, nextDur));
      timeRef.current = clamped;
      return clamped;
    });
    const nextIds = new Set(parseWebDocClips(next.web, nextDur).map((c) => c.id));
    setSelectedElementIds((ids) => ids.filter((id) => nextIds.has(id)));
  };

  useEffect(() => {
    mountedRef.current = true;
    audioMixerRef.current = new MotionPreviewAudioMixer();
    if (!getMotionRunSnapshot(projectId, node.id)) {
      initialSnapRef.current = attachMotionRun({
        projectId,
        nodeId: node.id,
        persistedMotion: draftRef.current,
        notify: true,
      });
    }
    return () => {
      mountedRef.current = false;
      audioMixerRef.current?.dispose();
      audioMixerRef.current = null;
      detachMotionRunIfIdle(runKey);
    };
  }, [runKey, projectId, node.id]);

  useEffect(() => {
    let active = true;
    void loadLocalSystemFonts()
      .then((fonts) => {
        if (!active) return;
        setLocalFonts(fonts.map((f) => f.family));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void listMotionAgentModels(controller.signal)
      .then((models) => {
        if (controller.signal.aborted) return;
        setAgentModels(models);
        setSelectedModelId((prev) => {
          if (prev && models.some((m) => m.id === prev)) return prev;
          return models[0]?.id || "";
        });
      })
      .catch(() => {});
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void resolveMotionTextRefs(connectedInputs, controller.signal)
      .then((items) => {
        if (!controller.signal.aborted) setResolvedTexts(items);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [inputsSig]);

  const connectedPromptText = useMemo(
    () =>
      connectedTexts
        .map((item) => item.content.trim())
        .filter(Boolean)
        .join("\n\n"),
    [connectedTexts],
  );

  useEffect(() => {
    if (chatMessages.length > 0 || userEditedPromptRef.current) return;
    if (!connectedPromptText || connectedPromptText === lastAutoPromptRef.current) return;
    lastAutoPromptRef.current = connectedPromptText;
    setAiPrompt(connectedPromptText);
  }, [connectedPromptText, chatMessages.length]);

  useEffect(() => {
    audioMixerRef.current?.sync(previewAudioPlan, clamp(timeRef.current, 0, safeDuration), playing);
  }, [playing, previewAudioPlan, safeDuration]);

  useEffect(() => {
    if (playing) return;
    audioMixerRef.current?.sync(previewAudioPlan, clamp(time, 0, safeDuration), false);
  }, [time, playing, previewAudioPlan, safeDuration]);

  useEffect(() => {
    if (!Number.isFinite(time) || time < 0) {
      timeRef.current = 0;
      setTime(0);
    } else if (time > safeDuration) {
      timeRef.current = safeDuration;
      setTime(safeDuration);
    }
  }, [safeDuration, time]);

  useEffect(() => {
    const allIds = new Set(webClips.map((c) => c.id));
    setSelectedElementIds((prev) => {
      if (prev.length === 0) return prev;
      const next = prev.filter((id) => allIds.has(id));
      return next.length === prev.length ? prev : next;
    });
    setHoveredElementId((prev) => (prev && !allIds.has(prev) ? null : prev));
  }, [webClips]);

  useEffect(() => {
    if (!playing) return;
    let raf = 0;
    let last = performance.now();
    const step = (now: number) => {
      const dt = Math.max(0, Math.min(0.1, (now - last) / 1000));
      last = now;
      const next = timeRef.current + dt;
      if (next >= safeDuration) {
        timeRef.current = 0;
        setTime(0);
        audioMixerRef.current?.sync(previewAudioPlanRef.current, 0, true);
      } else {
        timeRef.current = next;
        setTime(next);
        audioMixerRef.current?.sync(previewAudioPlanRef.current, next, true);
      }
      raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [playing, safeDuration]);

  const handleTogglePlay = () => {
    if (saving || !hasContent) return;
    setPlaying((prev) => {
      if (!prev && timeRef.current >= safeDuration - 0.02) {
        timeRef.current = 0;
        setTime(0);
      }
      return !prev;
    });
  };

  const handleSeek = (nextTime: number) => {
    if (saving) return;
    setPlaying(false);
    if (Number.isFinite(nextTime)) {
      const clamped = clamp(nextTime, 0, safeDuration);
      timeRef.current = clamped;
      setTime(clamped);
    }
  };

  const handleChangeDuration = (nextDuration: number) => {
    if (!Number.isFinite(nextDuration)) return;
    const clampedDur = Math.max(1, Math.min(300, Math.round(nextDuration * 10) / 10));
    commitDraft((prev) => ({ ...prev, duration: clampedDur }), "timeline:duration");
    setTime((prev) => {
      const clamped = Math.min(prev, clampedDur);
      timeRef.current = clamped;
      return clamped;
    });
  };

  const ensureWebDoc = (prev: MotionData): MotionWebDoc =>
    prev.web ? prev.web : createEmptyMotionWebDoc(prev.width || 1920, prev.height || 1080);

  const handlePatchClip = (
    id: string,
    patch: Partial<MotionWebClipOverride>,
    coalesceTag?: string,
  ) => {
    commitDraft(
      (prev) => ({
        ...prev,
        web: patchClipOverride(ensureWebDoc(prev), id, patch),
      }),
      coalesceTag ?? `clip:${id}:${Object.keys(patch).sort().join(",")}`,
    );
  };

  const handlePatchClips = (
    patches: Array<{ id: string; patch: Partial<MotionWebClipOverride> }>,
    coalesceTag?: string,
  ) => {
    if (!patches.length) return;
    commitDraft((prev) => {
      let web = ensureWebDoc(prev);
      for (const item of patches) {
        web = patchClipOverride(web, item.id, item.patch);
      }
      return { ...prev, web };
    }, coalesceTag ?? `clips:${patches.map((p) => p.id).sort().join(",")}`);
  };

  const handleResetClipOverrides = (id: string) => {
    commitDraft((prev) => {
      if (!prev.web?.overrides?.[id]) return prev;
      const nextOverrides = { ...prev.web.overrides };
      delete nextOverrides[id];
      return {
        ...prev,
        web: copyMotionWebDoc({ ...prev.web, overrides: nextOverrides }),
      };
    });
    setStatus(t("motion.el.resetOverridesDone"));
  };

  const handleInsertText = () => {
    if (editLocked) return;
    const start = Number(clamp(timeRef.current, 0, Math.max(0, safeDuration - 0.5)).toFixed(2));
    const end =
      safeDuration - start > 3.8 ? Number((start + 3.2).toFixed(2)) : undefined;
    const name = t("motion.inspector.defaultTextName");
    const { web: nextWeb, clipId } = insertTextClipInWebDoc(draftRef.current.web, {
      name,
      text: t("motion.inspector.defaultTextValue"),
      start,
      end,
      width: draftRef.current.width || 1920,
      height: draftRef.current.height || 1080,
    });
    commitDraft((prev) => ({
      ...prev,
      presetId: undefined,
      web: nextWeb,
    }));
    setSelectedElementIds([clipId]);
    setStatus(t("motion.studio.insertedClip", { name }));
  };

  const handleInsertMedia = (kind: "image" | "video", index: number, item: MotionInputData) => {
    if (editLocked) return;
    const start = Number(clamp(timeRef.current, 0, Math.max(0, safeDuration - 0.5)).toFixed(2));
    const preferredSpan =
      kind === "video" &&
      typeof item.resource.durationSeconds === "number" &&
      Number.isFinite(item.resource.durationSeconds) &&
      item.resource.durationSeconds > 0
        ? Math.min(safeDuration, item.resource.durationSeconds)
        : 3.5;
    const end =
      safeDuration - start > preferredSpan + 0.5
        ? Number((start + preferredSpan).toFixed(2))
        : undefined;
    const name = item.resource.title || t("motion.tpl.default.mediaName");
    const { web: nextWeb, clipId } = insertMediaClipInWebDoc(draftRef.current.web, {
      name,
      mediaKind: kind,
      mediaIndex: index,
      start,
      end,
      width: draftRef.current.width || 1920,
      height: draftRef.current.height || 1080,
    });
    commitDraft((prev) => ({
      ...prev,
      presetId: undefined,
      web: nextWeb,
    }));
    setSelectedElementIds([clipId]);
    setStatus(t("motion.studio.insertedClip", { name }));
  };

  const handleDuplicateClip = (id: string) => {
    if (editLocked || !draftRef.current.web) return;
    const res = duplicateClipInWebDoc(draftRef.current.web, id);
    if (!res) return;
    commitDraft((prev) => ({ ...prev, web: res.web }));
    setSelectedElementIds([res.newId]);
  };

  const handleDeleteClips = (ids: string[]) => {
    if (editLocked || !draftRef.current.web || ids.length === 0) return;
    const unlockedIds = webClips
      .filter((c) => ids.includes(c.id) && !c.locked)
      .map((c) => c.id);
    if (unlockedIds.length === 0) return;
    commitDraft((prev) =>
      prev.web ? { ...prev, web: removeClipsFromWebDoc(prev.web, unlockedIds) } : prev,
    );
    const dropSet = new Set(unlockedIds);
    setSelectedElementIds((prev) => prev.filter((id) => !dropSet.has(id)));
  };

  const handleUpdateNestedText = (clipId: string, childPath: number[], nextText: string) => {
    if (editLocked || !draftRef.current.web) return;
    commitDraft((prev) =>
      prev.web
        ? { ...prev, web: updateNestedTextInWebDoc(prev.web, clipId, childPath, nextText) }
        : prev,
    );
  };

  const handleSplitSelected = () => {
    if (editLocked || !draftRef.current.web || selectedElementIds.length !== 1) return;
    const res = splitClipInWebDoc(
      draftRef.current.web,
      selectedElementIds[0],
      timeRef.current,
      safeDuration,
    );
    if (!res) return;
    commitDraft((prev) => ({ ...prev, web: res.web }));
    setSelectedElementIds([res.rightId]);
    setStatus(t("motion.studio.splitDone"));
  };

  useEffect(() => {
    const isTextEditableInput = (el: HTMLElement | null): boolean => {
      if (!el) return false;
      const target =
        el.tagName === "INPUT" ||
        el.tagName === "TEXTAREA" ||
        el.tagName === "SELECT" ||
        el.isContentEditable
          ? el
          : (el.closest?.("input, textarea, select, [contenteditable]") as HTMLElement | null);
      if (!target) return false;
      if (target.tagName === "INPUT") {
        const inputType = ((target as HTMLInputElement).type || "text").toLowerCase();
        if (
          inputType === "range" ||
          inputType === "color" ||
          inputType === "checkbox" ||
          inputType === "radio" ||
          inputType === "button" ||
          inputType === "submit"
        ) {
          return false;
        }
      }
      return true;
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      const target = event.target as HTMLElement | null;
      const active = document.activeElement as HTMLElement | null;
      const typing = isTextEditableInput(target) || isTextEditableInput(active);
      if (event.key === "Escape") {
        if (inlineEditing || target?.closest?.(".cw-motion-inline-editor-wrap")) return;
        event.preventDefault();
        event.stopPropagation();
        if (confirmCloseOpen) {
          setConfirmCloseOpen(false);
          return;
        }
        if (advancedOpen) {
          setAdvancedOpen(false);
          return;
        }
        if (typing) {
          if (active && active !== document.body && typeof active.blur === "function") {
            active.blur();
          } else if (target && typeof target.blur === "function") {
            target.blur();
          }
          return;
        }
        if (editorParamsOpen) {
          setEditorParamsOpen(false);
          return;
        }
        if (selectedElementIds.length > 0) {
          setSelectedElementIds([]);
          return;
        }
        if (!saving) {
          requestClose();
        }
        return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLowerCase() === "s") {
        event.preventDefault();
        event.stopPropagation();
        if (!editLocked && !confirmCloseOpen) {
          void handleSave(false);
        }
        return;
      }
      if (confirmCloseOpen || typing || inlineEditing) return;
      if (
        event.code === "Space" &&
        !event.metaKey &&
        !event.ctrlKey &&
        !event.altKey &&
        target?.tagName !== "BUTTON" &&
        active?.tagName !== "BUTTON" &&
        hasContent
      ) {
        event.preventDefault();
        event.stopPropagation();
        handleTogglePlay();
        return;
      }
      if (editLocked) return;
      if ((event.metaKey || event.ctrlKey) && !event.altKey) {
        const lower = event.key.toLowerCase();
        if (lower === "z") {
          event.preventDefault();
          event.stopPropagation();
          if (event.shiftKey) handleRedo();
          else handleUndo();
          return;
        }
        if (lower === "y" && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          handleRedo();
          return;
        }
        if (lower === "b" && !event.shiftKey) {
          event.preventDefault();
          event.stopPropagation();
          handleSplitSelected();
          return;
        }
        if (lower === "d" && !event.shiftKey && selectedElementIds.length === 1) {
          event.preventDefault();
          event.stopPropagation();
          handleDuplicateClip(selectedElementIds[0]);
          return;
        }
      }
      if (playing || selectedElementIds.length === 0) return;
      const unlocked = webClips.filter(
        (c) => selectedElementIds.includes(c.id) && !c.locked && !c.hidden,
      );
      if (unlocked.length === 0) return;
      if (event.key === "Delete" || event.key === "Backspace") {
        event.preventDefault();
        event.stopPropagation();
        handleDeleteClips(unlocked.map((c) => c.id));
      } else if (["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"].includes(event.key)) {
        event.preventDefault();
        event.stopPropagation();
        const step = event.shiftKey ? 20 : 4;
        const ddx = event.key === "ArrowLeft" ? -step : event.key === "ArrowRight" ? step : 0;
        const ddy = event.key === "ArrowUp" ? -step : event.key === "ArrowDown" ? step : 0;
        handlePatchClips(
          unlocked.map((c) => ({
            id: c.id,
            patch: { dx: Math.round(c.dx + ddx), dy: Math.round(c.dy + ddy) },
          })),
          `nudge:${unlocked.map((c) => c.id).join(",")}`,
        );
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    saving,
    generating,
    exporting,
    queuedTurns.length,
    editLocked,
    hasContent,
    inlineEditing,
    advancedOpen,
    editorParamsOpen,
    selectedElementIds,
    webClips,
    playing,
    onClose,
    confirmCloseOpen,
    isDirty,
  ]);

  useEffect(() => {
    const isEditableElement = (el: HTMLElement | null): boolean =>
      Boolean(
        el &&
          (el.tagName === "INPUT" ||
            el.tagName === "TEXTAREA" ||
            el.tagName === "SELECT" ||
            el.isContentEditable ||
            el.closest?.("input, textarea, select, [contenteditable]")),
      );
    const isSupportedRefFile = (f: File): boolean =>
      f.type.startsWith("image/") || f.type.startsWith("video/") || /\.svg$/i.test(f.name || "");
    const pickMediaFiles = (dt: DataTransfer | null): File[] => {
      if (!dt) return [];
      const found: File[] = [];
      if (dt.files?.length) {
        for (const f of Array.from(dt.files)) {
          if (isSupportedRefFile(f)) found.push(f);
        }
      }
      if (found.length === 0 && dt.items?.length) {
        for (const item of Array.from(dt.items)) {
          if (
            item.kind === "file" &&
            (item.type.startsWith("image/") || item.type.startsWith("video/"))
          ) {
            const f = item.getAsFile();
            if (f) found.push(f);
          }
        }
      }
      return found;
    };
    const onPaste = (event: ClipboardEvent) => {
      if (saving || attachingRef || inlineEditing) return;
      const target = event.target as HTMLElement | null;
      const active = document.activeElement as HTMLElement | null;
      const isPromptInput = Boolean(
        target?.closest?.(".cw-m2-gen-prompt, .cw-motion-ai-dock-input") ||
          active?.closest?.(".cw-m2-gen-prompt, .cw-motion-ai-dock-input"),
      );
      if (!isPromptInput && (isEditableElement(target) || isEditableElement(active))) return;
      const files = pickMediaFiles(event.clipboardData);
      if (files.length === 0) return;
      event.preventDefault();
      event.stopPropagation();
      void attachRefsHandlerRef.current?.(files);
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [saving, attachingRef, inlineEditing]);

  const handleAttachReferences = async (incomingFiles: File[]) => {
    const mediaFiles = incomingFiles.filter(
      (f) => f.type.startsWith("image/") || f.type.startsWith("video/") || /\.svg$/i.test(f.name || ""),
    );
    if (mediaFiles.length === 0) return;
    const remaining = MAX_CHAT_REFERENCE_IMAGES - attachedRefsRef.current.length;
    if (remaining <= 0) {
      setAttachError(t("motion.chat.attachLimitReached", { max: MAX_CHAT_REFERENCE_IMAGES }));
      return;
    }
    const batch = mediaFiles.slice(0, remaining);
    const hitLimit = mediaFiles.length > remaining;
    setAttachingRef(true);
    setAttachError(null);
    const added: MotionChatAttachment[] = [];
    let failedCount = 0;
    try {
      for (const file of batch) {
        const isVideo = file.type.startsWith("video/");
        const fallbackName = isVideo ? "reference-frame.jpg" : "reference.png";
        const displayName = (file.name || fallbackName).trim().slice(0, 48) || fallbackName;
        try {
          const { refImageDataUrl, thumbDataUrl, svgSource } = await captureReferenceMediaAsJpeg(
            file,
            isVideo,
          );
          if (!mountedRef.current) return;
          added.push({
            id: `ref-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 7)}`,
            name: displayName,
            thumbDataUrl,
            imageDataUrl: refImageDataUrl,
            ...(svgSource ? { svgSource } : {}),
          });
        } catch {
          failedCount += 1;
        }
      }
      if (!mountedRef.current) return;
      if (added.length > 0) {
        setAttachedRefs((prev) => {
          const next = [...prev, ...added].slice(0, MAX_CHAT_REFERENCE_IMAGES);
          attachedRefsRef.current = next;
          return next;
        });
      }
      if (failedCount > 0) {
        setAttachError(t("motion.chat.attachFailed"));
      } else if (hitLimit) {
        setAttachError(t("motion.chat.attachLimitReached", { max: MAX_CHAT_REFERENCE_IMAGES }));
      }
    } finally {
      if (mountedRef.current) setAttachingRef(false);
    }
  };
  attachRefsHandlerRef.current = handleAttachReferences;

  const activeStylePreset = useMemo(
    () =>
      selectedStyleKey
        ? MOTION_STYLE_PRESETS.find((p) => p.textKey === selectedStyleKey) ?? null
        : null,
    [selectedStyleKey],
  );

  const loadInteractiveTemplate = () => {
    const preset = MOTION_PRESETS[0];
    if (!preset) return;
    const next = preset.build();
    commitDraft((prev) => ({
      ...next,
      ...(next.web && prev.web?.transparentBackground
        ? { web: { ...next.web, transparentBackground: true } }
        : {}),
      ...(prev.audioVolume !== undefined ? { audioVolume: prev.audioVolume } : {}),
      ...(prev.videoAudioVolume !== undefined ? { videoAudioVolume: prev.videoAudioVolume } : {}),
      ...(prev.inputs?.length ? { inputs: prev.inputs } : {}),
    }));
    setSelectedElementIds([]);
    setActionError(null);
    timeRef.current = 0;
    setTime(0);
    setPlaying(false);
    setStatus(t("motion.editor.presetApplied"));
  };

  const hasActiveBackgroundTask = generating || exporting;

  const handleSave = async (closeAfter = true) => {
    if (editLocked) return false;
    setSaving(true);
    setActionError(null);
    setStatus(null);
    try {
      const next = buildPersistableMotion(draftRef.current);
      const nextSig = motionPersistSignature(next);
      draftRef.current = next;
      updateMotionRun(runKey, (state) => ({ ...state, draft: next }));
      const ok = await onApply(next, { silent: false });
      if (ok !== false) {
        markMotionRunSaved(runKey, nextSig, closeAfter ? null : t("motion.editor.savedToast"));
        setConfirmCloseOpen(false);
        if (closeAfter) {
          onClose();
        }
        return true;
      }
      setActionError(t("motion.editor.saveFailed"));
      return false;
    } catch (reason) {
      setActionError(reason instanceof Error ? reason.message : String(reason));
      return false;
    } finally {
      setSaving(false);
    }
  };

  const requestClose = () => {
    if (saving) return;
    if (hasActiveBackgroundTask || !isDirty) {
      onClose();
      return;
    }
    setConfirmCloseOpen(true);
  };

  const buildAiEnv = (): MotionAiRunEnv => ({
    projectId,
    locale,
    t,
    agentModels,
    connectedInputs,
    connectedImages,
    connectedVideos,
    connectedAudios,
    stageScriptError,
    persistMotion: (motion) => onApply(motion, { silent: true }),
  });

  const buildExportEnv = (): MotionExportRunEnv => ({
    projectId,
    nodeTitle: displayNodeTitle("motion", node.data.title, locale) || "motion",
    t,
    persistMotion: (motion) => onApply(motion, { silent: true }),
    prepareRender: async (motion) => {
      const publish = await onPrepareRender(motion);
      return async (result) => Boolean(await publish(result));
    },
  });

  const handleCancelExport = () => {
    cancelMotionExport(runKey);
  };

  const handleExport = async (mode: "canvas" | "download") => {
    if (exporting || editLocked || !hasContent) return;
    const savedDraft = buildPersistableMotion(draftRef.current);
    draftRef.current = savedDraft;
    await startMotionExport(runKey, mode, savedDraft, buildExportEnv());
  };

  const handleNewChat = async () => {
    if (editLocked) return;
    setSaving(true);
    try {
      const ok = await resetMotionConversation(runKey, {
        nextPrompt: connectedPromptText,
        persistMotion: (motion) => onApply(motion, { silent: true }),
        failureMessage: t("motion.editor.newChatSaveFailed"),
      });
      if (!mountedRef.current) return;
      if (ok) {
        userEditedPromptRef.current = false;
        lastAutoPromptRef.current = connectedPromptText;
        const nextSnap = getMotionRunSnapshot(projectId, node.id);
        if (nextSnap) draftRef.current = nextSnap.draft;
      }
    } finally {
      if (mountedRef.current) setSaving(false);
    }
  };

  const handleStopChat = () => {
    stopMotionAiTurn(runKey);
  };

  const handleRemoveQueuedTurn = (turnId: string) => {
    removeQueuedMotionTurn(runKey, turnId);
  };

  const handleRunQueuedTurn = (turnId: string) => {
    if (saving || generatingRef.current) return;
    runQueuedMotionTurn(runKey, turnId, buildAiEnv());
  };

  const handleUnifiedAiSubmit = async () => {
    if (saving || attachingRef || agentModels.length === 0) return;
    userEditedPromptRef.current = true;
    const rawInstruction = aiPrompt.trim();
    const refsForTurn = [...attachedRefsRef.current];

    if (generatingRef.current) {
      if (!rawInstruction && refsForTurn.length === 0) return;
      const queued: QueuedMotionTurn = {
        id: `q-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
        prompt: rawInstruction,
        refs: refsForTurn,
        styleKey: selectedStyleKey,
        selectedIds: [...selectedElementIds],
        modelId: selectedModelId,
        thinking: selectedThinking,
      };
      attachedRefsRef.current = [];
      enqueueMotionAiTurn(runKey, queued);
      setAttachError(null);
      return;
    }

    const turn: QueuedMotionTurn = {
      id: `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      prompt: rawInstruction,
      refs: refsForTurn,
      styleKey: selectedStyleKey,
      selectedIds: [...selectedElementIds],
      modelId: selectedModelId,
      thinking: selectedThinking,
    };
    attachedRefsRef.current = [];
    updateMotionRun(runKey, (state) => ({
      ...state,
      aiPrompt: "",
      attachedRefs: [],
    }));
    setAttachError(null);
    await startMotionAiTurn(runKey, turn, buildAiEnv());
  };

  const canQueueAi =
    !saving &&
    !attachingRef &&
    agentModels.length > 0 &&
    Boolean(aiPrompt.trim() || attachedRefs.length > 0);

  const canSubmitAi =
    !saving &&
    !generating &&
    !attachingRef &&
    agentModels.length > 0 &&
    Boolean(
      aiPrompt.trim() ||
        selectedStyleKey ||
        attachedRefs.length > 0 ||
        connectedTexts.length > 0 ||
        connectedVideos.length > 0 ||
        connectedImages.length > 0,
    );

  const splitCleanupRef = useRef<(() => void) | null>(null);

  useEffect(
    () => () => {
      splitCleanupRef.current?.();
      splitCleanupRef.current = null;
    },
    [],
  );

  const handleStartTimelineResize = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    splitCleanupRef.current?.();
    const targetEl = timelineDockRef.current;
    const containerEl = mainPaneRef.current;
    if (!targetEl || !containerEl) return;
    const startHeight = Math.round(targetEl.getBoundingClientRect().height);
    const containerH = Math.round(containerEl.getBoundingClientRect().height);
    const min = 148;
    const max = Math.max(240, Math.round(containerH * 0.72));
    const drag = {
      startY: e.clientY,
      startHeight,
      min,
      max,
      lastHeight: startHeight,
    };
    splitDragRef.current = drag;
    setResizingSplit("timeline");

    const onMove = (ev: PointerEvent) => {
      const deltaY = drag.startY - ev.clientY;
      const next = Math.round(clamp(drag.startHeight + deltaY, drag.min, drag.max));
      if (next === drag.lastHeight) return;
      drag.lastHeight = next;
      setTimelineHeight(next);
    };

    const finish = () => {
      cleanup();
      if (splitDragRef.current !== drag) return;
      splitDragRef.current = null;
      setResizingSplit(null);
      try {
        localStorage.setItem(MOTION_TIMELINE_HEIGHT_KEY, String(drag.lastHeight));
      } catch {
      }
    };

    const cleanup = () => {
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", finish);
      window.removeEventListener("pointercancel", finish);
      window.removeEventListener("blur", finish);
      if (splitCleanupRef.current === cleanup) splitCleanupRef.current = null;
    };

    splitCleanupRef.current = cleanup;
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", finish);
    window.addEventListener("pointercancel", finish);
    window.addEventListener("blur", finish);
  };

  const handleResetTimelineResize = () => {
    setTimelineHeight(null);
    try {
      localStorage.removeItem(MOTION_TIMELINE_HEIGHT_KEY);
    } catch {
    }
  };

  const handleApplySource = (source: { html: string; css: string; script: string }) => {
    commitDraft((prev) => {
      const base = ensureWebDoc(prev);
      const nextWeb = copyMotionWebDoc({
        ...base,
        html: source.html,
        css: source.css,
        script: source.script.trim() ? source.script : undefined,
      });
      return {
        ...prev,
        presetId: undefined,
        web: nextWeb,
      };
    });
    setStatus(t("motion.advanced.sourceApplied"));
  };

  const handleSelectModelId = (nextId: string) => {
    setSelectedModelId(nextId);
    saveMotionModelId(nextId);
  };

  const handleSelectThinking = (next: MotionThinkingEffort) => {
    setSelectedThinking(next);
    saveMotionThinking(next);
  };

  const safeFps = draft.fps || 30;
  const frameStep = 1 / safeFps;
  const progressPct = safeDuration > 0 ? clamp((time / safeDuration) * 100, 0, 100) : 0;
  const hasAdvancedActivity =
    chatMessages.length > 0 || generating || queuedTurns.length > 0;
  const headerStatusText =
    renderProgress !== null
      ? t("motion.editor.rendering", { percent: renderProgress })
      : generating
        ? t("motion.card.aiGenerating")
        : saving
          ? t("motion.editor.saving")
          : status
            ? status
            : isDirty
              ? t("motion.studio.statusDirty")
              : t("motion.studio.statusSaved");

  const handleChangeThemeColor = (
    key: "background" | "backgroundGradientTo" | "accentColor" | "textColor",
    value: string,
  ) => {
    commitDraft(
      (prev) => {
        const web = ensureWebDoc(prev);
        return {
          ...prev,
          web: copyMotionWebDoc({
            ...web,
            theme: { ...web.theme, [key]: value },
          }),
        };
      },
      `theme-${key}`,
    );
  };

  const handleChangeAudioMix = (patch: {
    audioVolume?: number;
    videoAudioVolume?: number;
  }) => {
    commitDraft((prev) => ({ ...prev, ...patch }), "audio-mix");
  };

  return (
    <div
      className="cw-motion-overlay is-m2-shell"
      role="dialog"
      aria-modal="true"
      aria-label={t("motion.editor.title")}
      onClick={() => {
        if (editorParamsOpen) setEditorParamsOpen(false);
      }}
    >
      <div
        ref={mainPaneRef}
        className={`cw-m2-shell-inner${resizingSplit ? " is-resizing-pane" : ""}`}
      >
        <header className="cw-m2-header">
          <div className="cw-m2-header-title">
            <strong className="cw-motion-title-text">
              {displayNodeTitle("motion", node.data.title, locale) || t("motion.editor.title")}
            </strong>
          </div>

          <div className="cw-m2-header-actions" onClick={(e) => e.stopPropagation()}>
            <small
              role="status"
              className={`cw-m2-header-status${isDirty ? " is-dirty" : ""}`}
            >
              {headerStatusText}
            </small>

            {renderProgress !== null && (
              <button
                type="button"
                className="cw-m2-header-cancel"
                data-motion-cancel-render="true"
                onClick={handleCancelExport}
              >
                {t("motion.editor.cancelRender")}
              </button>
            )}

            <TooltipButton
              type="button"
              className={`cw-m2-header-btn${advancedOpen ? " is-active" : ""}`}
              data-motion-advanced-toggle="true"
              aria-expanded={advancedOpen}
              aria-label={t("motion.studio.advancedToggle")}
              label={t("motion.studio.advancedToggle")}
              onClick={() => setAdvancedOpen((v) => !v)}
            >
              <CanvasIcon name="sparkle" size={16} />
              {hasAdvancedActivity && <span className="cw-m2-header-dot" aria-hidden="true" />}
            </TooltipButton>

            <TooltipButton
              type="button"
              className="cw-m2-header-btn"
              data-motion-export-canvas="true"
              disabled={editLocked || exporting || !hasContent}
              aria-label={t("motion.editor.exportCanvas")}
              label={t("motion.editor.exportCanvas")}
              onClick={() => void handleExport("canvas")}
            >
              <CanvasIcon name="video" size={16} />
            </TooltipButton>

            <TooltipButton
              type="button"
              className="cw-m2-header-btn"
              data-motion-download-mp4="true"
              disabled={editLocked || exporting || !hasContent}
              aria-label={t("motion.editor.downloadMp4")}
              label={t("motion.editor.downloadMp4")}
              onClick={() => void handleExport("download")}
            >
              <CanvasIcon name="download" size={16} />
            </TooltipButton>

            <TooltipButton
              type="button"
              className={`cw-m2-header-btn${isDirty ? " is-active" : ""}`}
              data-motion-save="true"
              data-motion-dirty={isDirty ? "true" : "false"}
              disabled={editLocked}
              aria-label={t("motion.editor.save")}
              label={saving ? t("motion.editor.saving") : t("motion.editor.save")}
              onClick={() => void handleSave(true)}
            >
              <CanvasIcon name="check" size={16} />
              {isDirty && !saving && <span className="cw-m2-header-dot" aria-hidden="true" />}
            </TooltipButton>

            <TooltipButton
              type="button"
              className="cw-m2-header-btn"
              data-motion-close="true"
              disabled={saving}
              aria-label={t("common.close")}
              label={
                hasActiveBackgroundTask
                  ? t("motion.editor.closeContinueBgTip")
                  : t("common.close")
              }
              onClick={requestClose}
            >
              <CanvasIcon name="close" size={16} />
            </TooltipButton>
          </div>
        </header>

        <div className="cw-m2-top">
          <aside
            className="cw-m2-card cw-m2-left-card"
            data-motion-left-pane="true"
            onClick={(e) => e.stopPropagation()}
          >
            {selectedClips.length > 0 ? (
              <MotionClipInspector
                draft={draft}
                busy={editLocked}
                selectedClips={selectedClips}
                computedStyles={computedStyles}
                connectedImages={connectedImages}
                connectedVideos={connectedVideos}
                onBackToGenerate={() => setSelectedElementIds([])}
                onPatchClip={handlePatchClip}
                onResetClip={handleResetClipOverrides}
                onDuplicateClip={handleDuplicateClip}
                onDeleteClips={handleDeleteClips}
                onSelectIds={handleSelectElementIds}
              />
            ) : (
              <MotionGenerationForm
                variant="editor"
                paramsOpen={editorParamsOpen}
                onParamsOpenChange={setEditorParamsOpen}
                draft={draft}
                prompt={aiPrompt}
                onChangePrompt={(val) => {
                  userEditedPromptRef.current = true;
                  setAiPrompt(val);
                }}
                generating={generating}
                queuedCount={queuedTurns.length}
                exporting={exporting}
                renderProgress={renderProgress}
                status={status}
                actionError={actionError}
                hasContent={hasContent}
                isDirty={isDirty}
                agentModels={agentModels}
                selectedModelId={selectedModelId}
                onSelectModelId={handleSelectModelId}
                selectedThinking={selectedThinking}
                onSelectThinking={handleSelectThinking}
                selectedStyleKey={selectedStyleKey}
                onSelectStyleKey={setSelectedStyleKey}
                connectedInputs={connectedInputs}
                attachedRefs={attachedRefs}
                attachingRef={attachingRef}
                attachError={attachError}
                onClearAttachError={() => setAttachError(null)}
                onClearActionError={() => setActionError(null)}
                onAttachFiles={(files) => void handleAttachReferences(files)}
                onRemoveRef={(id) => {
                  setAttachError(null);
                  setAttachedRefs((prev) => {
                    const next = prev.filter((item) => item.id !== id);
                    attachedRefsRef.current = next;
                    return next;
                  });
                }}
                onChangeDimensions={(w, h) =>
                  commitDraft((prev) => applyMotionCanvasDimensions(prev, w, h))
                }
                onChangeDuration={handleChangeDuration}
                onToggleTransparent={(next) =>
                  commitDraft((prev) => applyMotionTransparentBackground(prev, next))
                }
                onChangeThemeColor={handleChangeThemeColor}
                onChangeAudioMix={handleChangeAudioMix}
                onSubmit={() => void handleUnifiedAiSubmit()}
                onStop={handleStopChat}
                readOnly={saving}
              />
            )}
          </aside>

          <div className="cw-m2-card cw-m2-preview-card">
            <div className="cw-m2-stage-viewport">
              <div
                className="cw-motion-canvas-stage"
                style={
                  {
                    "--stage-aspect": `${draft.width / Math.max(1, draft.height)}`,
                  } as CSSProperties
                }
              >
                {hasContent && draft.web && (
                  <MotionWebStage
                    web={draft.web}
                    duration={safeDuration}
                    fps={safeFps}
                    time={time}
                    playing={playing}
                    disabled={saving}
                    readOnly={generating}
                    clips={webClips}
                    mediaBindings={mediaBindings}
                    localFonts={localFonts}
                    selectedIds={selectedElementIds}
                    hoveredId={hoveredElementId}
                    onSelectIds={(ids) => handleSelectElementIds(ids, false)}
                    onHover={setHoveredElementId}
                    onPatchClip={handlePatchClip}
                    onPatchClips={handlePatchClips}
                    onDuplicateClip={handleDuplicateClip}
                    onDeleteClips={handleDeleteClips}
                    onUpdateNestedText={handleUpdateNestedText}
                    onComputedStylesChange={setComputedStyles}
                    onInlineEditingChange={setInlineEditing}
                    onScriptErrorChange={setStageScriptError}
                  />
                )}
              </div>

              {!hasContent && (
                <div className="cw-motion-empty-stage">
                  <strong>{t("motion.editor.emptyStageTitle")}</strong>
                  <p>{t("motion.studio.emptyStageHint")}</p>
                  <button
                    type="button"
                    className="cw-motion-empty-cta"
                    onClick={loadInteractiveTemplate}
                  >
                    {t("motion.editor.loadInteractive")}
                  </button>
                </div>
              )}

              {actionError && <div className="cw-motion-error">{actionError}</div>}
            </div>

            <div className="cw-m2-player-controls">
              <TooltipButton
                type="button"
                className="cw-m2-player-btn"
                disabled={!hasContent || saving}
                aria-label={playing ? t("motion.editor.pause") : t("motion.editor.play")}
                label={playing ? t("motion.editor.pause") : t("motion.editor.play")}
                onClick={handleTogglePlay}
              >
                <CanvasIcon name={playing ? "pause" : "play"} size={14} />
              </TooltipButton>

              <TooltipButton
                type="button"
                className="cw-m2-player-btn"
                disabled={!hasContent || saving || time <= 0.001}
                aria-label={t("motion.studio.prevFrame")}
                label={t("motion.studio.prevFrame")}
                onClick={() => handleSeek(time - frameStep)}
              >
                <CanvasIcon name="chevronLeft" size={14} />
              </TooltipButton>

              <span className="cw-m2-player-time">
                <strong>{time.toFixed(2)}</strong>
                <span>
                  {" "}
                  / {safeDuration.toFixed(2)} {t("motion.studio.secondsUnit")}
                </span>
              </span>

              <TooltipButton
                type="button"
                className="cw-m2-player-btn"
                disabled={!hasContent || saving || time >= safeDuration - 0.001}
                aria-label={t("motion.studio.nextFrame")}
                label={t("motion.studio.nextFrame")}
                onClick={() => handleSeek(time + frameStep)}
              >
                <CanvasIcon name="chevronRight" size={14} />
              </TooltipButton>

              <input
                type="range"
                className="cw-m2-white-range"
                aria-label={t("motion.studio.progressLabel")}
                min={0}
                max={safeDuration}
                step={Number(frameStep.toFixed(4))}
                value={clamp(time, 0, safeDuration)}
                disabled={!hasContent || saving}
                style={{ "--range-progress": `${progressPct}%` } as CSSProperties}
                onChange={(e) => handleSeek(Number(e.target.value))}
              />
            </div>
          </div>
        </div>

        <div
          className={`cw-m2-split-resizer${resizingSplit === "timeline" ? " is-dragging" : ""}`}
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("motion.studio.resizeTimeline")}
          title={t("motion.studio.resizeTimeline")}
          data-timeline-resizer="true"
          onPointerDown={handleStartTimelineResize}
          onDoubleClick={handleResetTimelineResize}
        />

        <div
          ref={(el) => {
            timelineDockRef.current = el;
          }}
          style={timelineHeight !== null ? { height: `${timelineHeight}px`, flex: "none", display: "flex", flexDirection: "column" } : { display: "flex", flexDirection: "column", flex: "none" }}
        >
          <MotionClipTrackPanel
            draft={draft}
            clips={webClips}
            time={time}
            busy={editLocked}
            selectedElementIds={selectedElementIds}
            hoveredElementId={hoveredElementId}
            computedStyles={computedStyles}
            canUndo={historyMeta.canUndo}
            canRedo={historyMeta.canRedo}
            connectedImages={connectedImages}
            connectedVideos={connectedVideos}
            onSeek={handleSeek}
            onUndo={handleUndo}
            onRedo={handleRedo}
            onSelectIds={handleSelectElementIds}
            onHover={setHoveredElementId}
            onPatchClip={handlePatchClip}
            onSplitSelected={handleSplitSelected}
            onInsertText={handleInsertText}
            onInsertMedia={handleInsertMedia}
            onChangeDuration={handleChangeDuration}
          />
        </div>

        <MotionAdvancedDrawer
          open={advancedOpen}
          activeTab={advancedTab}
          onChangeTab={setAdvancedTab}
          onClose={() => setAdvancedOpen(false)}
          draft={draft}
          busy={editLocked}
          saving={saving}
          generating={generating}
          chatMessages={chatMessages}
          queuedTurns={queuedTurns}
          aiPrompt={aiPrompt}
          onChangePrompt={(val) => {
            userEditedPromptRef.current = true;
            setAiPrompt(val);
          }}
          selectedClips={selectedClips}
          onClearSelectedClips={() => setSelectedElementIds([])}
          selectedStyleKey={selectedStyleKey}
          activeStyleLabel={activeStylePreset ? t(activeStylePreset.labelKey) : null}
          onClearStyle={() => setSelectedStyleKey(null)}
          connectedInputs={connectedInputs}
          connectedTextsCount={connectedTexts.length}
          connectedImagesCount={connectedImages.length}
          connectedVideosCount={connectedVideos.length}
          connectedAudiosCount={connectedAudios.length}
          attachedRefs={attachedRefs}
          attachingRef={attachingRef}
          attachError={attachError}
          onClearAttachError={() => setAttachError(null)}
          onAttachFiles={(files) => void handleAttachReferences(files)}
          onRemoveRef={(id) => {
            setAttachError(null);
            setAttachedRefs((prev) => {
              const next = prev.filter((item) => item.id !== id);
              attachedRefsRef.current = next;
              return next;
            });
          }}
          agentModels={agentModels}
          selectedModelId={selectedModelId}
          onSelectModelId={handleSelectModelId}
          selectedThinking={selectedThinking}
          onSelectThinking={handleSelectThinking}
          canSubmitAi={canSubmitAi}
          canQueueAi={canQueueAi}
          onSubmitAi={() => void handleUnifiedAiSubmit()}
          onStopAi={handleStopChat}
          onNewChat={() => void handleNewChat()}
          onRunQueuedTurn={handleRunQueuedTurn}
          onRemoveQueuedTurn={handleRemoveQueuedTurn}
          onApplySource={handleApplySource}
        />

        {confirmCloseOpen && (
          <div
            className="cw-motion-confirm-backdrop"
            data-motion-unsaved-dialog="true"
            role="alertdialog"
            aria-modal="true"
            aria-label={t("motion.editor.unsavedTitle")}
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              if (e.target === e.currentTarget && !saving) setConfirmCloseOpen(false);
            }}
          >
            <div className="cw-motion-confirm-card">
              <h3>{t("motion.editor.unsavedTitle")}</h3>
              <p>{t("motion.editor.unsavedBody")}</p>
              {actionError && <div className="cw-motion-error">{actionError}</div>}
              <div className="cw-motion-confirm-actions">
                <button
                  type="button"
                  data-motion-unsaved-keep="true"
                  disabled={saving}
                  onClick={() => setConfirmCloseOpen(false)}
                >
                  {t("motion.editor.keepEditing")}
                </button>
                <button
                  type="button"
                  className="is-danger"
                  data-motion-unsaved-discard="true"
                  disabled={saving}
                  onClick={() => {
                    setConfirmCloseOpen(false);
                    discardMotionRunIfIdle(runKey);
                    onClose();
                  }}
                >
                  {t("motion.editor.discardClose")}
                </button>
                <button
                  type="button"
                  className="is-primary"
                  data-motion-unsaved-save="true"
                  disabled={saving}
                  onClick={() => void handleSave(true)}
                >
                  {saving ? t("motion.editor.saving") : t("motion.editor.saveAndClose")}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
