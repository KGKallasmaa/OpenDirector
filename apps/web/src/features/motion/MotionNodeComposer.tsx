import { useEffect, useMemo, useRef, useState } from "react";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { ModelConfig } from "../../backend/rules.ts";
import type { CanvasNode } from "../providers/model.ts";
import type { SettingsModelKind } from "../providers/ModelServiceForm";
import { GenerationComposerShell } from "../canvas/GenerationComposerShell.tsx";
import type { WorkspaceRuntime } from "../canvas/workspace/runtimeTypes.ts";
import {
  copyMotion,
  defaultMotionData,
  type MotionData,
  type MotionStylePresetKey,
} from "./motionPresets.ts";
import {
  listMotionAgentModels,
  type MotionAgentModelOption,
  type MotionThinkingEffort,
} from "./motionGenerate.ts";
import { hasWebMotionContent } from "./motionWebDoc.ts";
import {
  attachMotionRun,
  buildPersistableMotionData,
  detachMotionRunIfIdle,
  enqueueMotionAiTurn,
  motionPersistSignature,
  motionRunKey,
  startMotionAiTurn,
  stopMotionAiTurn,
  syncMotionRunPersisted,
  updateMotionRun,
  useMotionRunSnapshot,
  type MotionAiRunEnv,
  type MotionChatAttachment,
  type MotionNodeRunSnapshot,
  type QueuedMotionTurn,
} from "./motionRunStore.ts";
import { captureReferenceMediaAsJpeg } from "./referenceMedia.ts";
import {
  applyMotionCanvasDimensions,
  applyMotionDuration,
  applyMotionTransparentBackground,
  buildMotionLiveTextOverrides,
  commitMotionComposerDraft,
  loadSavedMotionModelId,
  loadSavedMotionThinking,
  MAX_MOTION_REFERENCE_IMAGES,
  resolveMotionConnectedInputs,
  saveMotionModelId,
  saveMotionThinking,
} from "./motionCanvasHelpers.ts";
import { MotionGenerationForm } from "./MotionGenerationForm.tsx";
import "./motion-node-composer.css";

export interface MotionNodeComposerProps {
  node: CanvasNode;
  rt: WorkspaceRuntime;
  readOnly: boolean;
  expanded: boolean;
  onOpenModelSettings: (kind: SettingsModelKind | null) => void;
}

