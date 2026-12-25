import {
  useEffect,
  useRef,
  useState,
  type ClipboardEvent,
  type KeyboardEvent,
  type RefObject,
} from "react";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/types.ts";
import { CanvasIcon } from "../canvas/CanvasIcon.tsx";
import { ComposerPopover } from "../canvas/ComposerPopover.tsx";
import { TooltipButton } from "../canvas/TooltipButton.tsx";
import {
  MOTION_STYLE_PRESETS,
  type MotionData,
  type MotionInputData,
  type MotionStylePresetKey,
} from "./motionPresets.ts";
import type {
  MotionAgentModelOption,
  MotionThinkingEffort,
} from "./motionGenerate.ts";
import type { MotionChatAttachment } from "./motionRunStore.ts";
import {
  MAX_MOTION_REFERENCE_IMAGES,
  MOTION_DURATION_PRESETS,
  MOTION_THINKING_OPTIONS,
  STUDIO_RATIO_PRESETS,
} from "./motionCanvasHelpers.ts";

export interface MotionGenerationFormProps {
  variant: "canvas" | "editor";
  composerRef?: RefObject<HTMLDivElement | null>;
  paramsOpen?: boolean;
  onParamsOpenChange?: (open: boolean) => void;
  draft: MotionData;
  prompt: string;
  onChangePrompt: (value: string) => void;
  generating: boolean;
  queuedCount: number;
  exporting: boolean;
  renderProgress: number | null;
  status: string | null;
  actionError: string | null;
  hasContent: boolean;
  isDirty?: boolean;
  agentModels: readonly MotionAgentModelOption[];
  selectedModelId: string;
  onSelectModelId: (id: string) => void;
  selectedThinking: MotionThinkingEffort;
  onSelectThinking: (thinking: MotionThinkingEffort) => void;
  selectedStyleKey: MotionStylePresetKey | null;
  onSelectStyleKey: (key: MotionStylePresetKey | null) => void;
  connectedInputs: readonly MotionInputData[];
  attachedRefs: readonly MotionChatAttachment[];
  attachingRef: boolean;
  attachError: string | null;
  onClearAttachError?: () => void;
  onClearActionError?: () => void;
  onAttachFiles: (files: File[]) => void;
  onRemoveRef: (id: string) => void;
  onChangeDimensions: (width: number, height: number) => void;
  onChangeDuration: (duration: number) => void;
  onToggleTransparent: (transparent: boolean) => void;
  onChangeThemeColor?: (
    key: "background" | "backgroundGradientTo" | "accentColor" | "textColor",
    value: string,
  ) => void;
  onChangeAudioMix?: (patch: { audioVolume?: number; videoAudioVolume?: number }) => void;
  onSubmit: () => void;
  onStop: () => void;
  onOpenModelSettings?: () => void;
  readOnly?: boolean;
  expanded?: boolean;
}

const THINKING_SHORT_KEYS: Record<MotionThinkingEffort, MessageKey> = {
  auto: "common.auto",
  off: "motion.composer.thinkingOff",
  low: "generation.thinking.low",
  medium: "generation.thinking.medium",
  high: "generation.thinking.high",
};

function isSupportedRefFile(file: File): boolean {
  return (
    file.type.startsWith("image/") ||
    file.type.startsWith("video/") ||
    /\.svg$/i.test(file.name || "")
  );
}

function inputKindIcon(kind: MotionInputData["resource"]["kind"]): string {
  if (kind === "image") return "image";
  if (kind === "video") return "video";
  if (kind === "audio") return "audio";
  return "text";
}

