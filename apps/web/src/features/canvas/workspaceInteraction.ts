import type { GenerationRequest, ReferenceInput } from "../../backend/generation.ts";
import {
  backendAspectRatios,
  backendBlocker,
  backendModel,
  backendReferences,
  backendVideoMode,
  modelLabel,
  serviceGenerationSettings,
  serviceVoice,
  type ModelConfig,
} from "../../backend/rules.ts";
import { tNow } from "../../i18n/messages.ts";
import { assistantReferences } from "../assistant/assistantReferences.ts";
import type { PortSide } from "./connectionPorts.ts";
import { getNodeGenerationSettings } from "./generationSettings.ts";
import { presetAspectRatio } from "./generationCatalog.ts";
import { generationContent, incomingReferenceNodes } from "./generationReferenceContent.ts";
import {
  imagePresetsFromFields,
  presetImageTitles,
  presetSkillText,
  promptWithPreset,
} from "../assistant/promptSkill.ts";
import type { ResultSource } from "./linkedResults.ts";
import {
  applyCommand,
  createNode,
  derivedNodeTitle,
  takenNodeTitles,
  type CanvasCommand,
  type CanvasDocument,
  type CanvasEdge,
  type CanvasNode,
  type Point,
} from "../providers/model.ts";
import {
  applyModelResolution,
  newNodeGenerationSettings,
  resolveGenerationModel,
} from "../providers/modelResolution.ts";
import type { CanvasToolTask, ToolField } from "../media-tools/toolCatalog.ts";
import { absolutePosition } from "./geometry.ts";
import { referenceSnapshot } from "./referenceEvidence.ts";
import { agentGenerationBlocker, agentNodeSettings } from "./textGeneration.ts";

type FlowChange = {
  type: string;
  id?: string;
  selected?: boolean;
  position?: Point;
  dimensions?: { width: number; height: number } | null;
  setAttributes?: boolean | "width" | "height";
};

/** React Flow select changes merge into the current ids. Existing order stays; new ids append. */
export function mergeFlowSelection(
  ids: readonly string[],
  changes: readonly { id: string; selected: boolean }[],
): string[] {
  const next = new Set(ids);
  for (const change of changes) {
    if (change.selected) next.add(change.id);
    else next.delete(change.id);
  }
  return [...next];
}

/** Select-all addresses visible cards. Folded stack members stay behind their stack. */
export function canvasSelectAllIds(nodes: readonly CanvasNode[]): string[] {
  const hidden = new Set<string>();
  for (const node of nodes)
    if (node.type === "stack")
      for (const id of node.data.stack?.nodeIds ?? []) hidden.add(id);
  return nodes.filter((node) => !hidden.has(node.id)).map((node) => node.id);
}

/**
 * Position and resize changes become one canvas command.
 * A cancelled gesture, or a drag still inside click slop, authors nothing.
 * A resize owns the gesture, including the child-compensation position that arrives with it.
 */
export function authorFlowChanges(
  changes: readonly FlowChange[],
  gesture: { cancelled: boolean; dragging: boolean; moved: boolean },
): CanvasCommand | null {
  if (gesture.cancelled || (gesture.dragging && !gesture.moved)) return null;
  const resize = changes.find(
    (change) =>
      change.type === "dimensions" &&
      change.id &&
      change.dimensions &&
      change.setAttributes,
  );
  if (resize?.id && resize.dimensions) {
    const move = changes.find(
      (change) => change.type === "position" && change.id === resize.id,
    );
    return {
      type: "resize-node",
      id: resize.id,
      width: resize.dimensions.width,
      height: resize.dimensions.height,
      ...(move?.position ? { position: move.position } : {}),
    };
  }
  const commands = changes.flatMap((change) =>
    change.type === "position" && change.id && change.position
      ? [
          {
            type: "update-node" as const,
            id: change.id,
            patch: { position: change.position },
          },
        ]
      : [],
  );
  return commands.length ? { type: "batch", commands } : null;
}