export function MotionNodeComposer({
  node,
  rt,
  readOnly,
  expanded,
  onOpenModelSettings,
}: MotionNodeComposerProps) {
  const { t, locale } = useI18n();
  const projectId = rt.doc.id;
  const runKey = motionRunKey(projectId, node.id);
  const composerRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);

  const initialSnapRef = useRef<MotionNodeRunSnapshot | null>(null);
  if (!initialSnapRef.current || initialSnapRef.current.key !== runKey) {
    const persistedMotion = node.data.motion
      ? copyMotion(node.data.motion)
      : defaultMotionData();
    initialSnapRef.current = attachMotionRun({
      projectId,
      nodeId: node.id,
      persistedMotion,
    });
  }
  const runSnap = useMotionRunSnapshot(runKey) ?? initialSnapRef.current;

  useEffect(() => {
    mountedRef.current = true;
    const persistedMotion = node.data.motion
      ? copyMotion(node.data.motion)
      : defaultMotionData();
    attachMotionRun({
      projectId,
      nodeId: node.id,
      persistedMotion,
      notify: true,
    });
    return () => {
      mountedRef.current = false;
      detachMotionRunIfIdle(runKey);
    };
  }, [projectId, node.id, runKey]);

  const persistedSig = useMemo(
    () =>
      node.data.motion
        ? motionPersistSignature(node.data.motion)
        : "",
    [node.data.motion],
  );
  useEffect(() => {
    if (!node.data.motion) return;
    syncMotionRunPersisted({
      projectId,
      nodeId: node.id,
      persistedMotion: copyMotion(node.data.motion),
      notify: true,
    });
  }, [projectId, node.id, persistedSig]);

  const fallbackModels = useMemo<MotionAgentModelOption[]>(
    () =>
      (rt.backendCatalog.models as readonly ModelConfig[])
        .filter((model) => model.kind === "agent")
        .map((model) => ({
          id: model.id,
          modelId: model.modelId,
          inputModalities: model.inputModalities ?? undefined,
        })),
    [rt.backendCatalog.models],
  );
  const [agentModels, setAgentModels] = useState<MotionAgentModelOption[]>(fallbackModels);
  const [selectedModelId, setSelectedModelId] = useState<string>(() =>
    loadSavedMotionModelId(),
  );
  const [selectedThinking, setSelectedThinking] = useState<MotionThinkingEffort>(
    () => loadSavedMotionThinking(),
  );
  const [attachingRef, setAttachingRef] = useState(false);
  const [attachError, setAttachError] = useState<string | null>(null);
  const [paramsOpen, setParamsOpen] = useState(false);

  useEffect(() => {
    setParamsOpen(false);
  }, [node.id]);

  useEffect(() => {
    if (fallbackModels.length > 0 && agentModels.length === 0) {
      setAgentModels(fallbackModels);
    }
  }, [fallbackModels, agentModels.length]);

  useEffect(() => {
    const controller = new AbortController();
    void listMotionAgentModels(controller.signal)
      .then((models) => {
        if (!mountedRef.current) return;
        setAgentModels(models.length > 0 ? models : fallbackModels);
      })
      .catch(() => {
        if (!mountedRef.current) return;
        setAgentModels(fallbackModels);
      });
    return () => controller.abort();
  }, [projectId, node.id]);

  useEffect(() => {
    if (agentModels.length === 0) return;
    const valid = agentModels.some((model) => model.id === selectedModelId);
    if (!valid) {
      const preferred =
        rt.assistantModels.agent &&
        agentModels.some((model) => model.id === rt.assistantModels.agent)
          ? rt.assistantModels.agent
          : agentModels[0].id;
      setSelectedModelId(preferred);
    }
  }, [agentModels, selectedModelId, rt.assistantModels.agent]);

  const liveTextOverrides = useMemo(
    () => buildMotionLiveTextOverrides(rt.doc, node.id),
    [rt.doc.nodes, rt.doc.edges, node.id],
  );
  const connectedInputs = useMemo(
    () => resolveMotionConnectedInputs(runSnap.draft.inputs, liveTextOverrides),
    [runSnap.draft.inputs, liveTextOverrides],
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

  const persistDraftUpdate = async (updater: (prev: MotionData) => MotionData) => {
    if (readOnly) return;
    await commitMotionComposerDraft({
      projectId,
      nodeId: node.id,
      updater,
      t,
      commitNodeMotion: rt.commitNodeMotion,
    });
  };

  const handleAttachFiles = async (files: File[]) => {
    if (readOnly || attachingRef || files.length === 0) return;
    const remaining = MAX_MOTION_REFERENCE_IMAGES - runSnap.attachedRefs.length;
    if (remaining <= 0) {
      setAttachError(
        t("motion.chat.attachLimitReached", { max: MAX_MOTION_REFERENCE_IMAGES }),
      );
      return;
    }
    const batch = files.slice(0, remaining);
    const hitLimit = files.length > remaining;
    setAttachingRef(true);
    setAttachError(null);
    const added: MotionChatAttachment[] = [];
    let failedCount = 0;
    try {
      for (const file of batch) {
        const isVideo = file.type.startsWith("video/");
        const fallbackName = isVideo ? "reference-frame.jpg" : "reference.png";
        const displayName =
          (file.name || fallbackName).trim().slice(0, 48) || fallbackName;
        try {
          const { refImageDataUrl, thumbDataUrl, svgSource } =
            await captureReferenceMediaAsJpeg(file, isVideo);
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
        updateMotionRun(runKey, (state) => ({
          ...state,
          attachedRefs: [...state.attachedRefs, ...added].slice(
            0,
            MAX_MOTION_REFERENCE_IMAGES,
          ),
        }));
      }
      if (failedCount > 0) {
        setAttachError(t("motion.chat.attachFailed"));
      } else if (hitLimit) {
        setAttachError(
          t("motion.chat.attachLimitReached", { max: MAX_MOTION_REFERENCE_IMAGES }),
        );
      }
    } finally {
      if (mountedRef.current) setAttachingRef(false);
    }
  };

  const handleSubmit = () => {
    if (readOnly || runSnap.renderProgress !== null) return;
    const promptText = runSnap.aiPrompt.trim();
    if (
      !promptText &&
      !runSnap.selectedStyleKey &&
      runSnap.attachedRefs.length === 0
    ) {
      return;
    }
    if (agentModels.length === 0) return;

    const turn: QueuedMotionTurn = {
      id: `turn-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`,
      prompt: promptText,
      refs: [...runSnap.attachedRefs],
      styleKey: runSnap.selectedStyleKey,
      selectedIds: [],
      modelId: selectedModelId || agentModels[0]?.id || "",
      thinking: selectedThinking,
    };

    if (runSnap.generating) {
      enqueueMotionAiTurn(runKey, turn);
      return;
    }

    updateMotionRun(runKey, (state) => ({
      ...state,
      aiPrompt: "",
      attachedRefs: [],
      actionError: null,
      status: null,
    }));

    const env: MotionAiRunEnv = {
      projectId,
      locale,
      t,
      agentModels,
      connectedInputs,
      connectedImages,
      connectedVideos,
      connectedAudios,
      stageScriptError: null,
      persistMotion: (motion) =>
        rt.commitNodeMotion(projectId, node.id, motion, { silent: true }),
    };
    void startMotionAiTurn(runKey, turn, env);
  };

  const handleSelectModelId = (id: string) => {
    setSelectedModelId(id);
    saveMotionModelId(id);
  };

  const handleSelectThinking = (thinking: MotionThinkingEffort) => {
    setSelectedThinking(thinking);
    saveMotionThinking(thinking);
  };

  const handleSelectStyleKey = (key: MotionStylePresetKey | null) => {
    updateMotionRun(runKey, (state) =>
      state.selectedStyleKey === key ? state : { ...state, selectedStyleKey: key },
    );
  };

  return (
    <GenerationComposerShell
      composerRef={composerRef}
      label={t("generation.composer.title", { title: node.data.title })}
      running={runSnap.generating}
      onEscape={() => {
        if (paramsOpen) setParamsOpen(false);
        else if (expanded) rt.setExpandedComposerId(null);
      }}
    >
      <MotionGenerationForm
        variant="canvas"
        composerRef={composerRef}
        paramsOpen={paramsOpen}
        onParamsOpenChange={setParamsOpen}
        draft={runSnap.draft}
        prompt={runSnap.aiPrompt}
        onChangePrompt={(value) =>
          updateMotionRun(runKey, (state) =>
            state.aiPrompt === value ? state : { ...state, aiPrompt: value },
          )
        }
        generating={runSnap.generating}
        queuedCount={runSnap.queuedTurns.length}
        exporting={runSnap.renderProgress !== null}
        renderProgress={runSnap.renderProgress}
        status={runSnap.status}
        actionError={runSnap.actionError}
        hasContent={hasWebMotionContent(runSnap.draft.web)}
        agentModels={agentModels}
        selectedModelId={selectedModelId}
        onSelectModelId={handleSelectModelId}
        selectedThinking={selectedThinking}
        onSelectThinking={handleSelectThinking}
        selectedStyleKey={runSnap.selectedStyleKey}
        onSelectStyleKey={handleSelectStyleKey}
        connectedInputs={connectedInputs}
        attachedRefs={runSnap.attachedRefs}
        attachingRef={attachingRef}
        attachError={attachError}
        onClearAttachError={() => setAttachError(null)}
        onClearActionError={() =>
          updateMotionRun(runKey, (state) => ({ ...state, actionError: null }))
        }
        onAttachFiles={(files) => void handleAttachFiles(files)}
        onRemoveRef={(id) =>
          updateMotionRun(runKey, (state) => ({
            ...state,
            attachedRefs: state.attachedRefs.filter((item) => item.id !== id),
          }))
        }
        onChangeDimensions={(w, h) =>
          void persistDraftUpdate((prev) => applyMotionCanvasDimensions(prev, w, h))
        }
        onChangeDuration={(dur) =>
          void persistDraftUpdate((prev) => applyMotionDuration(prev, dur))
        }
        onToggleTransparent={(transparent) =>
          void persistDraftUpdate((prev) =>
            applyMotionTransparentBackground(prev, transparent),
          )
        }
        onSubmit={handleSubmit}
        onStop={() => stopMotionAiTurn(runKey)}
        onOpenModelSettings={() => onOpenModelSettings("agent")}
        readOnly={readOnly}
        expanded={expanded}
      />
    </GenerationComposerShell>
  );
}