export function MotionGenerationForm({
  variant,
  composerRef,
  paramsOpen: controlledParamsOpen,
  onParamsOpenChange,
  draft,
  prompt,
  onChangePrompt,
  generating,
  queuedCount,
  exporting,
  renderProgress,
  status,
  actionError,
  hasContent,
  isDirty = false,
  agentModels,
  selectedModelId,
  onSelectModelId,
  selectedThinking,
  onSelectThinking,
  selectedStyleKey,
  onSelectStyleKey,
  connectedInputs,
  attachedRefs,
  attachingRef,
  attachError,
  onClearAttachError,
  onClearActionError,
  onAttachFiles,
  onRemoveRef,
  onChangeDimensions,
  onChangeDuration,
  onToggleTransparent,
  onChangeThemeColor,
  onChangeAudioMix,
  onSubmit,
  onStop,
  onOpenModelSettings,
  readOnly = false,
}: MotionGenerationFormProps) {
  const { t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const paramsAnchorRef = useRef<HTMLButtonElement | null>(null);
  const [internalParamsOpen, setInternalParamsOpen] = useState(false);
  const [durationDraft, setDurationDraft] = useState<string | null>(null);

  const paramsOpen =
    controlledParamsOpen !== undefined ? controlledParamsOpen : internalParamsOpen;
  const setParamsOpen = (next: boolean) => {
    if (onParamsOpenChange) onParamsOpenChange(next);
    else setInternalParamsOpen(next);
  };

  useEffect(() => {
    if (readOnly || exporting) setParamsOpen(false);
  }, [readOnly, exporting]);

  const safeDuration =
    typeof draft.duration === "number" &&
    Number.isFinite(draft.duration) &&
    draft.duration > 0
      ? draft.duration
      : 6;
  const transparent = Boolean(draft.web?.transparentBackground);
  const ratioValue = `${draft.width}x${draft.height}`;
  const matchedPreset = STUDIO_RATIO_PRESETS.find((item) => item.key === ratioValue);
  const ratioSummary = matchedPreset ? matchedPreset.label : `${draft.width}×${draft.height}`;
  const effectiveModelId = selectedModelId || agentModels[0]?.id || "";
  const controlsDisabled = readOnly || exporting;
  const canSubmitPrompt =
    Boolean(prompt.trim() || selectedStyleKey || attachedRefs.length > 0) &&
    agentModels.length > 0 &&
    !controlsDisabled;
  const atRefLimit = attachedRefs.length >= MAX_MOTION_REFERENCE_IMAGES;

  const handleKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>) => {
    if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
      event.preventDefault();
      if (canSubmitPrompt) onSubmit();
    }
  };

  const handlePaste = (event: ClipboardEvent<HTMLTextAreaElement>) => {
    if (controlsDisabled || attachingRef) return;
    const dt = event.clipboardData;
    if (!dt) return;
    const files: File[] = [];
    if (dt.files?.length) {
      for (const file of Array.from(dt.files)) {
        if (isSupportedRefFile(file)) files.push(file);
      }
    }
    if (files.length === 0) return;
    event.preventDefault();
    onAttachFiles(files);
  };

  const commitDurationDraft = (raw: string) => {
    setDurationDraft(null);
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) {
      onChangeDuration(parsed);
    }
  };

  const showRefsRow = connectedInputs.length > 0 || attachedRefs.length > 0;
  const statusText = actionError
    ? actionError
    : attachError
      ? attachError
      : exporting && renderProgress !== null
        ? t("motion.card.exporting", { percent: renderProgress })
        : generating
          ? queuedCount > 0
            ? t("motion.card.aiGeneratingQueued", { count: queuedCount })
            : t("motion.card.aiGenerating")
          : queuedCount > 0
            ? t("motion.card.aiQueuedOnly", { count: queuedCount })
            : status;
  const hasErrorStatus = Boolean(actionError || attachError);
  const parameterSummary = transparent
    ? `${ratioSummary} · ${safeDuration}s · ${t("motion.composer.transparent")}`
    : `${ratioSummary} · ${safeDuration}s`;

  const hiddenFileInput = (
    <input
      ref={fileInputRef}
      type="file"
      accept="image/*,video/*,.svg"
      multiple
      hidden
      onChange={(event) => {
        const files = Array.from(event.target.files ?? []);
        event.target.value = "";
        if (files.length > 0) onAttachFiles(files);
      }}
    />
  );

  if (variant === "canvas") {
    return (
      <>
        <div className="cw-composer-body" data-motion-form="canvas">
          {showRefsRow && (
            <div className="cw-reference-strip cw-motion-reference-strip" data-motion-ref-strip="true">
              <TooltipButton
                type="button"
                className="cw-add-reference"
                disabled={controlsDisabled || attachingRef || atRefLimit}
                aria-label={t("motion.chat.attachRefTip")}
                label={t("motion.chat.attachRefTip")}
                onClick={() => fileInputRef.current?.click()}
              >
                <CanvasIcon name="plus" size={20} />
              </TooltipButton>
              {connectedInputs.map((entry) => (
                <div
                  key={`in-${entry.id}`}
                  className="cw-motion-ref-tile is-connected"
                  title={entry.resource.title}
                >
                  <CanvasIcon name={inputKindIcon(entry.resource.kind)} size={15} />
                  <span>{entry.resource.title}</span>
                </div>
              ))}
              {attachedRefs.map((ref) => (
                <div
                  key={ref.id}
                  className="cw-motion-ref-tile is-upload"
                  title={ref.name}
                >
                  <img src={ref.thumbDataUrl} alt={ref.name} />
                  <button
                    type="button"
                    className="cw-motion-ref-tile-remove"
                    disabled={controlsDisabled}
                    aria-label={t("motion.composer.removeRef")}
                    onClick={() => onRemoveRef(ref.id)}
                  >
                    <CanvasIcon name="close" size={11} />
                  </button>
                </div>
              ))}
            </div>
          )}

          <textarea
            className="cw-prompt-input cw-motion-canvas-prompt"
            disabled={controlsDisabled}
            value={prompt}
            placeholder={
              hasContent
                ? t("motion.composer.promptPlaceholderRefine")
                : t("motion.composer.promptPlaceholder")
            }
            aria-label={t("motion.composer.promptLabel")}
            onChange={(event) => onChangePrompt(event.target.value)}
            onKeyDown={handleKeyDown}
            onPaste={handlePaste}
          />
        </div>

        {statusText && (
          <div
            className={`cw-composer-provider-note cw-motion-provider-note${hasErrorStatus ? " is-error" : ""}`}
            role={hasErrorStatus ? "alert" : "status"}
            data-motion-status-bar="true"
          >
            <span>{statusText}</span>
            {actionError && onClearActionError && (
              <button
                type="button"
                className="cw-motion-status-dismiss"
                aria-label={t("common.close")}
                onClick={onClearActionError}
              >
                <CanvasIcon name="close" size={12} />
              </button>
            )}
            {!actionError && attachError && onClearAttachError && (
              <button
                type="button"
                className="cw-motion-status-dismiss"
                aria-label={t("common.close")}
                onClick={onClearAttachError}
              >
                <CanvasIcon name="close" size={12} />
              </button>
            )}
          </div>
        )}

        <div className="cw-composer-footer">
          <div className="cw-composer-options">
            {agentModels.length > 0 ? (
              <div className="cw-model-select">
                <select
                  aria-label={t("motion.ai.modelLabel")}
                  value={effectiveModelId}
                  disabled={controlsDisabled}
                  onChange={(event) => onSelectModelId(event.target.value)}
                >
                  {agentModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.modelId}
                    </option>
                  ))}
                </select>
                <CanvasIcon name="chevronDown" size={12} />
              </div>
            ) : onOpenModelSettings ? (
              <button
                type="button"
                className="cw-parameter-trigger cw-model-setup-trigger"
                disabled={controlsDisabled}
                onClick={onOpenModelSettings}
              >
                <CanvasIcon name="model" size={15} />
                <span>{t("motion.composer.configureModel")}</span>
              </button>
            ) : (
              <span className="cw-motion-empty-model">
                {t("motion.composer.noModel")}
              </span>
            )}

            <button
              ref={paramsAnchorRef}
              type="button"
              className={`cw-parameter-trigger${paramsOpen ? " cw-is-active" : ""}`}
              data-motion-params-trigger="true"
              aria-label={t("motion.composer.parametersTitle")}
              aria-expanded={paramsOpen}
              disabled={controlsDisabled}
              onClick={() => setParamsOpen(!paramsOpen)}
            >
              <CanvasIcon name="sliders" size={15} />
              <span>{parameterSummary}</span>
            </button>

            <div className="cw-generation-mode-controls">
              <span className="cw-preset-select">
                <select
                  aria-label={t("motion.composer.styleLabel")}
                  value={selectedStyleKey ?? ""}
                  disabled={controlsDisabled}
                  onChange={(event) =>
                    onSelectStyleKey(
                      (event.target.value || null) as MotionStylePresetKey | null,
                    )
                  }
                >
                  <option value="">{t("motion.composer.styleAuto")}</option>
                  {MOTION_STYLE_PRESETS.map((preset) => (
                    <option key={preset.textKey} value={preset.textKey}>
                      {t(preset.labelKey)}
                    </option>
                  ))}
                </select>
              </span>
            </div>

            {hiddenFileInput}
            {!showRefsRow && (
              <TooltipButton
                type="button"
                className="cw-reference-trigger"
                aria-label={t("motion.chat.attachRefTip")}
                label={t("motion.chat.attachRefTip")}
                disabled={controlsDisabled || attachingRef || atRefLimit}
                onClick={() => fileInputRef.current?.click()}
              >
                <CanvasIcon name="plus" size={16} />
              </TooltipButton>
            )}
          </div>

          <div className="cw-motion-submit-group">
            {generating && canSubmitPrompt && (
              <TooltipButton
                type="button"
                className="cw-motion-queue-btn"
                aria-label={t("motion.chat.queue")}
                label={t("motion.chat.queueTip")}
                onClick={onSubmit}
              >
                <CanvasIcon name="plus" size={16} />
              </TooltipButton>
            )}
            <TooltipButton
              type="button"
              className={`cw-run-button${generating ? " cw-run-button-cancel" : ""}`}
              data-motion-submit="true"
              aria-label={
                generating
                  ? t("motion.chat.stop")
                  : hasContent
                    ? t("motion.composer.refine")
                    : t("motion.composer.generate")
              }
              label={
                generating
                  ? t("motion.chat.stop")
                  : agentModels.length === 0
                    ? t("motion.composer.noModel")
                    : hasContent
                      ? t("motion.composer.refine")
                      : t("motion.composer.generate")
              }
              disabled={!generating && !canSubmitPrompt}
              onClick={generating ? onStop : onSubmit}
            >
              <CanvasIcon name={generating ? "stop" : "arrowUp"} size={20} />
            </TooltipButton>
          </div>
        </div>

        {paramsOpen && (
          <ComposerPopover
            anchor={paramsAnchorRef.current}
            composer={composerRef?.current ?? null}
            onClose={() => setParamsOpen(false)}
            className="cw-parameters-popover cw-motion-parameters-popover"
            label={t("motion.composer.parametersTitle")}
          >
            <div className="cw-popover-heading">
              <strong>{t("motion.composer.parametersTitle")}</strong>
              <button
                type="button"
                className="cw-icon-button"
                aria-label={t("generation.options.close")}
                onClick={() => setParamsOpen(false)}
              >
                <CanvasIcon name="close" size={15} />
              </button>
            </div>

            <div className="cw-parameter-section">
              <span className="cw-field-label">{t("motion.studio.ratio")}</span>
              <div className="cw-motion-popover-grid">
                {STUDIO_RATIO_PRESETS.map((preset) => (
                  <button
                    key={preset.key}
                    type="button"
                    className={ratioValue === preset.key ? "cw-is-active" : undefined}
                    disabled={controlsDisabled}
                    onClick={() => onChangeDimensions(preset.w, preset.h)}
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            <div className="cw-parameter-section">
              <span className="cw-field-label">{t("motion.composer.durationLabel")}</span>
              <div className="cw-motion-duration-row">
                <div className="cw-segment-options">
                  {MOTION_DURATION_PRESETS.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      className={
                        Math.abs(safeDuration - sec) < 0.05 ? "cw-is-active" : undefined
                      }
                      disabled={controlsDisabled}
                      onClick={() => onChangeDuration(sec)}
                    >
                      {sec}s
                    </button>
                  ))}
                </div>
                <label className="cw-motion-popover-duration-input">
                  <input
                    type="number"
                    aria-label={t("motion.composer.durationLabel")}
                    min={1}
                    max={300}
                    step={0.5}
                    disabled={controlsDisabled}
                    value={durationDraft ?? String(safeDuration)}
                    onChange={(event) => setDurationDraft(event.target.value)}
                    onBlur={(event) => commitDurationDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === "Enter") {
                        event.preventDefault();
                        commitDurationDraft(event.currentTarget.value);
                      }
                    }}
                  />
                  <span>s</span>
                </label>
              </div>
            </div>

            <div className="cw-parameter-section">
              <span className="cw-field-label">{t("motion.ai.thinkingLabel")}</span>
              <div className="cw-segment-options">
                {MOTION_THINKING_OPTIONS.map((opt) => (
                  <button
                    key={opt}
                    type="button"
                    className={selectedThinking === opt ? "cw-is-active" : undefined}
                    disabled={controlsDisabled}
                    onClick={() => onSelectThinking(opt)}
                  >
                    {t(THINKING_SHORT_KEYS[opt])}
                  </button>
                ))}
              </div>
            </div>

            <div className="cw-parameter-section">
              <div className="cw-preset-tune-row">
                <span>{t("motion.composer.transparent")}</span>
                <button
                  type="button"
                  role="switch"
                  aria-checked={transparent}
                  aria-label={t("motion.composer.transparent")}
                  data-motion-transparent-toggle="true"
                  className="cw-preset-tune-switch"
                  disabled={controlsDisabled}
                  onClick={() => onToggleTransparent(!transparent)}
                >
                  <span />
                </button>
              </div>
              <p className="cw-parameter-note">{t("motion.composer.transparentTip")}</p>
            </div>
          </ComposerPopover>
        )}
      </>
    );
  }

  const hasAudioConnections = connectedInputs.some(
    (entry) => entry.resource.kind === "audio" || entry.resource.kind === "video",
  );
  const audioVolume =
    typeof draft.audioVolume === "number" && Number.isFinite(draft.audioVolume)
      ? draft.audioVolume
      : 1;
  const videoAudioVolume =
    typeof draft.videoAudioVolume === "number" && Number.isFinite(draft.videoAudioVolume)
      ? draft.videoAudioVolume
      : 1;

  return (
    <div className="cw-m2-gen-panel" data-motion-form="editor">
      {hiddenFileInput}

      <div className="cw-m2-gen-refs" data-motion-ref-strip="true">
        {connectedInputs.map((entry) => (
          <span
            key={`in-${entry.id}`}
            className="cw-m2-gen-ref-chip"
            title={entry.resource.title}
          >
            <CanvasIcon name={inputKindIcon(entry.resource.kind)} size={14} />
            <span>{entry.resource.title}</span>
          </span>
        ))}
        {attachedRefs.map((ref) => (
          <span
            key={ref.id}
            className="cw-m2-gen-ref-chip is-upload"
            title={ref.name}
          >
            <img src={ref.thumbDataUrl} alt={ref.name} />
            <span>{ref.name}</span>
            <button
              type="button"
              disabled={controlsDisabled}
              aria-label={t("motion.composer.removeRef")}
              onClick={() => onRemoveRef(ref.id)}
            >
              <CanvasIcon name="close" size={12} />
            </button>
          </span>
        ))}
        <TooltipButton
          type="button"
          className="cw-m2-gen-add-ref"
          aria-label={t("motion.chat.attachRefTip")}
          label={t("motion.chat.attachRefTip")}
          disabled={controlsDisabled || attachingRef || atRefLimit}
          onClick={() => fileInputRef.current?.click()}
        >
          <CanvasIcon name="plus" size={16} />
        </TooltipButton>
      </div>

      <textarea
        className="cw-m2-gen-prompt"
        disabled={controlsDisabled}
        value={prompt}
        placeholder={
          hasContent
            ? t("motion.composer.promptPlaceholderRefine")
            : t("motion.composer.promptPlaceholder")
        }
        aria-label={t("motion.composer.promptLabel")}
        onChange={(event) => onChangePrompt(event.target.value)}
        onKeyDown={handleKeyDown}
        onPaste={handlePaste}
      />

      {statusText && (
        <div
          className={`cw-m2-gen-status-note${hasErrorStatus ? " is-error" : ""}`}
          role={hasErrorStatus ? "alert" : "status"}
          data-motion-status-bar="true"
        >
          <span>{statusText}</span>
          {actionError && onClearActionError && (
            <button
              type="button"
              className="cw-motion-status-dismiss"
              aria-label={t("common.close")}
              onClick={onClearActionError}
            >
              <CanvasIcon name="close" size={12} />
            </button>
          )}
        </div>
      )}

      {paramsOpen && (
        <div
          className="cw-m2-params-popover"
          data-motion-editor-params-popover="true"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="cw-m2-params-head">
            <span>{t("motion.composer.parametersTitle")}</span>
            <button
              type="button"
              aria-label={t("common.close")}
              onClick={() => setParamsOpen(false)}
            >
              <CanvasIcon name="close" size={14} />
            </button>
          </div>

          <div className="cw-m2-param-group">
            <span className="cw-m2-param-label">{t("motion.studio.ratio")}</span>
            <div className="cw-m2-param-pills">
              {STUDIO_RATIO_PRESETS.map((preset) => (
                <button
                  key={preset.key}
                  type="button"
                  className={ratioValue === preset.key ? "is-active" : undefined}
                  disabled={controlsDisabled}
                  onClick={() => onChangeDimensions(preset.w, preset.h)}
                >
                  {preset.label}
                </button>
              ))}
            </div>
          </div>

          <div className="cw-m2-param-group">
            <span className="cw-m2-param-label">{t("motion.composer.durationLabel")}</span>
            <div className="cw-motion-duration-row">
              <div className="cw-m2-param-pills" style={{ flex: 1 }}>
                {MOTION_DURATION_PRESETS.map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    className={
                      Math.abs(safeDuration - sec) < 0.05 ? "is-active" : undefined
                    }
                    disabled={controlsDisabled}
                    onClick={() => onChangeDuration(sec)}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
              <label className="cw-motion-popover-duration-input">
                <input
                  type="number"
                  aria-label={t("motion.composer.durationLabel")}
                  min={1}
                  max={300}
                  step={0.5}
                  disabled={controlsDisabled}
                  value={durationDraft ?? String(safeDuration)}
                  onChange={(event) => setDurationDraft(event.target.value)}
                  onBlur={(event) => commitDurationDraft(event.target.value)}
                  onKeyDown={(event) => {
                    if (event.key === "Enter") {
                      event.preventDefault();
                      commitDurationDraft(event.currentTarget.value);
                    }
                  }}
                />
                <span>s</span>
              </label>
            </div>
          </div>

          <div className="cw-m2-param-group">
            <span className="cw-m2-param-label">{t("motion.ai.thinkingLabel")}</span>
            <div className="cw-m2-param-pills">
              {MOTION_THINKING_OPTIONS.map((opt) => (
                <button
                  key={opt}
                  type="button"
                  className={selectedThinking === opt ? "is-active" : undefined}
                  disabled={controlsDisabled}
                  onClick={() => onSelectThinking(opt)}
                >
                  {t(THINKING_SHORT_KEYS[opt])}
                </button>
              ))}
            </div>
          </div>

          <div className="cw-m2-param-group">
            <div className="cw-preset-tune-row">
              <span>{t("motion.composer.transparent")}</span>
              <button
                type="button"
                role="switch"
                aria-checked={transparent}
                aria-label={t("motion.composer.transparent")}
                data-motion-transparent-toggle="true"
                className="cw-preset-tune-switch"
                disabled={controlsDisabled}
                onClick={() => onToggleTransparent(!transparent)}
              >
                <span />
              </button>
            </div>
          </div>

          {draft.web && onChangeThemeColor && (
            <div className="cw-m2-param-group">
              <span className="cw-m2-param-label">{t("motion.el.sceneTheme")}</span>
              <div className="cw-m2-theme-grid">
                <label className="cw-m2-color-chip">
                  <span>{t("motion.el.bgColor")}</span>
                  <input
                    type="color"
                    disabled={controlsDisabled || transparent}
                    value={draft.web.theme.background}
                    onChange={(e) => onChangeThemeColor("background", e.target.value)}
                  />
                </label>
                <label className="cw-m2-color-chip">
                  <span>{t("motion.el.bgGradColor")}</span>
                  <input
                    type="color"
                    disabled={controlsDisabled || transparent}
                    value={draft.web.theme.backgroundGradientTo ?? draft.web.theme.background}
                    onChange={(e) => onChangeThemeColor("backgroundGradientTo", e.target.value)}
                  />
                </label>
                <label className="cw-m2-color-chip">
                  <span>{t("motion.el.accentColor")}</span>
                  <input
                    type="color"
                    disabled={controlsDisabled}
                    value={draft.web.theme.accentColor}
                    onChange={(e) => onChangeThemeColor("accentColor", e.target.value)}
                  />
                </label>
                <label className="cw-m2-color-chip">
                  <span>{t("motion.el.textColor")}</span>
                  <input
                    type="color"
                    disabled={controlsDisabled}
                    value={draft.web.theme.textColor}
                    onChange={(e) => onChangeThemeColor("textColor", e.target.value)}
                  />
                </label>
              </div>
            </div>
          )}

          {hasAudioConnections && onChangeAudioMix && (
            <div className="cw-m2-param-group">
              <span className="cw-m2-param-label">{t("motion.editor.audioMixTitle")}</span>
              <div className="cw-mi-slider-field">
                <div className="cw-mi-slider-head">
                  <span>{t("motion.editor.bgmVolume")}</span>
                  <strong>{Math.round(audioVolume * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={200}
                  step={5}
                  disabled={controlsDisabled}
                  value={Math.round(audioVolume * 100)}
                  onChange={(e) => onChangeAudioMix({ audioVolume: Number(e.target.value) / 100 })}
                />
              </div>
              <div className="cw-mi-slider-field">
                <div className="cw-mi-slider-head">
                  <span>{t("motion.editor.videoAudioVolume")}</span>
                  <strong>{Math.round(videoAudioVolume * 100)}%</strong>
                </div>
                <input
                  type="range"
                  min={0}
                  max={200}
                  step={5}
                  disabled={controlsDisabled}
                  value={Math.round(videoAudioVolume * 100)}
                  onChange={(e) =>
                    onChangeAudioMix({ videoAudioVolume: Number(e.target.value) / 100 })
                  }
                />
              </div>
            </div>
          )}
        </div>
      )}

      <footer className="cw-m2-gen-footer">
        <div className="cw-m2-gen-options">
          <div className="cw-m2-gen-options-row">
            {agentModels.length > 0 ? (
              <div className="cw-m2-ghost-select">
                <select
                  aria-label={t("motion.ai.modelLabel")}
                  value={effectiveModelId}
                  disabled={controlsDisabled}
                  onChange={(event) => onSelectModelId(event.target.value)}
                >
                  {agentModels.map((model) => (
                    <option key={model.id} value={model.id}>
                      {model.modelId}
                    </option>
                  ))}
                </select>
                <CanvasIcon name="chevronDown" size={12} />
              </div>
            ) : (
              <span className="cw-motion-empty-model">{t("motion.composer.noModel")}</span>
            )}

            <button
              type="button"
              className={`cw-m2-ghost-btn${paramsOpen ? " is-active" : ""}`}
              data-motion-params-trigger="true"
              aria-label={t("motion.composer.parametersTitle")}
              aria-expanded={paramsOpen}
              disabled={controlsDisabled}
              onClick={() => setParamsOpen(!paramsOpen)}
            >
              <span>{parameterSummary}</span>
              <CanvasIcon name="chevronDown" size={12} />
            </button>
          </div>

          <div className="cw-m2-gen-options-row">
            <div className="cw-m2-ghost-select">
              <select
                aria-label={t("motion.composer.styleLabel")}
                value={selectedStyleKey ?? ""}
                disabled={controlsDisabled}
                onChange={(event) =>
                  onSelectStyleKey(
                    (event.target.value || null) as MotionStylePresetKey | null,
                  )
                }
              >
                <option value="">{t("motion.composer.styleAuto")}</option>
                {MOTION_STYLE_PRESETS.map((preset) => (
                  <option key={preset.textKey} value={preset.textKey}>
                    {t(preset.labelKey)}
                  </option>
                ))}
              </select>
              <CanvasIcon name="chevronDown" size={12} />
            </div>
          </div>
        </div>

        <div className="cw-m2-gen-right">
          <span className="cw-m2-gen-save-hint">
            {isDirty ? t("motion.studio.statusDirty") : t("motion.studio.statusSaved")}
          </span>
          <TooltipButton
            type="button"
            className={`cw-m2-send-btn${generating ? " is-stop" : ""}`}
            data-motion-submit="true"
            aria-label={
              generating
                ? t("motion.chat.stop")
                : hasContent
                  ? t("motion.composer.refine")
                  : t("motion.composer.generate")
            }
            label={
              generating
                ? t("motion.chat.stop")
                : agentModels.length === 0
                  ? t("motion.composer.noModel")
                  : hasContent
                    ? t("motion.composer.refine")
                    : t("motion.composer.generate")
            }
            disabled={!generating && !canSubmitPrompt}
            onClick={generating ? onStop : onSubmit}
          >
            <CanvasIcon name={generating ? "stop" : "arrowUp"} size={18} />
          </TooltipButton>
        </div>
      </footer>
    </div>
  );
}
