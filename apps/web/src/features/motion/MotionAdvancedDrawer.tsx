import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MotionData, MotionInputData, MotionStylePresetKey } from "./motionPresets.ts";
import type { MotionAgentModelOption, MotionThinkingEffort } from "./motionGenerate.ts";
import type { MotionWebClipInfo } from "./motionWebDoc.ts";
import { MotionDirectorMessageCard, type MotionDirectorMessage } from "./MotionDirectorChat.tsx";
import type { MotionChatAttachment, QueuedMotionTurn } from "./motionRunStore.ts";
import { MAX_MOTION_REFERENCE_IMAGES } from "./motionCanvasHelpers.ts";

export type MotionAdvancedTab = "chat" | "source";

export interface MotionAdvancedDrawerProps {
  open: boolean;
  activeTab: MotionAdvancedTab;
  onChangeTab: (tab: MotionAdvancedTab) => void;
  onClose: () => void;
  draft: MotionData;
  busy: boolean;
  saving: boolean;
  generating: boolean;
  chatMessages: MotionDirectorMessage[];
  queuedTurns: QueuedMotionTurn[];
  aiPrompt: string;
  onChangePrompt: (value: string) => void;
  selectedClips: MotionWebClipInfo[];
  onClearSelectedClips: () => void;
  selectedStyleKey: MotionStylePresetKey | null;
  activeStyleLabel: string | null;
  onClearStyle: () => void;
  connectedInputs: MotionInputData[];
  connectedTextsCount: number;
  connectedImagesCount: number;
  connectedVideosCount: number;
  connectedAudiosCount: number;
  attachedRefs: MotionChatAttachment[];
  attachingRef: boolean;
  attachError: string | null;
  onClearAttachError: () => void;
  onAttachFiles: (files: File[]) => void;
  onRemoveRef: (id: string) => void;
  agentModels: MotionAgentModelOption[];
  selectedModelId: string;
  onSelectModelId: (id: string) => void;
  selectedThinking: MotionThinkingEffort;
  onSelectThinking: (thinking: MotionThinkingEffort) => void;
  canSubmitAi: boolean;
  canQueueAi: boolean;
  onSubmitAi: () => void;
  onStopAi: () => void;
  onNewChat: () => void;
  onRunQueuedTurn: (id: string) => void;
  onRemoveQueuedTurn: (id: string) => void;
  onApplySource: (source: { html: string; css: string; script: string }) => void;
}

type SourceSection = "html" | "css" | "js";

