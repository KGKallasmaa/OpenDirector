import type { ProjectSnapshot } from "../../../contracts/generated.ts";
import type { CanvasDocument } from "../../providers/model.ts";
import type { SaveQueueEntryOptions } from "../saveQueue.ts";

export interface AutosaveState {
  epoch: () => number;
  current: () => CanvasDocument;
}

/** Whether a scheduled automatic save still belongs to the live document. */
export function canRunScheduledAutosave(
  scheduledEpoch: number,
  snapshot: CanvasDocument,
  state: AutosaveState,
  blocked: boolean,
) {
  return (
    !blocked &&
    scheduledEpoch === state.epoch() &&
    state.current() === snapshot
  );
}

/** Execution-time guard for a queued automatic save. */
export function automaticSaveEntry(
  snapshot: CanvasDocument,
  scheduledEpoch: number,
  state: AutosaveState,
): SaveQueueEntryOptions {
  return {
    automatic: true,
    isCurrent: () =>
      scheduledEpoch === state.epoch() && state.current() === snapshot,
  };
}

/** Install a clean external projection refresh and invalidate older autosaves. */
export function installRefreshedProjection(
  projection: { baseline: CanvasDocument; basis: ProjectSnapshot },
  snapshot: ProjectSnapshot,
  document: CanvasDocument,
  invalidateAutosave: () => void,
) {
  invalidateAutosave();
  projection.baseline = document;
  projection.basis = snapshot;
  return document;
}