/** A dropped connection places the new node so the drop point is its facing port. */
export function placeCreatedNode(
  size: { width: number; height: number },
  where: Point,
  connected?: { direction: "source" | "target"; side?: PortSide },
  parent?: { id: string; origin: Point },
): { position: Point; parentId?: string } {
  let position = {
    x: where.x - size.width / 2,
    y: where.y - size.height / 2,
  };
  if (connected) {
    position = {
      x: where.x - (connected.direction === "target" ? size.width : 0),
      y: where.y - size.height / 2,
    };
    if (connected.side === "left")
      position = { x: where.x - size.width, y: where.y - size.height / 2 };
    if (connected.side === "top")
      position = { x: where.x - size.width / 2, y: where.y - size.height };
    if (connected.side === "bottom")
      position = { x: where.x - size.width / 2, y: where.y };
  }
  if (parent)
    position = {
      x: position.x - parent.origin.x,
      y: position.y - parent.origin.y,
    };
  return { position, ...(parent ? { parentId: parent.id } : {}) };
}

/** A connection drag opens the creation menu only after it leaves the handle as an unfinished link. */
export function connectionDragReleased(input: {
  spacePressed: boolean;
  cancelled: boolean;
  moved: boolean;
  start: Point | null;
  point: Point | null;
  isValid: boolean;
  hasEndpoints: boolean;
}): boolean {
  if (input.spacePressed || input.cancelled) return false;
  if (
    !input.point ||
    !input.start ||
    (!input.moved &&
      Math.hypot(input.point.x - input.start.x, input.point.y - input.start.y) <=
        4)
  )
    return false;
  return !input.isValid && input.hasEndpoints;
}

/** The menu anchors to the pane or an unlocked group. A drop on any other node is ignored. */
export function droppedConnectionTarget(input: {
  toNodeId?: string | null;
  groupId?: string | null;
  onPane: boolean;
  fromNodeId: string;
  direction: "source" | "target";
}): { id: string; direction: "source" | "target"; parentId?: string } | null {
  if (input.toNodeId && input.toNodeId !== input.groupId) return null;
  if (!input.groupId && !input.onPane) return null;
  return {
    id: input.fromNodeId,
    direction: input.direction,
    ...(input.groupId ? { parentId: input.groupId } : {}),
  };
}

export type CanvasKeyAction =
  | { type: "edit-text" }
  | { type: "history"; forward: boolean }
  | { type: "select-all" }
  | { type: "reorder"; direction: "front" | "back" | "forward" | "backward" }
  | { type: "duplicate" }
  | { type: "group"; ungroup: boolean }
  | { type: "save" }
  | { type: "import" }
  | { type: "delete" }
  | { type: "fit"; selection: boolean }
  | { type: "add-text" }
  | { type: "preview" }
  | { type: "help" }
  | { type: "nudge"; delta: Point };

/** Keyboard actions once the workspace has decided the event belongs to the canvas. */
export function canvasKeyAction(input: {
  key: string;
  code: string;
  mod: boolean;
  shift: boolean;
  editText: boolean;
  hasSingle: boolean;
}): CanvasKeyAction | null {
  const key = input.key.toLowerCase();
  if (!input.mod && input.key === "Enter" && input.editText)
    return { type: "edit-text" };
  if (input.mod && key === "z") return { type: "history", forward: input.shift };
  if (input.mod && key === "y") return { type: "history", forward: true };
  if (input.mod && key === "a") return { type: "select-all" };
  if (
    input.mod &&
    (input.code === "BracketLeft" || input.code === "BracketRight")
  )
    return {
      type: "reorder",
      direction:
        input.code === "BracketLeft"
          ? input.shift
            ? "back"
            : "backward"
          : input.shift
            ? "front"
            : "forward",
    };
  if (input.mod && key === "d") return { type: "duplicate" };
  if (input.mod && key === "g") return { type: "group", ungroup: input.shift };
  if (input.mod && key === "s") return { type: "save" };
  if (input.mod && key === "o") return { type: "import" };
  if (input.key === "Delete" || input.key === "Backspace")
    return { type: "delete" };
  if (input.shift && input.code === "Digit1")
    return { type: "fit", selection: false };
  if (input.shift && input.code === "Digit2")
    return { type: "fit", selection: true };
  if (!input.mod && key === "t") return { type: "add-text" };
  if (!input.mod && key === "f" && input.hasSingle) return { type: "preview" };
  if (!input.mod && input.key === "?") return { type: "help" };
  if (
    ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(input.key)
  ) {
    const step = input.shift ? 10 : 1;
    return {
      type: "nudge",
      delta: {
        x:
          input.key === "ArrowLeft"
            ? -step
            : input.key === "ArrowRight"
              ? step
              : 0,
        y:
          input.key === "ArrowUp"
            ? -step
            : input.key === "ArrowDown"
              ? step
              : 0,
      },
    };
  }
  return null;
}


