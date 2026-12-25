import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
} from "react";
import { useI18n } from "../../i18n/I18nProvider.tsx";
import { CanvasIcon } from "../canvas/CanvasIcon.tsx";
import { TooltipButton } from "../canvas/TooltipButton.tsx";
import type { MotionData, MotionInputData } from "./motionPresets.ts";
import type {
  MotionWebClipComputedStyle,
  MotionWebClipInfo,
  MotionWebClipOverride,
} from "./motionWebDoc.ts";

export interface MotionClipTrackPanelProps {
  draft: MotionData;
  clips: MotionWebClipInfo[];
  time: number;
  busy: boolean;
  selectedElementIds: string[];
  hoveredElementId: string | null;
  computedStyles?: Record<string, MotionWebClipComputedStyle>;
  canUndo: boolean;
  canRedo: boolean;
  connectedImages: MotionInputData[];
  connectedVideos: MotionInputData[];
  onSeek: (nextTime: number) => void;
  onUndo: () => void;
  onRedo: () => void;
  onSelectIds: (ids: string[], autoSeekIfOffPlayhead?: boolean) => void;
  onHover: (id: string | null) => void;
  onPatchClip: (id: string, patch: Partial<MotionWebClipOverride>, coalesceTag?: string) => void;
  onSplitSelected: () => void;
  onInsertText: () => void;
  onInsertMedia: (kind: "image" | "video", index: number, item: MotionInputData) => void;
  onChangeDuration: (nextDuration: number) => void;
}

const LABEL_COL_WIDTH = 188;

interface DragGesture {
  clipId: string;
  mode: "move" | "left" | "right";
  pointerId: number;
  capture: HTMLElement;
  startX: number;
  origStart: number;
  origEnd: number;
  hasExplicitEnd: boolean;
  zoom: number;
  moved: boolean;
  latestStart: number;
  latestEnd: number;
}

function clamp(v: number, lo: number, hi: number): number {
  if (!Number.isFinite(v)) return lo;
  return Math.max(lo, Math.min(hi, v));
}

function formatClockTick(sec: number): string {
  const whole = Math.max(0, Math.floor(sec));
  const mm = String(Math.floor(whole / 60)).padStart(2, "0");
  const ss = String(whole % 60).padStart(2, "0");
  return `${mm}:${ss}`;
}

function snapSeconds(
  target: number,
  anchors: number[],
  zoom: number,
  enabled: boolean,
): number {
  if (!enabled) return target;
  const threshold = 7 / Math.max(10, zoom);
  let best = target;
  let bestDist = threshold;
  for (const anchor of anchors) {
    const dist = Math.abs(target - anchor);
    if (dist < bestDist) {
      bestDist = dist;
      best = anchor;
    }
  }
  return best;
}

function clipKindIcon(track: MotionWebClipInfo["track"]): string {
  if (track === "text") return "text";
  if (track === "video") return "video";
  return "motion";
}