export function MotionAdvancedDrawer({
  open,
  activeTab,
  onChangeTab,
  onClose,
  draft,
  busy,
  saving,
  generating,
  chatMessages,
  queuedTurns,
  aiPrompt,
  onChangePrompt,
  selectedClips,
  onClearSelectedClips,
  activeStyleLabel,
  onClearStyle,
  connectedInputs,
  connectedTextsCount,
  connectedImagesCount,
  connectedVideosCount,
  connectedAudiosCount,
  attachedRefs,
  attachingRef,
  attachError,
  onClearAttachError,
  onAttachFiles,
  onRemoveRef,
  agentModels,
  selectedModelId,
  onSelectModelId,
  selectedThinking,
  onSelectThinking,
  canSubmitAi,
  canQueueAi,
  onSubmitAi,
  onStopAi,
  onNewChat,
  onRunQueuedTurn,
  onRemoveQueuedTurn,
  onApplySource,
}: MotionAdvancedDrawerProps) {
  const { t } = useI18n();
  const chatFeedRef = useRef<HTMLDivElement | null>(null);
  const chatAutoScrollRef = useRef(true);
  const attachFileInputRef = useRef<HTMLInputElement | null>(null);
  const [refDragOver, setRefDragOver] = useState(false);

  const [sourceSection, setSourceSection] = useState<SourceSection>("html");
  const [htmlDraft, setHtmlDraft] = useState(() => draft.web?.html ?? "");
  const [cssDraft, setCssDraft] = useState(() => draft.web?.css ?? "");
  const [scriptDraft, setScriptDraft] = useState(() => draft.web?.script ?? "");
  const [sourceError, setSourceError] = useState<string | null>(null);

  useEffect(() => {
    setHtmlDraft(draft.web?.html ?? "");
    setCssDraft(draft.web?.css ?? "");
    setScriptDraft(draft.web?.script ?? "");
    setSourceError(null);
  }, [draft.web?.html, draft.web?.css, draft.web?.script]);

  useEffect(() => {
    if (!open || activeTab !== "chat" || !chatAutoScrollRef.current) return;
    const el = chatFeedRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [open, activeTab, chatMessages]);

  if (!open) return null;

  const isMultiSelect = selectedClips.length > 1;
  const singleSelected = selectedClips.length === 1 ? selectedClips[0] : null;
  const sourceDirty =
    htmlDraft !== (draft.web?.html ?? "") ||
    cssDraft !== (draft.web?.css ?? "") ||
    scriptDraft !== (draft.web?.script ?? "");

  const handleApplySource = () => {
    setSourceError(null);
    if (!htmlDraft.trim()) {
      setSourceError(t("motion.advanced.sourceEmptyHtml"));
      return;
    }
    onApplySource({ html: htmlDraft, css: cssDraft, script: scriptDraft });
  };

  return (
    <aside
      className="cw-m3-advanced-drawer"
      data-motion-advanced-drawer="true"
      onClick={(e) => e.stopPropagation()}
    >
      <div className="cw-m3-advanced-header">
        <div className="cw-m3-advanced-tabs" role="tablist">
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "chat"}
            data-advanced-tab="chat"
            className={`cw-m3-tab-btn${activeTab === "chat" ? " is-active" : ""}`}
            onClick={() => onChangeTab("chat")}
          >
            {t("motion.advanced.tabChat")}
            {chatMessages.length > 0 && (
              <span className="cw-m3-tab-count">{chatMessages.length}</span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={activeTab === "source"}
            data-advanced-tab="source"
            className={`cw-m3-tab-btn${activeTab === "source" ? " is-active" : ""}`}
            onClick={() => onChangeTab("source")}
          >
            {t("motion.advanced.tabSource")}
          </button>
        </div>

        <div className="cw-m3-advanced-header-actions">
          {activeTab === "chat" && (
            <button
              type="button"
              className="cw-md-new-chat-btn"
              data-motion-new-chat="true"
              disabled={busy || (chatMessages.length === 0 && queuedTurns.length === 0)}
              onClick={onNewChat}
            >
              + {t("motion.chat.newChat")}
            </button>
          )}
          <button
            type="button"
            className="cw-motion-icon-btn"
            data-advanced-close="true"
            aria-label={t("common.close")}
            title={t("common.close")}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      </div>

      {activeTab === "chat" ? (
        <div className="cw-m3-advanced-chat">
          <div
            ref={chatFeedRef}
            className="cw-motion-chat-feed"
            data-motion-chat-feed="true"
            onScroll={(e) => {
              const el = e.currentTarget;
              chatAutoScrollRef.current =
                el.scrollHeight - el.scrollTop - el.clientHeight < 80;
            }}
          >
            {chatMessages.length === 0 ? (
              <div className="cw-motion-chat-welcome">
                <strong>{t("motion.chat.welcomeTitle")}</strong>
                <p>{t("motion.chat.welcome")}</p>
                {connectedInputs.length > 0 && (
                  <div className="cw-md-welcome-badges">
                    <span className="cw-motion-badge">
                      {t("motion.ai.upstreamStats", {
                        texts: connectedTextsCount,
                        images: connectedImagesCount,
                        videos: connectedVideosCount,
                        audios: connectedAudiosCount,
                      })}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              chatMessages.map((msg) => (
                <MotionDirectorMessageCard key={msg.id} message={msg} />
              ))
            )}
          </div>

          <div className="cw-motion-chat-composer-wrap">
            <div
              className={`cw-motion-ai-dock${refDragOver ? " is-drag-over" : ""}`}
              onDragOver={(e) => {
                if (saving || attachingRef) return;
                if (e.dataTransfer?.types?.includes("Files")) {
                  e.preventDefault();
                  if (!refDragOver) setRefDragOver(true);
                }
              }}
              onDragLeave={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                  setRefDragOver(false);
                }
              }}
              onDrop={(e) => {
                setRefDragOver(false);
                if (saving || attachingRef) return;
                const files = Array.from(e.dataTransfer?.files ?? []).filter(
                  (f) =>
                    f.type.startsWith("image/") ||
                    f.type.startsWith("video/") ||
                    /\.svg$/i.test(f.name || ""),
                );
                if (files.length === 0) return;
                e.preventDefault();
                onAttachFiles(files);
              }}
            >
              <input
                ref={attachFileInputRef}
                type="file"
                multiple
                accept="image/*,.svg,video/*"
                style={{ display: "none" }}
                data-chat-attach-file-input="true"
                onChange={(e) => {
                  const files = Array.from(e.target.files ?? []);
                  e.target.value = "";
                  if (files.length > 0) onAttachFiles(files);
                }}
              />

              {(isMultiSelect || singleSelected || activeStyleLabel) && (
                <div className="cw-motion-ai-dock-scope">
                  {isMultiSelect ? (
                    <span className="cw-motion-scope-pill is-element">
                      ◎ {t("motion.chat.contextSelectedMulti", { count: selectedClips.length })}
                      <button
                        type="button"
                        aria-label={t("motion.region.clear")}
                        onClick={onClearSelectedClips}
                      >
                        ×
                      </button>
                    </span>
                  ) : singleSelected ? (
                    <span className="cw-motion-scope-pill is-element">
                      ◎ {t("motion.chat.contextSelected", { name: singleSelected.name })}
                      <button
                        type="button"
                        aria-label={t("motion.region.clear")}
                        onClick={onClearSelectedClips}
                      >
                        ×
                      </button>
                    </span>
                  ) : null}
                  {activeStyleLabel && (
                    <span className="cw-motion-scope-pill is-style">
                      ✦ {activeStyleLabel}
                      <button
                        type="button"
                        aria-label={t("motion.ai.styleClear")}
                        onClick={onClearStyle}
                      >
                        ×
                      </button>
                    </span>
                  )}
                </div>
              )}

              {(attachedRefs.length > 0 || attachError) && (
                <div className="cw-motion-dock-ref-strip" data-dock-ref-strip="true">
                  {attachError && (
                    <div className="cw-motion-dock-ref-error">
                      <span>{attachError}</span>
                      <button
                        type="button"
                        className="cw-motion-dock-ref-close"
                        aria-label={t("motion.region.clear")}
                        onClick={onClearAttachError}
                      >
                        ×
                      </button>
                    </div>
                  )}
                  {attachedRefs.length > 0 && (
                    <div className="cw-motion-dock-ref-list" data-dock-ref-list="true">
                      {attachedRefs.map((refItem, idx) => (
                        <div
                          key={refItem.id}
                          className="cw-motion-dock-ref-card"
                          data-dock-ref-item={idx}
                        >
                          <div className="cw-motion-dock-ref-main is-static">
                            <span className="cw-motion-dock-ref-idx">#{idx + 1}</span>
                            <img
                              src={refItem.thumbDataUrl}
                              alt={refItem.name}
                              className="cw-motion-kit-ref-thumb"
                            />
                            <span className="cw-motion-dock-ref-name" title={refItem.name}>
                              {refItem.name}
                            </span>
                          </div>
                          <button
                            type="button"
                            className="cw-motion-dock-ref-close"
                            aria-label={t("motion.region.clear")}
                            onClick={() => onRemoveRef(refItem.id)}
                          >
                            ×
                          </button>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              )}

              {queuedTurns.length > 0 && (
                <div className="cw-motion-chat-queue" data-motion-chat-queue="true">
                  {queuedTurns.map((item, idx) => {
                    const label =
                      item.prompt ||
                      item.refs.map((r) => r.name).join(", ") ||
                      t("motion.chat.promptAuto");
                    return (
                      <div
                        key={item.id}
                        className="cw-motion-chat-queue-item"
                        data-motion-chat-queue-item={idx}
                      >
                        <span className="cw-motion-chat-queue-badge">
                          {t("motion.chat.queuedBadge")}
                          {queuedTurns.length > 1 ? ` #${idx + 1}` : ""}
                        </span>
                        <span className="cw-motion-chat-queue-text" title={label}>
                          {label}
                        </span>
                        {!generating && !saving && (
                          <button
                            type="button"
                            className="cw-motion-chat-queue-btn is-run"
                            data-motion-queue-run={item.id}
                            aria-label={t("motion.chat.queueSendNow")}
                            onClick={() => onRunQueuedTurn(item.id)}
                          >
                            ▶
                          </button>
                        )}
                        <button
                          type="button"
                          className="cw-motion-chat-queue-btn"
                          data-motion-queue-remove={item.id}
                          aria-label={t("motion.chat.queueRemove")}
                          onClick={() => onRemoveQueuedTurn(item.id)}
                        >
                          ×
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}

              <textarea
                className="cw-motion-ai-dock-input"
                rows={3}
                disabled={saving}
                placeholder={
                  generating
                    ? t("motion.chat.placeholderGenerating")
                    : t("motion.chat.placeholder")
                }
                value={aiPrompt}
                onChange={(e) => onChangePrompt(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                    e.preventDefault();
                    if (generating ? canQueueAi : canSubmitAi) {
                      onSubmitAi();
                    }
                  }
                }}
              />

              <div className="cw-motion-ai-dock-input-row">
                <button
                  type="button"
                  className={`cw-motion-dock-attach-btn${attachedRefs.length > 0 ? " is-active" : ""}`}
                  disabled={saving || attachingRef || attachedRefs.length >= MAX_MOTION_REFERENCE_IMAGES}
                  data-dock-attach-ref="true"
                  aria-label={t("motion.chat.attachRefTip")}
                  title={t("motion.chat.attachRefTip")}
                  onClick={() => {
                    onClearAttachError();
                    attachFileInputRef.current?.click();
                  }}
                >
                  {attachingRef ? <span className="cw-motion-ai-spinner" /> : "+"}
                  {attachedRefs.length > 0 && (
                    <span className="cw-motion-dock-attach-count">{attachedRefs.length}</span>
                  )}
                </button>
                {agentModels.length > 0 && (
                  <>
                    <select
                      className="cw-motion-dock-select is-model"
                      aria-label={t("motion.ai.modelLabel")}
                      value={selectedModelId}
                      disabled={saving}
                      onChange={(e) => onSelectModelId(e.target.value)}
                    >
                      {agentModels.map((m) => (
                        <option key={m.id} value={m.id}>
                          {m.modelId}
                        </option>
                      ))}
                    </select>
                    <select
                      className="cw-motion-dock-select is-thinking"
                      aria-label={t("motion.ai.thinkingLabel")}
                      value={selectedThinking}
                      disabled={saving}
                      onChange={(e) =>
                        onSelectThinking(e.target.value as MotionThinkingEffort)
                      }
                    >
                      <option value="auto">{t("motion.ai.thinking.auto")}</option>
                      <option value="off">{t("motion.ai.thinking.off")}</option>
                      <option value="low">{t("motion.ai.thinking.low")}</option>
                      <option value="medium">{t("motion.ai.thinking.medium")}</option>
                      <option value="high">{t("motion.ai.thinking.high")}</option>
                    </select>
                  </>
                )}
                {generating ? (
                  <div className="cw-motion-dock-submit-group">
                    <button
                      type="button"
                      className="cw-motion-generate-btn cw-motion-dock-submit is-queue"
                      data-motion-chat-queue-btn="true"
                      disabled={!canQueueAi}
                      onClick={onSubmitAi}
                    >
                      {t("motion.chat.queue")}
                    </button>
                    <button
                      type="button"
                      className="cw-motion-generate-btn cw-motion-dock-submit is-stop"
                      data-motion-chat-stop="true"
                      onClick={onStopAi}
                    >
                      ■ {t("motion.chat.stop")}
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="cw-motion-generate-btn cw-motion-dock-submit"
                    data-motion-chat-send="true"
                    disabled={!canSubmitAi}
                    onClick={onSubmitAi}
                  >
                    {t("motion.chat.send")}
                  </button>
                )}
              </div>
            </div>
          </div>
        </div>
      ) : (
        <div className="cw-m3-source-pane" data-motion-source-pane="true">
          <div className="cw-m3-source-subtabs">
            {(["html", "css", "js"] as const).map((sec) => (
              <button
                key={sec}
                type="button"
                data-source-section={sec}
                className={sourceSection === sec ? "is-active" : undefined}
                onClick={() => setSourceSection(sec)}
              >
                {sec.toUpperCase()}
              </button>
            ))}
          </div>

          <textarea
            className="cw-m3-source-textarea"
            spellCheck={false}
            data-source-editor={sourceSection}
            disabled={busy}
            value={
              sourceSection === "html"
                ? htmlDraft
                : sourceSection === "css"
                  ? cssDraft
                  : scriptDraft
            }
            onChange={(e) => {
              setSourceError(null);
              if (sourceSection === "html") setHtmlDraft(e.target.value);
              else if (sourceSection === "css") setCssDraft(e.target.value);
              else setScriptDraft(e.target.value);
            }}
          />

          {sourceError && (
            <div className="cw-m3-source-error" role="alert">
              {sourceError}
            </div>
          )}

          <div className="cw-m3-source-actions">
            <button
              type="button"
              disabled={busy || !sourceDirty}
              onClick={() => {
                setHtmlDraft(draft.web?.html ?? "");
                setCssDraft(draft.web?.css ?? "");
                setScriptDraft(draft.web?.script ?? "");
                setSourceError(null);
              }}
            >
              {t("motion.advanced.sourceRevert")}
            </button>
            <button
              type="button"
              className="is-primary"
              data-source-apply="true"
              disabled={busy || !sourceDirty}
              onClick={handleApplySource}
            >
              {t("motion.advanced.sourceApply")}
            </button>
          </div>
        </div>
      )}
    </aside>
  );
}
