import { useI18n } from "../../i18n/I18nProvider.tsx";
import type { MessageKey } from "../../i18n/types.ts";
import type { MotionData, MotionInputData } from "./motionPresets.ts";
import {
  resolveClipMediaChoiceIndex,
  type MotionWebClipComputedStyle,
  type MotionWebClipInfo,
  type MotionWebClipOverride,
  type MotionWebEnterEffect,
  type MotionWebExitEffect,
  type MotionWebLoopEffect,
} from "./motionWebDoc.ts";

export interface MotionClipInspectorProps {
  draft: MotionData;
  busy: boolean;
  selectedClips: MotionWebClipInfo[];
  computedStyles?: Record<string, MotionWebClipComputedStyle>;
  connectedImages: MotionInputData[];
  connectedVideos: MotionInputData[];
  onBackToGenerate: () => void;
  onPatchClip: (id: string, patch: Partial<MotionWebClipOverride>, coalesceTag?: string) => void;
  onResetClip: (id: string) => void;
  onDuplicateClip: (id: string) => void;
  onDeleteClips: (ids: string[]) => void;
  onSelectIds: (ids: string[], autoSeekIfOffPlayhead?: boolean) => void;
}

const ENTER_OPTIONS: ReadonlyArray<{ value: MotionWebEnterEffect; labelKey: MessageKey }> = [
  { value: "none", labelKey: "motion.el.anim.none" },
  { value: "fade", labelKey: "motion.el.anim.fade" },
  { value: "slide-up", labelKey: "motion.el.anim.slideUp" },
  { value: "slide-down", labelKey: "motion.el.anim.slideDown" },
  { value: "slide-left", labelKey: "motion.el.anim.slideLeft" },
  { value: "slide-right", labelKey: "motion.el.anim.slideRight" },
  { value: "scale", labelKey: "motion.el.anim.scale" },
  { value: "pop", labelKey: "motion.el.anim.pop" },
  { value: "typewriter", labelKey: "motion.el.anim.typewriter" },
  { value: "wipe-up", labelKey: "motion.el.enter.wipeUp" },
  { value: "wipe-left", labelKey: "motion.el.enter.wipeLeft" },
  { value: "blur-in", labelKey: "motion.el.enter.blurIn" },
  { value: "word-pop", labelKey: "motion.el.enter.wordPop" },
  { value: "flip-3d", labelKey: "motion.el.enter.flip3d" },
  { value: "zoom-in", labelKey: "motion.el.enter.zoomIn" },
];

const EXIT_OPTIONS: ReadonlyArray<{ value: MotionWebExitEffect; labelKey: MessageKey }> = [
  { value: "none", labelKey: "motion.el.exit.none" },
  { value: "fade", labelKey: "motion.el.exit.fade" },
  { value: "slide-up", labelKey: "motion.el.exit.slideUp" },
  { value: "slide-down", labelKey: "motion.el.exit.slideDown" },
  { value: "slide-left", labelKey: "motion.el.exit.slideLeft" },
  { value: "slide-right", labelKey: "motion.el.exit.slideRight" },
  { value: "scale", labelKey: "motion.el.exit.scale" },
  { value: "wipe", labelKey: "motion.el.exit.wipe" },
  { value: "blur-out", labelKey: "motion.el.exit.blurOut" },
];

const LOOP_OPTIONS: ReadonlyArray<{ value: MotionWebLoopEffect; labelKey: MessageKey }> = [
  { value: "none", labelKey: "motion.el.loop.none" },
  { value: "float", labelKey: "motion.el.loop.float" },
  { value: "pulse", labelKey: "motion.el.loop.pulse" },
  { value: "breathe", labelKey: "motion.el.loop.breathe" },
  { value: "sway", labelKey: "motion.el.loop.sway" },
  { value: "shimmer", labelKey: "motion.el.loop.shimmer" },
];

const FONT_OPTIONS: ReadonlyArray<{ value: string; labelKey: MessageKey }> = [
  { value: "", labelKey: "motion.el.font.inherit" },
  { value: "sans", labelKey: "motion.el.font.sans" },
  { value: "serif", labelKey: "motion.el.font.serif" },
  { value: "mono", labelKey: "motion.el.font.mono" },
  { value: "pixel", labelKey: "motion.el.font.pixel" },
];

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