export function MotionClipTrackPanel({
  draft,
  clips,
  time,
  busy,
  selectedElementIds,
  hoveredElementId,
  computedStyles,
  canUndo,
  canRedo,
  connectedImages,
  connectedVideos,
  onSeek,
  onUndo,
  onRedo,
  onSelectIds,
  onHover,
  onPatchClip,
  onSplitSelected,
  onInsertText,
  onInsertMedia,
  onChangeDuration,
}: MotionClipTrackPanelProps) {
  const { t } = useI18n();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [availableWidth, setAvailableWidth] = useState(640);
  const [zoom, setZoom] = useState(64);
  const [snap, setSnap] = useState(true);
  const [mediaMenuOpen, setMediaMenuOpen] = useState(false);
  const [durationInput, setDurationInput] = useState<string | null>(null);
  const [previewPatch, setPreviewPatch] = useState<{
    clipId: string;
    start: number;
    end: number;
  } | null>(null);

  const seekingPointerRef = useRef<number | null>(null);
  const dragRef = useRef<DragGesture | null>(null);
  const rafRef = useRef<number>(0);
  const pendingPreviewRef = useRef<{ clipId: string; start: number; end: number } | null>(null);

  const safeDuration =
    typeof draft.duration === "number" && Number.isFinite(draft.duration) && draft.duration > 0
      ? draft.duration
      : 6;
  const clampedTime = clamp(time, 0, safeDuration);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const update = () => {
      setAvailableWidth(Math.max(200, el.clientWidth - LABEL_COL_WIDTH));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  useEffect(
    () => () => {
      cancelAnimationFrame(rafRef.current);
    },
    [],
  );

  const sortedClips = useMemo(
    () =>
      [...clips].sort(
        (a, b) =>
          (b.hasExplicitZIndex ? b.zIndex : (computedStyles?.[b.id]?.zIndex ?? b.zIndex)) -
            (a.hasExplicitZIndex ? a.zIndex : (computedStyles?.[a.id]?.zIndex ?? a.zIndex)) ||
          b.orderIndex - a.orderIndex,
      ),
    [clips, computedStyles],
  );

  const selectedSet = useMemo(() => new Set(selectedElementIds), [selectedElementIds]);
  const laneWidth = Math.max(availableWidth, safeDuration * zoom + 48);
  const tickStep = zoom < 36 ? 2 : 1;
  const tickCount = Math.floor(laneWidth / zoom / tickStep) + 1;
  const canSplit =
    !busy &&
    selectedElementIds.length === 1 &&
    (() => {
      const target = clips.find((c) => c.id === selectedElementIds[0]);
      return Boolean(
        target && !target.locked && clampedTime > target.start + 0.12 && clampedTime < target.end - 0.12,
      );
    })();
  const hasConnectedMedia = connectedImages.length > 0 || connectedVideos.length > 0;

  const seekFromClientX = (clientX: number) => {
    const rect = contentRef.current?.getBoundingClientRect();
    if (!rect) return;
    const rawSec = (clientX - rect.left - LABEL_COL_WIDTH) / zoom;
    onSeek(clamp(rawSec, 0, safeDuration));
  };

  const handleRulerPointerDown = (e: ReactPointerEvent<HTMLElement>) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    seekingPointerRef.current = e.pointerId;
    e.currentTarget.setPointerCapture(e.pointerId);
    seekFromClientX(e.clientX);
  };

  const handleRulerPointerMove = (e: ReactPointerEvent<HTMLElement>) => {
    if (seekingPointerRef.current !== e.pointerId) return;
    seekFromClientX(e.clientX);
  };

  const handleRulerPointerEnd = (e: ReactPointerEvent<HTMLElement>) => {
    if (seekingPointerRef.current === e.pointerId) {
      seekingPointerRef.current = null;
    }
  };

  const schedulePreview = (next: { clipId: string; start: number; end: number } | null) => {
    pendingPreviewRef.current = next;
    if (!rafRef.current) {
      rafRef.current = requestAnimationFrame(() => {
        rafRef.current = 0;
        setPreviewPatch(pendingPreviewRef.current);
      });
    }
  };

  const beginClipDrag = (
    e: ReactPointerEvent<HTMLButtonElement>,
    clip: MotionWebClipInfo,
  ) => {
    if (e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    onSelectIds([clip.id], false);
    if (busy || clip.locked) return;
    const capture = contentRef.current;
    if (!capture) return;
    capture.setPointerCapture(e.pointerId);
    const edge = (e.target as HTMLElement).dataset.edge;
    const mode: DragGesture["mode"] =
      edge === "left" ? "left" : edge === "right" ? "right" : "move";
    dragRef.current = {
      clipId: clip.id,
      mode,
      pointerId: e.pointerId,
      capture,
      startX: e.clientX,
      origStart: clip.start,
      origEnd: clip.end,
      hasExplicitEnd: clip.hasExplicitEnd,
      zoom,
      moved: false,
      latestStart: clip.start,
      latestEnd: clip.end,
    };
  };

  const moveClipDrag = (e: ReactPointerEvent<HTMLDivElement>) => {
    const g = dragRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    const dx = e.clientX - g.startX;
    if (!g.moved && Math.abs(dx) < 3) return;
    g.moved = true;
    const dt = dx / g.zoom;
    const anchors = [
      0,
      safeDuration,
      clampedTime,
      ...clips.filter((c) => c.id !== g.clipId).flatMap((c) => [c.start, c.end]),
    ];

    let nextStart = g.origStart;
    let nextEnd = g.origEnd;
    if (g.mode === "move") {
      const span = Math.max(0.15, g.origEnd - g.origStart);
      const rawStart = clamp(g.origStart + dt, 0, Math.max(0, safeDuration - span));
      nextStart = clamp(
        snapSeconds(rawStart, anchors, g.zoom, snap),
        0,
        Math.max(0, safeDuration - span),
      );
      nextEnd = clamp(nextStart + span, nextStart + 0.15, safeDuration);
    } else if (g.mode === "left") {
      const rawStart = clamp(g.origStart + dt, 0, Math.max(0, g.origEnd - 0.15));
      nextStart = clamp(
        snapSeconds(rawStart, anchors, g.zoom, snap),
        0,
        Math.max(0, g.origEnd - 0.15),
      );
    } else {
      const rawEnd = clamp(g.origEnd + dt, Math.min(safeDuration, g.origStart + 0.15), safeDuration);
      nextEnd = clamp(
        snapSeconds(rawEnd, anchors, g.zoom, snap),
        Math.min(safeDuration, g.origStart + 0.15),
        safeDuration,
      );
    }

    g.latestStart = Number(nextStart.toFixed(2));
    g.latestEnd = Number(nextEnd.toFixed(2));
    schedulePreview({ clipId: g.clipId, start: g.latestStart, end: g.latestEnd });
  };

  const endClipDrag = (e: ReactPointerEvent<HTMLDivElement>, cancelled = false) => {
    const g = dragRef.current;
    if (!g || g.pointerId !== e.pointerId) return;
    dragRef.current = null;
    if (g.capture.hasPointerCapture(g.pointerId)) {
      g.capture.releasePointerCapture(g.pointerId);
    }
    cancelAnimationFrame(rafRef.current);
    rafRef.current = 0;
    pendingPreviewRef.current = null;
    setPreviewPatch(null);
    if (cancelled || !g.moved) return;

    const patch: Partial<MotionWebClipOverride> = {};
    if (g.mode === "move") {
      patch.start = g.latestStart;
      if (g.hasExplicitEnd || g.latestEnd < safeDuration - 0.05) {
        patch.end = g.latestEnd;
      }
    } else if (g.mode === "left") {
      patch.start = g.latestStart;
    } else {
      patch.end = g.latestEnd;
    }
    onPatchClip(g.clipId, patch, `track-${g.mode}:${g.clipId}`);
  };

  const commitDuration = (raw: string) => {
    setDurationInput(null);
    const val = Number(raw);
    if (Number.isFinite(val) && val >= 1) {
      onChangeDuration(val);
    }
  };

  const fitZoom = () => {
    setZoom(Math.round(clamp((availableWidth - 48) / Math.max(1, safeDuration), 16, 180)));
  };

  return (
    <section
      className="cw-m2-card cw-m2-track-card"
      data-motion-timeline-dock="true"
      aria-label={t("motion.studio.timelineTracks")}
      onClick={(e) => {
        e.stopPropagation();
        if (mediaMenuOpen) setMediaMenuOpen(false);
      }}
    >
      <div className="cw-m2-track-tools">
        <div className="cw-m2-track-tools-group">
          <TooltipButton
            type="button"
            className="cw-m2-tool-btn"
            disabled={busy || !canUndo}
            label={t("motion.editor.undo")}
            aria-label={t("motion.editor.undo")}
            onClick={onUndo}
          >
            <CanvasIcon name="undo" size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="cw-m2-tool-btn"
            disabled={busy || !canRedo}
            label={t("motion.editor.redo")}
            aria-label={t("motion.editor.redo")}
            onClick={onRedo}
          >
            <CanvasIcon name="redo" size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="cw-m2-tool-btn"
            disabled={!canSplit}
            label={t("motion.timeline.split")}
            aria-label={t("motion.timeline.split")}
            onClick={onSplitSelected}
          >
            <CanvasIcon name="split" size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="cw-m2-tool-btn"
            data-insert-default-text="true"
            disabled={busy}
            label={t("motion.inspector.addTextBtn")}
            aria-label={t("motion.inspector.addTextBtn")}
            onClick={onInsertText}
          >
            <CanvasIcon name="text" size={15} />
          </TooltipButton>
          {hasConnectedMedia && (
            <div className="cw-m2-media-menu-wrap">
              <TooltipButton
                type="button"
                className={`cw-m2-tool-btn${mediaMenuOpen ? " is-active" : ""}`}
                disabled={busy}
                label={t("motion.inspector.insertMediaClip")}
                aria-label={t("motion.inspector.insertMediaClip")}
                onClick={(e) => {
                  e.stopPropagation();
                  setMediaMenuOpen((v) => !v);
                }}
              >
                <CanvasIcon name="image" size={15} />
              </TooltipButton>
              {mediaMenuOpen && (
                <div
                  className="cw-m2-media-popover"
                  onClick={(e) => e.stopPropagation()}
                >
                  {connectedVideos.map((vid, idx) => (
                    <button
                      key={vid.id}
                      type="button"
                      data-insert-media-id={vid.id}
                      onClick={() => {
                        onInsertMedia("video", idx, vid);
                        setMediaMenuOpen(false);
                      }}
                    >
                      <CanvasIcon name="video" size={14} />
                      <span>{vid.resource.title}</span>
                    </button>
                  ))}
                  {connectedImages.map((img, idx) => (
                    <button
                      key={img.id}
                      type="button"
                      data-insert-media-id={img.id}
                      onClick={() => {
                        onInsertMedia("image", idx, img);
                        setMediaMenuOpen(false);
                      }}
                    >
                      <CanvasIcon name="image" size={14} />
                      <span>{img.resource.title}</span>
                    </button>
                  ))}
                </div>
              )}
            </div>
          )}
          <label className="cw-m2-duration-pill" title={t("motion.timeline.durationLabel")}>
            <span className="sr-only">{t("motion.timeline.durationLabel")}</span>
            <input
              type="number"
              className="cw-mt-duration-input"
              aria-label={t("motion.timeline.durationLabel")}
              min={1}
              max={300}
              step={0.5}
              disabled={busy}
              value={durationInput ?? String(safeDuration)}
              onChange={(e) => setDurationInput(e.target.value)}
              onBlur={(e) => commitDuration(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  commitDuration(e.currentTarget.value);
                  e.currentTarget.blur();
                }
              }}
            />
            <span>s</span>
          </label>
        </div>

        <div className="cw-m2-track-tools-group">
          <TooltipButton
            type="button"
            className={`cw-m2-tool-btn${snap ? " is-active" : ""}`}
            aria-pressed={snap}
            label={t("motion.studio.snapToggle")}
            aria-label={t("motion.studio.snapToggle")}
            onClick={() => setSnap((v) => !v)}
          >
            <CanvasIcon name="sliders" size={15} />
          </TooltipButton>
          <TooltipButton
            type="button"
            className="cw-m2-tool-btn"
            label={t("motion.studio.fitTimeline")}
            aria-label={t("motion.studio.fitTimeline")}
            onClick={fitZoom}
          >
            <CanvasIcon name="fit" size={15} />
          </TooltipButton>
          <input
            type="range"
            className="cw-m2-white-range cw-m2-zoom-range"
            aria-label={t("motion.timeline.zoom")}
            min={16}
            max={180}
            value={zoom}
            style={{ "--range-progress": `${((zoom - 16) / (180 - 16)) * 100}%` } as CSSProperties}
            onChange={(e) => setZoom(Number(e.target.value))}
          />
        </div>
      </div>

      <div ref={scrollRef} className="cw-m2-track-scroll">
        <div
          ref={contentRef}
          className="cw-m2-track-content"
          style={{ width: laneWidth + LABEL_COL_WIDTH }}
          onPointerMove={moveClipDrag}
          onPointerUp={(e) => endClipDrag(e)}
          onPointerCancel={(e) => endClipDrag(e, true)}
        >
          <div className="cw-m2-track-header">
            <span className="cw-m2-track-heading" aria-hidden="true" />
            <div
              className="cw-m2-track-ruler"
              style={{ width: laneWidth }}
              onPointerDown={handleRulerPointerDown}
              onPointerMove={handleRulerPointerMove}
              onPointerUp={handleRulerPointerEnd}
              onPointerCancel={handleRulerPointerEnd}
            >
              {Array.from({ length: tickCount }, (_, idx) => (
                <span key={idx} style={{ left: idx * tickStep * zoom }}>
                  {formatClockTick(idx * tickStep)}
                </span>
              ))}
              <i
                className="cw-m2-ruler-thumb"
                aria-hidden="true"
                style={{ left: clampedTime * zoom - 4 }}
              />
            </div>
          </div>

          {sortedClips.map((clip) => {
            const isSelected = selectedSet.has(clip.id);
            const isHovered = hoveredElementId === clip.id;
            const liveStart =
              previewPatch?.clipId === clip.id ? previewPatch.start : clip.start;
            const liveEnd =
              previewPatch?.clipId === clip.id ? previewPatch.end : clip.end;
            const span = Math.max(0.1, liveEnd - liveStart);

            return (
              <div
                key={clip.id}
                className={`cw-m2-track-row${isSelected ? " is-selected" : ""}${isHovered ? " is-hovered" : ""}${clip.hidden ? " is-hidden" : ""}`}
                data-layer-row-id={clip.id}
                onPointerEnter={() => onHover(clip.id)}
                onPointerLeave={() => {
                  if (hoveredElementId === clip.id) onHover(null);
                }}
              >
                <div className="cw-m2-track-label">
                  <button
                    type="button"
                    className="cw-m2-track-select cw-mi-layer-select"
                    aria-pressed={isSelected}
                    title={clip.name}
                    onClick={() => onSelectIds([clip.id], true)}
                  >
                    <CanvasIcon name={clipKindIcon(clip.track)} size={14} />
                    <span className="cw-m2-track-name">{clip.name}</span>
                  </button>
                  <div className="cw-m2-track-label-actions">
                    <button
                      type="button"
                      className={clip.hidden ? "is-active" : undefined}
                      data-layer-hide-id={clip.id}
                      aria-label={clip.hidden ? t("motion.el.show") : t("motion.el.hide")}
                      title={clip.hidden ? t("motion.el.show") : t("motion.el.hide")}
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPatchClip(clip.id, { hidden: !clip.hidden });
                      }}
                    >
                      {clip.hidden ? "⊘" : "👁"}
                    </button>
                    <button
                      type="button"
                      className={clip.locked ? "is-active" : undefined}
                      data-layer-lock-id={clip.id}
                      aria-label={clip.locked ? t("motion.el.unlock") : t("motion.el.lock")}
                      title={clip.locked ? t("motion.el.unlock") : t("motion.el.lock")}
                      disabled={busy}
                      onClick={(e) => {
                        e.stopPropagation();
                        onPatchClip(clip.id, { locked: !clip.locked });
                      }}
                    >
                      {clip.locked ? "🔒" : "🔓"}
                    </button>
                  </div>
                </div>

                <div
                  className="cw-m2-track-lane"
                  style={{ width: laneWidth }}
                  onPointerDown={(e) => {
                    if (e.target === e.currentTarget) {
                      onSelectIds([], false);
                      seekFromClientX(e.clientX);
                    }
                  }}
                >
                  <button
                    type="button"
                    className={`cw-m2-clip${clip.locked ? " is-locked" : ""}`}
                    aria-pressed={isSelected}
                    title={`${clip.name} (${liveStart.toFixed(2)}–${liveEnd.toFixed(2)}s)`}
                    style={{
                      left: liveStart * zoom,
                      width: Math.max(8, span * zoom),
                    }}
                    onPointerDown={(e) => beginClipDrag(e, clip)}
                  >
                    <i data-edge="left" className="cw-m2-clip-edge is-left" />
                    <span className="cw-m2-clip-name">{clip.name}</span>
                    <small className="cw-m2-clip-dur">{span.toFixed(2)}s</small>
                    <i data-edge="right" className="cw-m2-clip-edge is-right" />
                  </button>
                </div>
              </div>
            );
          })}

          {sortedClips.length === 0 && (
            <p className="cw-m2-empty-tracks">{t("motion.studio.emptyTracks")}</p>
          )}

          <div
            className="cw-m2-playhead"
            style={{ left: LABEL_COL_WIDTH + clampedTime * zoom }}
            role="slider"
            aria-label={t("motion.studio.playhead")}
            aria-valuemin={0}
            aria-valuemax={safeDuration}
            aria-valuenow={Number(clampedTime.toFixed(2))}
            tabIndex={0}
            onPointerDown={handleRulerPointerDown}
            onPointerMove={handleRulerPointerMove}
            onPointerUp={handleRulerPointerEnd}
            onPointerCancel={handleRulerPointerEnd}
          />
        </div>
      </div>
    </section>
  );
}
