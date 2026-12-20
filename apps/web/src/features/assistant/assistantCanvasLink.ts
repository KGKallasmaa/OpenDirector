import type { ChatCanvasLink, ChatCanvasLinkCandidate } from "../../backend/chat";
import type { MessageKey } from "../../i18n/types";

export type CanvasNodeState = "visible" | "hidden" | "missing";

export type CanvasNavigationSequence = { current: number };

export function beginCanvasNavigation(sequence: CanvasNavigationSequence) {
  const request = ++sequence.current;
  return () => request === sequence.current;
}

export type CanvasLinkAction =
  | { kind: "focus"; nodeId: string }
  | { kind: "reveal"; nodeId: string }
  | { kind: "materialize"; assetId: string }
  | { kind: "choose"; candidates: ChatCanvasLinkCandidate[] }
  | { kind: "open-project"; projectId: string; nodeId?: string }
  | { kind: "notice"; hintKey: MessageKey; projectId?: string };

const NOTICES: Record<string, MessageKey> = {
  "cross-project": "assistant.reply.canvasLink.crossProject",
  missing: "assistant.reply.canvasLink.missing",
  external: "assistant.reply.canvasLink.missing",
  ambiguous: "assistant.reply.canvasLink.ambiguous",
  materialize: "assistant.reply.canvasLink.materialize",
};

export function canvasLinkAction(link: ChatCanvasLink): CanvasLinkAction {
  if (link.status === "focused" && link.nodeId) {
    return { kind: "focus", nodeId: link.nodeId };
  }
  if (link.status === "hidden" && link.nodeId) {
    return { kind: "reveal", nodeId: link.nodeId };
  }
  if (link.status === "materialize" && link.assetId) {
    return { kind: "materialize", assetId: link.assetId };
  }
  if (link.status === "ambiguous" && link.candidates?.length) {
    return { kind: "choose", candidates: [...link.candidates] };
  }
  if (link.status === "cross-project" && link.projectId) {
    return {
      kind: "open-project",
      projectId: link.projectId,
      ...(link.nodeId ? { nodeId: link.nodeId } : {}),
    };
  }
  return {
    kind: "notice",
    hintKey: NOTICES[link.status] ?? "assistant.reply.canvasLink.missing",
    ...(link.status === "cross-project" && link.projectId
      ? { projectId: link.projectId }
      : {}),
  };
}

export type CanvasCandidateAction =
  | { kind: "focus" }
  | { kind: "reveal"; nodeId: string }
  | { kind: "materialize"; assetId: string }
  | { kind: "missing" }
  | null;

export function canvasNodeState(
  nodes: ReadonlyArray<{ id: string }>,
  hiddenNodes: ReadonlyArray<{ id: string }> | undefined,
  id: string,
): CanvasNodeState {
  if (nodes.some((node) => node.id === id)) return "visible";
  return hiddenNodes?.some((node) => node.id === id) ? "hidden" : "missing";
}

export function sameCanvasDocument(
  first: { nodes: unknown; hiddenNodes?: unknown; edges: unknown },
  second: { nodes: unknown; hiddenNodes?: unknown; edges: unknown },
): boolean {
  return (
    JSON.stringify([first.nodes, first.hiddenNodes ?? [], first.edges]) ===
    JSON.stringify([second.nodes, second.hiddenNodes ?? [], second.edges])
  );
}

export function liveFocusInstallAllowed(
  docId: string,
  pending: { id: string },
  current: { id: string },
  clientSnapshot: unknown,
  snapshot: unknown,
): boolean {
  return (
    current.id === docId &&
    current === pending &&
    clientSnapshot === snapshot
  );
}

export function canvasCandidateAction(
  candidate: ChatCanvasLinkCandidate,
  state?: CanvasNodeState | void,
): CanvasCandidateAction {
  if (candidate.nodeId) {
    const resolved = state ?? (candidate.hidden ? "hidden" : "visible");
    if (resolved === "hidden") return { kind: "reveal", nodeId: candidate.nodeId };
    if (resolved === "missing") return { kind: "missing" };
    return { kind: "focus" };
  }
  return candidate.assetId ? { kind: "materialize", assetId: candidate.assetId } : null;
}

export function canvasLinkHintKey(action: CanvasLinkAction | null): MessageKey | null {
  if (!action) return null;
  switch (action.kind) {
    case "reveal":
      return "assistant.reply.canvasLink.hiddenHint";
    case "materialize":
      return "assistant.reply.canvasLink.materialize";
    case "choose":
      return "assistant.reply.canvasLink.ambiguous";
    case "open-project":
      return "assistant.reply.canvasLink.crossProject";
    case "notice":
      return action.hintKey;
    default:
      return null;
  }
}


export function canvasLabel(
  candidate: ChatCanvasLinkCandidate,
  index: number,
  candidates: ChatCanvasLinkCandidate[],
  hiddenLabel = "",
) {
  const name = candidate.title || candidate.kind || "";
  const duplicate = candidates.some(
    (other, position) => position !== index && (other.title || other.kind || "") === name,
  );
  const suffix = [
    duplicate ? `#${index + 1}` : "",
    candidate.hidden ? hiddenLabel : "",
  ].filter(Boolean).join(" · ");
  return suffix ? `${name} · ${suffix}` : name;
}
