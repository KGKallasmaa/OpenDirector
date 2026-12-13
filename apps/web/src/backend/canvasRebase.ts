/** 3-Way Auto-Rebase for canvas documents with 4 atomic coupling groups and world-coordinate guard.
 * Never mutates base/local/remote inputs in place. */

import type { CanvasDocument, CanvasNode } from "../features/providers/model.ts";

export type CouplingGroup =
  | "model_parameters"
  | "audio_parameters"
  | "video_references"
  | "geometry_hierarchy";

export type NodeConflictResolution = "keepMine" | "takeTheirs";

export interface NodeRebaseConflict {
  nodeId: string;
  label: string;
  groups: CouplingGroup[];
  fields: string[];
  localNode: CanvasNode;
  remoteNode: CanvasNode;
}

export interface CanvasRebaseResult {
  merged: CanvasDocument;
  conflicts: NodeRebaseConflict[];
  autoMergedNodeIds: string[];
  conflictedNodeIds: string[];
}

const COUPLING_GROUPS: Record<CouplingGroup, readonly string[]> = {
  model_parameters: ["modelConfigId", "parameters", "model", "provider"],
  audio_parameters: [
    "audioTask",
    "voiceId",
    "speechRate",
    "audioOptions",
    "audioParameters",
    "generateAudioOptions",
  ],
  video_references: ["videoMode", "references", "frameRoles", "referenceIds"],
  geometry_hierarchy: ["parentId", "position", "extent", "width", "height"],
};

function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

function equal(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function groupSnapshot(node: CanvasNode, keys: readonly string[]): Record<string, unknown> {
  const data = (node.data ?? {}) as Record<string, unknown>;
  const raw = node as unknown as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const key of keys) {
    if (key in raw) out[`node.${key}`] = raw[key];
    if (key in data) out[`data.${key}`] = data[key];
  }
  return out;
}

function mergeNode(
  base: CanvasNode,
  local: CanvasNode,
  remote: CanvasNode,
): { merged: CanvasNode; conflict?: NodeRebaseConflict } {
  if (equal(local, remote)) return { merged: structuredClone(remote) };
  if (equal(base, local)) return { merged: structuredClone(remote) };
  if (equal(base, remote)) return { merged: structuredClone(local) };

  const conflictedGroups: CouplingGroup[] = [];
  const conflictedFields: string[] = [];

  const mergedNode = structuredClone(remote) as unknown as Record<string, unknown>;
  const mergedData = structuredClone((remote.data ?? {}) as Record<string, unknown>);
  mergedNode.data = mergedData;

  const groupedKeys = new Set<string>();
  for (const [groupName, keys] of Object.entries(COUPLING_GROUPS) as [CouplingGroup, readonly string[]][]) {
    for (const k of keys) groupedKeys.add(k);
    const bSnap = groupSnapshot(base, keys);
    const lSnap = groupSnapshot(local, keys);
    const rSnap = groupSnapshot(remote, keys);
    const localChanged = !equal(bSnap, lSnap);
    const remoteChanged = !equal(bSnap, rSnap);
    if (localChanged && remoteChanged && !equal(lSnap, rSnap)) {
      conflictedGroups.push(groupName);
      continue;
    }
    if (localChanged && !remoteChanged) {
      const localRaw = local as unknown as Record<string, unknown>;
      const localData = (local.data ?? {}) as Record<string, unknown>;
      for (const key of keys) {
        if (key in localRaw) mergedNode[key] = structuredClone(localRaw[key]);
        else delete mergedNode[key];
        if (key in localData) mergedData[key] = structuredClone(localData[key]);
        else delete mergedData[key];
      }
    }
  }

  const baseData = (base.data ?? {}) as Record<string, unknown>;
  const localData = (local.data ?? {}) as Record<string, unknown>;
  const remoteData = (remote.data ?? {}) as Record<string, unknown>;
  const allDataKeys = new Set([
    ...Object.keys(baseData),
    ...Object.keys(localData),
    ...Object.keys(remoteData),
  ]);
  for (const key of allDataKeys) {
    if (groupedKeys.has(key)) continue;
    const bVal = baseData[key];
    const lVal = localData[key];
    const rVal = remoteData[key];
    const localChanged = !equal(bVal, lVal);
    const remoteChanged = !equal(bVal, rVal);
    if (localChanged && remoteChanged && !equal(lVal, rVal)) {
      conflictedFields.push(key);
    } else if (localChanged && !remoteChanged) {
      if (lVal === undefined) delete mergedData[key];
      else mergedData[key] = structuredClone(lVal);
    }
  }

  const finalNode = mergedNode as unknown as CanvasNode;
  if (conflictedGroups.length || conflictedFields.length) {
    const label =
      typeof (local.data as Record<string, unknown> | undefined)?.title === "string"
        ? ((local.data as Record<string, unknown>).title as string)
        : local.id;
    return {
      merged: finalNode,
      conflict: {
        nodeId: local.id,
        label,
        groups: conflictedGroups,
        fields: conflictedFields,
        localNode: structuredClone(local),
        remoteNode: structuredClone(remote),
      },
    };
  }
  return { merged: finalNode };
}

