import type { CanvasRebaseResult } from "../../../backend/canvasRebase.ts";
import type { ProjectSnapshot } from "../../../contracts/generated.ts";
import type { CanvasDocument } from "../../providers/model.ts";

export interface PendingCanvasRebase {
  projectId: string;
  rebased: CanvasRebaseResult;
  remoteDoc: CanvasDocument;
  remoteSnapshot: ProjectSnapshot;
}

let pending: PendingCanvasRebase | null = null;
const listeners = new Set<() => void>();

export function getPendingRebase(): PendingCanvasRebase | null {
  return pending;
}

export function setPendingRebase(next: PendingCanvasRebase | null): void {
  pending = next;
  for (const listener of listeners) listener();
}

export function subscribePendingRebase(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