type SubmissionAsset = { id: string; kind?: string | null; size?: number; name?: string };

/** Identity keys used to avoid counting a pinned asset that already arrives as a follow node. */
function precheckSourceKeys(node: CanvasNode): string[] {
  return [
    `id:${node.id}`,
    ...(node.data.backendAssetId ? [`asset:${node.data.backendAssetId}`] : []),
    ...(node.data.src ? [`src:${node.data.src}`] : []),
  ];
}

/**
 * Pinned assets included in run-before reference checks.
 * Missing asset metadata is skipped so the composer does not throw during precheck.
 * A pinned tag that already arrives as a follow node is not counted twice.
 */
export function pinnedPrecheckNodes(input: {
  node: CanvasNode;
  incoming: readonly CanvasNode[];
  assets: readonly SubmissionAsset[];
}): CanvasNode[] {
  const used = new Set(input.incoming.flatMap(precheckSourceKeys));
  const extras: CanvasNode[] = [];
  for (const part of input.node.data.promptContent ?? []) {
    if (part.type !== "reference" || part.binding !== "asset") continue;
    const asset = input.assets.find((item) => item.id === part.assetId);
    const kind = asset?.kind;
    if (!kind || !["text", "image", "video", "audio"].includes(kind)) continue;
    const keys = [
      `asset:${part.assetId}`,
      ...(part.fingerprint ? [`fp:${part.fingerprint}`] : []),
    ];
    if (keys.some((key) => used.has(key))) continue;
    const extra = createNode(
      kind as "text" | "image" | "video" | "audio",
      { x: 0, y: 0 },
      {
        title: part.name,
        backendAssetId: part.assetId,
        ...(kind === "text"
          ? { text: part.name || " " }
          : {
              src: `pinned-asset:${part.assetId}`,
              assetState: "ready" as const,
            }),
        ...(typeof asset.size === "number" ? { byteSize: asset.size } : {}),
      },
    );
    for (const key of [...precheckSourceKeys(extra), ...keys]) used.add(key);
    extras.push(extra);
  }
  return extras;
}

export function presetReferenceSources(input: {
  node: CanvasNode;
  incoming: readonly CanvasNode[];
  assets: readonly SubmissionAsset[];
}): CanvasNode[] {
  // Resolution walks mentioned bindings first, regardless of how they are bound.
  // Keep pinned and followed candidates until the preset expands subjects and
  // deduplicates by the actual assets, in that order.
  const assets = new Map(input.assets.map((asset) => [asset.id, asset]));
  const pinned = pinnedPrecheckNodes({ ...input, incoming: [] }).map((node) => ({
    ...node,
    data: {
      ...node.data,
      title: assets.get(node.data.backendAssetId ?? "")?.name ?? node.data.title,
    },
  }));
  const followedById = new Map(input.incoming.map((node) => [node.id, node]));
  const pinnedByAsset = new Map(pinned.map((node) => [node.data.backendAssetId, node]));
  const mentioned = (input.node.data.promptContent ?? []).flatMap((part) => {
    if (part.type !== "reference") return [];
    const source = part.binding === "asset"
      ? pinnedByAsset.get(part.assetId)
      : followedById.get(part.nodeId ?? "");
    return source ? [source] : [];
  });
  return [...new Set([...mentioned, ...input.incoming, ...pinned])];
}