export function MotionClipInspector({
  draft,
  busy,
  selectedClips,
  computedStyles,
  connectedImages,
  connectedVideos,
  onBackToGenerate,
  onPatchClip,
  onResetClip,
  onDuplicateClip,
  onDeleteClips,
  onSelectIds,
}: MotionClipInspectorProps) {
  const { t } = useI18n();
  const safeDuration =
    typeof draft.duration === "number" && Number.isFinite(draft.duration) && draft.duration > 0
      ? draft.duration
      : 6;
  const singleClip = selectedClips.length === 1 ? selectedClips[0] : null;
  const computed = singleClip ? computedStyles?.[singleClip.id] : undefined;

  const getEffectiveZ = (clip: MotionWebClipInfo): number => {
    if (clip.hasExplicitZIndex) return clip.zIndex;
    const measured = computedStyles?.[clip.id]?.zIndex;
    return typeof measured === "number" && Number.isFinite(measured) ? measured : clip.zIndex;
  };

  const mediaChoices =
    singleClip?.mediaKind === "image" ? connectedImages : connectedVideos;
  const resolvedMediaIndex = singleClip?.isMedia
    ? resolveClipMediaChoiceIndex(singleClip, mediaChoices)
    : undefined;
  const selectMediaValue =
    resolvedMediaIndex !== undefined
      ? String(resolvedMediaIndex)
      : singleClip?.mediaSlot === undefined && typeof singleClip?.mediaIndex === "number"
        ? String(singleClip.mediaIndex)
        : "";

  return (
    <div className="cw-m3-inspector" data-motion-clip-inspector="true">
      <div className="cw-m3-inspector-head">
        <button
          type="button"
          className="cw-m3-back-btn"
          data-motion-back-to-generate="true"
          onClick={onBackToGenerate}
        >
          ← {t("motion.studio.backToGenerate")}
        </button>
        {singleClip ? (
          <span className="cw-mi-hint-tag">
            {singleClip.start.toFixed(1)}–{singleClip.end.toFixed(1)}s
          </span>
        ) : (
          <span className="cw-mi-hint-tag">
            {t("motion.inspector.multiSelected", { count: selectedClips.length })}
          </span>
        )}
      </div>

      {singleClip ? (
        <div
          className="cw-m3-inspector-scroll"
          data-inspector-selected-clip={singleClip.id}
        >
          <div className="cw-mi-section">
            <div className="cw-mi-section-head">
              <span className="cw-mi-section-title" title={singleClip.name}>
                {singleClip.name}
              </span>
              <span className={`cw-mi-segment-kind is-${singleClip.track}`}>
                {singleClip.track === "text"
                  ? t("motion.el.type.text")
                  : singleClip.track === "video"
                    ? t("motion.el.type.video")
                    : t("motion.el.type.motion")}
              </span>
            </div>

            <div className="cw-mi-quick-row">
              <button
                type="button"
                className={`cw-mi-mini-btn${singleClip.locked ? " is-accent" : ""}`}
                data-inspector-lock="true"
                disabled={busy}
                onClick={() => onPatchClip(singleClip.id, { locked: !singleClip.locked })}
              >
                {singleClip.locked ? `🔓 ${t("motion.el.unlock")}` : `🔒 ${t("motion.el.lock")}`}
              </button>
              <button
                type="button"
                className={`cw-mi-mini-btn${singleClip.hidden ? " is-accent" : ""}`}
                data-inspector-hide="true"
                disabled={busy}
                onClick={() => onPatchClip(singleClip.id, { hidden: !singleClip.hidden })}
              >
                {singleClip.hidden ? `👁 ${t("motion.el.show")}` : `⊘ ${t("motion.el.hide")}`}
              </button>
              <button
                type="button"
                className="cw-mi-mini-btn"
                data-inspector-duplicate="true"
                disabled={busy}
                onClick={() => onDuplicateClip(singleClip.id)}
              >
                {t("motion.el.duplicate")}
              </button>
              <button
                type="button"
                className="cw-mi-mini-btn"
                data-inspector-reset="true"
                disabled={busy || !draft.web?.overrides?.[singleClip.id]}
                onClick={() => onResetClip(singleClip.id)}
              >
                ↺ {t("motion.el.resetAll")}
              </button>
              <button
                type="button"
                className="cw-mi-mini-btn is-danger"
                data-inspector-delete="true"
                disabled={busy || singleClip.locked}
                onClick={() => onDeleteClips([singleClip.id])}
              >
                {t("motion.el.delete")}
              </button>
            </div>
          </div>

          {(singleClip.isTextEditable || singleClip.track === "text") && (
            <div className="cw-mi-section">
              <span className="cw-mi-section-title">{t("motion.el.type.text")}</span>
              <textarea
                className="cw-m3-text-input"
                rows={2}
                data-inspector-text-input="true"
                disabled={busy || singleClip.locked}
                value={singleClip.text}
                onChange={(e) =>
                  onPatchClip(
                    singleClip.id,
                    { text: e.target.value },
                    `ins-text:${singleClip.id}`,
                  )
                }
              />
              <div className="cw-mi-grid-2">
                <label className="cw-mi-num-field">
                  <span>{t("motion.el.fontFamily")}</span>
                  <select
                    disabled={busy || singleClip.locked}
                    value={singleClip.fontFamily ?? ""}
                    onChange={(e) =>
                      onPatchClip(singleClip.id, {
                        fontFamily: e.target.value || undefined,
                      })
                    }
                  >
                    {FONT_OPTIONS.map((opt) => (
                      <option key={opt.value || "inherit"} value={opt.value}>
                        {t(opt.labelKey)}
                      </option>
                    ))}
                  </select>
                </label>
                <label className="cw-mi-num-field">
                  <span>{t("motion.el.align")}</span>
                  <select
                    disabled={busy || singleClip.locked}
                    value={singleClip.align ?? computed?.align ?? "left"}
                    onChange={(e) =>
                      onPatchClip(singleClip.id, {
                        align: e.target.value as "left" | "center" | "right",
                      })
                    }
                  >
                    <option value="left">{t("motion.el.align.left")}</option>
                    <option value="center">{t("motion.el.align.center")}</option>
                    <option value="right">{t("motion.el.align.right")}</option>
                  </select>
                </label>
                <label className="cw-mi-num-field">
                  <span>px</span>
                  <input
                    type="number"
                    min={10}
                    max={400}
                    step={2}
                    disabled={busy || singleClip.locked}
                    value={Math.round(singleClip.fontSize ?? computed?.fontSize ?? 48)}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (!Number.isFinite(val)) return;
                      onPatchClip(
                        singleClip.id,
                        { fontSize: clamp(Math.round(val), 10, 400) },
                        `ins-fs:${singleClip.id}`,
                      );
                    }}
                  />
                </label>
                <label className="cw-mi-num-field">
                  <span>{t("motion.el.textColor")}</span>
                  <input
                    type="color"
                    disabled={busy || singleClip.locked}
                    value={singleClip.color ?? computed?.color ?? draft.web?.theme.textColor ?? "#F4F7FC"}
                    onChange={(e) =>
                      onPatchClip(
                        singleClip.id,
                        { color: e.target.value },
                        `ins-color:${singleClip.id}`,
                      )
                    }
                  />
                </label>
              </div>
            </div>
          )}

          {singleClip.isMedia && (
            <div className="cw-mi-section">
              <div className="cw-mi-grid-2">
                <label className="cw-mi-num-field">
                  <span>{t("motion.el.mediaIndex")}</span>
                  <select
                    disabled={busy || singleClip.locked || mediaChoices.length === 0}
                    value={selectMediaValue}
                    onChange={(e) => {
                      if (e.target.value === "") return;
                      onPatchClip(singleClip.id, { mediaIndex: Number(e.target.value) });
                    }}
                  >
                    {selectMediaValue === "" && (
                      <option value="">{singleClip.mediaSlot ?? "—"}</option>
                    )}
                    {mediaChoices.map((m, idx) => (
                      <option key={m.id} value={String(idx)}>
                        #{idx} {m.resource.title}
                      </option>
                    ))}
                  </select>
                </label>
                {singleClip.mediaKind === "video" ? (
                  <label className="cw-mi-num-field">
                    <span>{t("motion.el.mediaStartOffset")}</span>
                    <input
                      type="number"
                      step={0.1}
                      min={0}
                      max={3600}
                      disabled={busy || singleClip.locked}
                      value={Number(singleClip.mediaStartOffset.toFixed(2))}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (!Number.isFinite(val)) return;
                        onPatchClip(
                          singleClip.id,
                          { mediaStartOffset: Number(clamp(val, 0, 3600).toFixed(2)) },
                          `ins-moff:${singleClip.id}`,
                        );
                      }}
                    />
                  </label>
                ) : (
                  <label className="cw-mi-num-field">
                    <span>{t("motion.el.mediaFit")}</span>
                    <select
                      disabled={busy || singleClip.locked}
                      value={singleClip.fit}
                      onChange={(e) =>
                        onPatchClip(singleClip.id, {
                          fit: e.target.value === "contain" ? "contain" : "cover",
                        })
                      }
                    >
                      <option value="cover">{t("motion.el.mediaFit.cover")}</option>
                      <option value="contain">{t("motion.el.mediaFit.contain")}</option>
                    </select>
                  </label>
                )}
              </div>
            </div>
          )}

          <div className="cw-mi-section">
            <div className="cw-mi-grid-2">
              <label className="cw-mi-num-field">
                <span>{t("motion.el.enterStart")}</span>
                <input
                  type="number"
                  step={0.1}
                  min={0}
                  max={Math.max(0, Number((singleClip.end - 0.1).toFixed(2)))}
                  disabled={busy || singleClip.locked}
                  value={Number(singleClip.start.toFixed(2))}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    const clamped = clamp(val, 0, Math.max(0, singleClip.end - 0.1));
                    onPatchClip(
                      singleClip.id,
                      { start: Number(clamped.toFixed(2)) },
                      `ins-start:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.exitStart")}</span>
                <input
                  type="number"
                  step={0.1}
                  min={Number((singleClip.start + 0.1).toFixed(2))}
                  max={safeDuration}
                  disabled={busy || singleClip.locked || !singleClip.hasExplicitEnd}
                  value={Number(singleClip.end.toFixed(2))}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    const clamped = clamp(
                      val,
                      Math.min(safeDuration, singleClip.start + 0.1),
                      safeDuration,
                    );
                    onPatchClip(
                      singleClip.id,
                      { end: Number(clamped.toFixed(2)) },
                      `ins-end:${singleClip.id}`,
                    );
                  }}
                />
              </label>
            </div>

            <label className="cw-mi-check-row">
              <input
                type="checkbox"
                disabled={busy || singleClip.locked}
                checked={!singleClip.hasExplicitEnd}
                onChange={(e) => {
                  if (e.target.checked) {
                    onPatchClip(singleClip.id, { end: undefined, exitEffect: "none" });
                  } else {
                    const suggested = clamp(
                      Math.max(singleClip.start + 1.5, safeDuration - 0.5),
                      Math.min(safeDuration, singleClip.start + 0.25),
                      safeDuration,
                    );
                    onPatchClip(singleClip.id, { end: Number(suggested.toFixed(2)) });
                  }
                }}
              />
              <span>{t("motion.el.exitStayEnd")}</span>
            </label>

            <div className="cw-mi-grid-2">
              <label className="cw-mi-num-field">
                <span>{t("motion.el.enterEffect")}</span>
                <select
                  disabled={busy || singleClip.locked}
                  value={singleClip.enterEffect}
                  onChange={(e) =>
                    onPatchClip(singleClip.id, {
                      enterEffect: e.target.value as MotionWebEnterEffect,
                    })
                  }
                >
                  {ENTER_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {t(opt.labelKey)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.enterDuration")}</span>
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  max={10}
                  disabled={busy || singleClip.locked}
                  value={Number(singleClip.enterDuration.toFixed(2))}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { enterDuration: Number(clamp(val, 0.05, 10).toFixed(2)) },
                      `ins-edur:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.exitEffect")}</span>
                <select
                  disabled={busy || singleClip.locked || !singleClip.hasExplicitEnd}
                  value={singleClip.exitEffect}
                  onChange={(e) =>
                    onPatchClip(singleClip.id, {
                      exitEffect: e.target.value as MotionWebExitEffect,
                    })
                  }
                >
                  {EXIT_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {t(opt.labelKey)}
                    </option>
                  ))}
                </select>
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.exitDuration")}</span>
                <input
                  type="number"
                  step={0.05}
                  min={0.05}
                  max={10}
                  disabled={busy || singleClip.locked || !singleClip.hasExplicitEnd}
                  value={Number(singleClip.exitDuration.toFixed(2))}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { exitDuration: Number(clamp(val, 0.05, 10).toFixed(2)) },
                      `ins-xdur:${singleClip.id}`,
                    );
                  }}
                />
              </label>
            </div>

            <label className="cw-mi-num-field">
              <span>{t("motion.el.loop.title")}</span>
              <select
                disabled={busy || singleClip.locked}
                value={singleClip.loopEffect}
                onChange={(e) =>
                  onPatchClip(singleClip.id, {
                    loopEffect: e.target.value as MotionWebLoopEffect,
                  })
                }
              >
                {LOOP_OPTIONS.map((opt) => (
                  <option key={opt.value} value={opt.value}>
                    {t(opt.labelKey)}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <div className="cw-mi-section">
            <div className="cw-mi-grid-2">
              <label className="cw-mi-num-field">
                <span>{t("motion.el.offsetX")}</span>
                <input
                  type="number"
                  step={4}
                  disabled={busy || singleClip.locked}
                  value={Math.round(singleClip.dx)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { dx: clamp(Math.round(val), -3840, 3840) },
                      `ins-dx:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.offsetY")}</span>
                <input
                  type="number"
                  step={4}
                  disabled={busy || singleClip.locked}
                  value={Math.round(singleClip.dy)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { dy: clamp(Math.round(val), -2160, 2160) },
                      `ins-dy:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.scaleLabel")} (%)</span>
                <input
                  type="number"
                  step={5}
                  min={10}
                  max={450}
                  disabled={busy || singleClip.locked}
                  value={Math.round(singleClip.scale * 100)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { scale: Number(clamp(val / 100, 0.1, 4.5).toFixed(3)) },
                      `ins-sc:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.rotation")}</span>
                <input
                  type="number"
                  step={1}
                  min={-360}
                  max={360}
                  disabled={busy || singleClip.locked}
                  value={Math.round(singleClip.rotation)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { rotation: clamp(Math.round(val), -360, 360) },
                      `ins-rot:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.opacity")} (%)</span>
                <input
                  type="number"
                  step={5}
                  min={0}
                  max={100}
                  disabled={busy || singleClip.locked}
                  value={Math.round(singleClip.opacity * 100)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { opacity: Number(clamp(val / 100, 0, 1).toFixed(3)) },
                      `ins-op:${singleClip.id}`,
                    );
                  }}
                />
              </label>
              <label className="cw-mi-num-field">
                <span>{t("motion.el.zIndex")}</span>
                <input
                  type="number"
                  step={1}
                  min={-100}
                  max={1000}
                  disabled={busy || singleClip.locked}
                  value={getEffectiveZ(singleClip)}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    onPatchClip(
                      singleClip.id,
                      { zIndex: clamp(Math.round(val), -100, 1000) },
                      `ins-z:${singleClip.id}`,
                    );
                  }}
                />
              </label>
            </div>
          </div>
        </div>
      ) : (
        <div className="cw-m3-inspector-scroll">
          <div className="cw-mi-section">
            <div className="cw-mi-quick-row">
              <button
                type="button"
                className="cw-mi-mini-btn is-danger"
                disabled={busy}
                onClick={() =>
                  onDeleteClips(
                    selectedClips.filter((c) => !c.locked).map((c) => c.id),
                  )
                }
              >
                {t("motion.el.delete")} ({selectedClips.length})
              </button>
            </div>
            <div className="cw-mi-layer-list">
              {selectedClips.map((item) => (
                <div key={item.id} className="cw-mi-layer-row is-selected">
                  <button
                    type="button"
                    className="cw-mi-layer-select"
                    onClick={() => onSelectIds([item.id], true)}
                  >
                    <span className={`cw-mi-segment-kind is-${item.track}`}>
                      {item.track === "text"
                        ? t("motion.el.type.text")
                        : item.track === "video"
                          ? t("motion.el.type.video")
                          : t("motion.el.type.motion")}
                    </span>
                    <span className="cw-mi-layer-name" title={item.name}>
                      {item.name}
                    </span>
                  </button>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