/** 3-way rebase local document edits on top of a newer remote snapshot without mutating inputs. */
export function rebaseCanvasDocument(
  base: CanvasDocument,
  local: CanvasDocument,
  remote: CanvasDocument,
): CanvasRebaseResult {
  const baseById = new Map(base.nodes.map((n) => [n.id, n]));
  const localById = new Map(local.nodes.map((n) => [n.id, n]));
  const remoteById = new Map(remote.nodes.map((n) => [n.id, n]));

  const conflicts: NodeRebaseConflict[] = [];
  const autoMergedNodeIds: string[] = [];
  const mergedNodes: CanvasNode[] = [];
  const seen = new Set<string>();

  for (const remoteNode of remote.nodes) {
    seen.add(remoteNode.id);
    const baseNode = baseById.get(remoteNode.id);
    const localNode = localById.get(remoteNode.id);
    if (!localNode) {
      // Deleted locally vs modified remotely: keep remote only if remote changed after base.
      if (baseNode && !equal(baseNode, remoteNode)) {
        mergedNodes.push(structuredClone(remoteNode));
      } else if (!baseNode) {
        // Newly added remotely.
        mergedNodes.push(structuredClone(remoteNode));
      }
      continue;
    }
    if (!baseNode) {
      mergedNodes.push(structuredClone(localNode));
      continue;
    }
    const result = mergeNode(baseNode, localNode, remoteNode);
    mergedNodes.push(result.merged);
    if (result.conflict) {
      conflicts.push(result.conflict);
    } else if (!equal(remoteNode, result.merged)) {
      autoMergedNodeIds.push(remoteNode.id);
    }
  }

  for (const localNode of local.nodes) {
    if (seen.has(localNode.id)) continue;
    // Newly created locally (not in base, not yet in remote).
    if (!baseById.has(localNode.id)) {
      mergedNodes.push(structuredClone(localNode));
      autoMergedNodeIds.push(localNode.id);
    }
  }

  let mergedEdges: CanvasDocument["edges"];
  if (equal(base.edges, local.edges)) {
    mergedEdges = structuredClone(remote.edges);
  } else if (equal(base.edges, remote.edges)) {
    mergedEdges = structuredClone(local.edges);
  } else {
    const baseEdgeById = new Map(base.edges.map((e) => [e.id, e]));
    const localEdgeById = new Map(local.edges.map((e) => [e.id, e]));
    const nextEdges: CanvasDocument["edges"] = [];
    const seenEdges = new Set<string>();
    for (const remoteEdge of remote.edges) {
      seenEdges.add(remoteEdge.id);
      const baseEdge = baseEdgeById.get(remoteEdge.id);
      const localEdge = localEdgeById.get(remoteEdge.id);
      if (!localEdge) {
        // Keep remote edge if newly added remotely or modified remotely after base.
        if (!baseEdge || !equal(baseEdge, remoteEdge)) {
          nextEdges.push(structuredClone(remoteEdge));
        }
        continue;
      }
      if (!baseEdge) {
        nextEdges.push(structuredClone(localEdge));
        continue;
      }
      nextEdges.push(
        equal(baseEdge, remoteEdge)
          ? structuredClone(localEdge)
          : structuredClone(remoteEdge),
      );
    }
    for (const localEdge of local.edges) {
      if (seenEdges.has(localEdge.id)) continue;
      if (!baseEdgeById.has(localEdge.id)) {
        nextEdges.push(structuredClone(localEdge));
      }
    }
    mergedEdges = nextEdges;
  }

  return {
    merged: {
      ...structuredClone(remote),
      nodes: mergedNodes,
      edges: mergedEdges,
    },
    conflicts,
    autoMergedNodeIds,
    conflictedNodeIds: conflicts.map((c) => c.nodeId),
  };
}

/** Apply explicit node-level conflict resolutions ("keepMine" | "takeTheirs") to a rebased document. */
export function resolveNodeConflicts(
  rebased: CanvasRebaseResult,
  resolutions: Record<string, NodeConflictResolution>,
): CanvasDocument {
  const conflictMap = new Map(rebased.conflicts.map((c) => [c.nodeId, c]));
  const nodes = rebased.merged.nodes.map((node) => {
    const conflict = conflictMap.get(node.id);
    if (!conflict) return node;
    const choice = resolutions[node.id] ?? "takeTheirs";
    switch (choice) {
      case "keepMine":
        return structuredClone(conflict.localNode);
      case "takeTheirs":
        return structuredClone(conflict.remoteNode);
      default: {
        const exhaustive: never = choice;
        return exhaustive;
      }
    }
  });
  return { ...rebased.merged, nodes };
}