/** Pinned prompt tokens submit the saved asset, never a canvas node invented from the label. */
export function pinnedSubmissionInputs(
  node: CanvasNode,
  assets: readonly SubmissionAsset[],
): ReferenceInput[] {
  return (node.data.promptContent ?? []).flatMap((part) => {
    if (part.type !== "reference" || part.binding !== "asset") return [];
    const asset = assets.find((item) => item.id === part.assetId);
    if (
      !asset?.kind ||
      !["text", "image", "video", "audio"].includes(asset.kind)
    )
      throw new Error(tNow("canvas.workspace.error.pinnedMetadataUnloaded"));
    return [
      {
        binding: "asset" as const,
        assetId: asset.id,
        fingerprint: part.fingerprint,
        referenceId: part.referenceId,
        kind: asset.kind as "image" | "video" | "audio" | "text",
        title: part.name,
      },
    ];
  });
}

export type ServiceGenerationPlan =
  | { status: "blocked"; message: string | null }
  | {
      status: "ready";
      request: GenerationRequest;
      origin: ResultSource;
      count: number;
      label: string;
    };

/** The request the workspace submits for an image, video, or audio node. */
export function serviceGenerationPlan(input: {
  document: Pick<CanvasDocument, "id" | "title" | "nodes">;
  node: CanvasNode;
  incoming: readonly CanvasNode[];
  models: readonly ModelConfig[];
  assets: readonly SubmissionAsset[];
  /** Preset instructions used to preflight the effective prompt. */
  promptPrefix?: string;
}): ServiceGenerationPlan {
  const settings = getNodeGenerationSettings(input.node, input.models);
  const config = backendModel(settings, input.models);
  const pinned = pinnedPrecheckNodes(input);
  const checkedSettings = { ...settings, prompt: promptWithPreset(settings.prompt, input.promptPrefix) };
  const blocked = backendBlocker(checkedSettings, input.incoming, input.models, pinned);
  if (blocked || !config)
    return { status: "blocked", message: blocked };
  const references = backendReferences(settings, input.incoming, config);
  const request: GenerationRequest = {
    documentId: input.document.id,
    documentTitle: input.document.title,
    nodeId: input.node.id,
    promptContent: generationContent(input.node, input.incoming),
    config,
    kind: settings.mode,
    prompt: settings.prompt,
    title: input.node.data.title,
    videoMode: backendVideoMode(settings, references, config),
    durationSeconds: config.inputRules.videoCapabilities
      ? settings.durationSeconds
      : undefined,
    aspectRatio: settings.aspectRatio,
    resolution: settings.resolution,
    voice: serviceVoice(settings),
    references: [
      ...assistantReferences(input.incoming).map((item) => ({
        ...item,
        contextOnly: !references.some(
          ({ node: source }) =>
            source.id === item.nodeId &&
            source.data.kind === item.kind &&
            (item.kind === "text" || source.data.src === item.src),
        ),
      })),
      ...pinnedSubmissionInputs(input.node, input.assets).map((item) => ({
        ...item,
        contextOnly:
          settings.mode === "audio" ||
          (settings.mode === "video" &&
            settings.videoMode === "first-last" &&
            item.kind === "image" &&
            references.some((ref) => ref.role === "firstFrame")),
      })),
    ],
  };
  return {
    status: "ready",
    request,
    origin: {
      documentId: input.document.id,
      nodeId: input.node.id,
      kind: input.node.type,
      src: input.node.data.src,
      referenceInputs: referenceSnapshot(
        references.map(
          (item) =>
            input.document.nodes.find((node) => node.id === item.node.id) ??
            item.node,
        ),
      ),
    },
    count: settings.mode === "audio" ? 1 : (settings.count ?? 1),
    label: settings.prompt || input.node.data.title,
  };
}

export function imagePresetPromptPrefix(input: {
  node: CanvasNode;
  sources?: readonly CanvasNode[];
  models: readonly ModelConfig[];
  fields?: readonly Pick<ToolField, "key" | "options">[];
}): string | undefined {
  if (input.node.type !== "image") return undefined;
  // The persisted choice leads the prompt; the chip only mirrors it.
  const settings = getNodeGenerationSettings(input.node, input.models);
  const value = settings.imagePreset ?? "none";
  if (value === "none") return undefined;
  const preset = imagePresetsFromFields(input.fields).find(
    (item) => item.value === value,
  );
  if (!preset) return undefined;
  const config = backendModel(settings, input.models);
  return presetSkillText(
    preset,
    presetImageTitles(settings, input.sources ?? [], config),
    settings.faceEmphasis === true,
  );
}

export function usesPresetGenerationNode(
  task: Pick<CanvasToolTask, "tool" | "parameters">,
  fields?: readonly Pick<ToolField, "key" | "options">[],
): boolean {
  if (task.tool !== "image-presets") return false;
  const value = task.parameters.preset;
  if (typeof value !== "string" || value === "none") return false;
  const option = fields
    ?.find((field) => field.key === "preset")
    ?.options?.find((item) => String(item.value) === value);
  if (!option) return false;
  const prompts = option.prompts?.length ?? 0;
  const textPrompts =
    option.textPrompts?.length ?? (option.textPrompt ? 1 : 0);
  return prompts === 1 && textPrompts <= 1;
}

export function configureServiceGenerationDocument(
  document: CanvasDocument,
  request: GenerationRequest,
  models: readonly ModelConfig[],
): CanvasDocument {
  return {
    ...document,
    nodes: document.nodes.map((node) =>
      node.id !== request.nodeId
        ? node
        : {
            ...node,
            data: {
              ...node.data,
              prompt: request.prompt,
              ...(request.kind === "text"
                ? {
                    agentSettings: {
                      modelConfigId: request.config.id,
                      thinking: request.thinking ?? "auto",
                      maxTokens: request.maxTokens ?? 8192,
                    },
                  }
                : {
                    settings: {
                      ...getNodeGenerationSettings(node, models),
                      model: modelLabel(request.config),
                      modelConfigId: request.config.id,
                      prompt: request.prompt,
                    },
                  }),
            },
          },
    ),
  };
}

export type PresetGenerationPlan =
  | { status: "blocked"; message: string | null }
  | {
      status: "ready";
      document: CanvasDocument;
      submissionDocument: CanvasDocument;
      node: CanvasNode;
      edgeId: string;
      plan: Extract<ServiceGenerationPlan, { status: "ready" }>;
    };

export function presetGenerationPlan(input: {
  document: CanvasDocument;
  source: CanvasNode;
  task: CanvasToolTask;
  models: readonly ModelConfig[];
  assets: readonly SubmissionAsset[];
  title: string;
  fields?: readonly Pick<ToolField, "key" | "options">[];
}): PresetGenerationPlan {
  const preset =
    typeof input.task.parameters.preset === "string"
      ? input.task.parameters.preset
      : "none";
  const selectedId =
    typeof input.task.parameters.imageModelConfigId === "string" &&
    input.task.parameters.imageModelConfigId
      ? input.task.parameters.imageModelConfigId
      : undefined;
  let settings = newNodeGenerationSettings(
    "image",
    input.models,
    selectedId ? { image: selectedId } : undefined,
  );
  if (selectedId) {
    const resolved = applyModelResolution(
      { ...settings, modelConfigId: selectedId },
      resolveGenerationModel(
        { modelConfigId: selectedId },
        "image",
        input.models,
      ),
    );
    const config = backendModel(resolved, input.models);
    settings =
      config?.kind === "image"
        ? serviceGenerationSettings(
            { ...resolved, model: modelLabel(config) },
            config,
            [input.source],
            true,
          )
        : resolved;
  }
  const config = backendModel(settings, input.models);
  const aspectRatio = config
    ? presetAspectRatio(preset, backendAspectRatios(settings, config))
    : undefined;
  settings = {
    ...settings,
    ...(aspectRatio ? { aspectRatio } : {}),
    imagePreset: preset,
    faceEmphasis:
      preset === "four-view" && input.task.parameters.faceEmphasis === true,
  };
  const documentWithDraft = {
    ...input.document,
    nodes: input.document.nodes.map((node) =>
      node.id === input.source.id
        ? {
            ...node,
            data: { ...node.data, taskDraft: structuredClone(input.task) },
          }
        : node,
    ),
  };
  const base = absolutePosition(input.source, documentWithDraft.nodes);
  const node = createNode(
    "image",
    { x: base.x + input.source.width + 100, y: base.y },
    {
      title: derivedNodeTitle(input.title, takenNodeTitles(input.document)),
      settings,
    },
  );
  const edge: CanvasEdge = {
    id: crypto.randomUUID(),
    source: input.source.id,
    target: node.id,
    intent: "generation_input",
  };
  const document = applyCommand(documentWithDraft, {
    type: "batch",
    commands: [
      { type: "add-nodes", nodes: [node] },
      { type: "add-edge", edge },
    ],
  });
  const created = document.nodes.find((item) => item.id === node.id)!;
  const incoming = incomingReferenceNodes(document, created.id, true);
  const sources = presetReferenceSources({
    node: created,
    incoming,
    assets: input.assets,
  });
  const promptPrefix = imagePresetPromptPrefix({
    node: created,
    sources,
    models: input.models,
    fields: input.fields,
  });
  const plan = serviceGenerationPlan({
    document,
    node: created,
    incoming,
    models: input.models,
    assets: input.assets,
    promptPrefix,
  });
  if (plan.status === "blocked")
    return { status: "blocked", message: plan.message };
  const submissionDocument = configureServiceGenerationDocument(
    document,
    plan.request,
    input.models,
  );
  return {
    status: "ready",
    document,
    submissionDocument,
    node:
      submissionDocument.nodes.find((item) => item.id === created.id) ??
      created,
    edgeId: edge.id,
    plan,
  };
}

export type TextGenerationPlan =
  | { status: "blocked"; message: string | null }
  | { status: "ready"; request: GenerationRequest; origin: ResultSource; label: string };

/** The request the workspace submits for a text node. */
export function textGenerationPlan(input: {
  document: Pick<CanvasDocument, "id" | "title" | "nodes">;
  node: CanvasNode;
  incoming: readonly CanvasNode[];
  models: readonly ModelConfig[];
  assets: readonly SubmissionAsset[];
}): TextGenerationPlan {
  const settings = agentNodeSettings(input.node);
  const agents = input.models.filter((model) => model.kind === "agent");
  const config = agents.find(
    (model) => model.id === (settings.modelConfigId ?? agents[0]?.id),
  );
  const blocker = agentGenerationBlocker(input.node, input.incoming, config);
  if (blocker || !config) return { status: "blocked", message: blocker };
  return {
    status: "ready",
    label: input.node.data.title,
    request: {
      documentId: input.document.id,
      documentTitle: input.document.title,
      nodeId: input.node.id,
      promptContent: generationContent(input.node, input.incoming),
      config,
      kind: "text",
      prompt: input.node.data.prompt,
      title: input.node.data.title,
      videoMode: "first_frame",
      thinking: settings.thinking,
      maxTokens: settings.maxTokens,
      references: [
        ...assistantReferences(input.incoming),
        ...pinnedSubmissionInputs(input.node, input.assets),
      ],
    },
    origin: {
      documentId: input.document.id,
      nodeId: input.node.id,
      kind: "text",
      text: input.node.data.text,
      referenceInputs: referenceSnapshot([...input.incoming]),
    },
  };
}
