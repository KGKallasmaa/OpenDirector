import assert from "node:assert/strict";
import test from "node:test";
import projectFixture from "../../fixtures/creation-project.json" with { type: "json" };
import type { ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";
import { CreationClient } from "../../../apps/web/src/backend/creationClient.ts";
import { CreationProjection } from "../../../apps/web/src/backend/creationProjection.ts";
import type { ModelConfig } from "../../../apps/web/src/backend/rules.ts";
import {
  createCanvasToolTask,
  type ToolField,
} from "../../../apps/web/src/features/media-tools/toolCatalog.ts";
import {
  createDocument,
  createNode,
} from "../../../apps/web/src/features/providers/model.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import * as canvasInteraction from "../../../apps/web/src/features/canvas/workspaceInteraction.ts";
import { incomingReferenceNodes } from "../../../apps/web/src/features/canvas/generationReferenceContent.ts";
import {
  appendPendingResult,
  appendPresetGeneration,
  pendingResultNode,
} from "../../../apps/web/src/features/canvas/linkedResults.ts";
import {
  imagePresetsFromFields,
  presetImageTitles,
  supportsFaceEmphasis,
} from "../../../apps/web/src/features/assistant/promptSkill.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";

setActiveLocale("zh-CN");

const {
  imagePresetPromptPrefix,
  presetGenerationPlan,
  presetReferenceSources,
  serviceGenerationPlan,
  usesPresetGenerationNode,
} = canvasInteraction;

const imageModel = (id: string, modelId: string): ModelConfig => ({
  id,
  kind: "image",
  url: "http://127.0.0.1:8010/v1",
  modelId,
  connectionType: "self_hosted",
  protocol: "vllm_omni",
  authMode: "none",
  inputRules: {
    profile: "fixture",
    allowedKinds: ["text", "image"],
    maxImages: 8,
    maxVideos: 0,
    maxAudios: 0,
    videoModes: [],
    imageOutputs: [
      { aspectRatio: "1:1", size: "1024x1024" },
      { aspectRatio: "3:2", size: "1536x1024" },
      { aspectRatio: "16:9", size: "1920x1080" },
      { aspectRatio: "21:9", size: "2520x1080" },
    ],
  } as ModelConfig["inputRules"],
});

const presetFields: readonly ToolField[] = [
  {
    key: "preset",
    label: "预设",
    type: "select",
    required: true,
    default: "three-view",
    options: [
      {
        value: "three-view",
        label: "人物三视图",
        prompts: ["根据参考图生成三视图。"],
        textPrompts: ["按文字描述生成三视图。"],
      },
      {
        value: "four-view",
        label: "人物四视图",
        prompts: ["根据参考图生成四视图。"],
        textPrompts: ["按文字描述生成四视图。"],
        faceEmphasisPrompt: "四视图并突出脸部。",
        faceEmphasisTextPrompt: "按文字描述生成四视图并突出脸部。",
      },
      {
        value: "face-three-view",
        label: "面部三视图",
        prompts: ["根据参考图生成面部三视图。"],
        textPrompts: ["按文字描述生成面部三视图。"],
      },
      {
        value: "product-three-view",
        label: "产品三视图",
        prompts: ["根据参考图生成产品三视图。"],
        textPrompts: ["按文字描述生成产品三视图。"],
      },
      {
        value: "storyboard",
        label: "连续分镜图",
        prompts: ["远景。", "中景。", "近景。", "特写。"],
        textPrompts: ["远景。", "中景。", "近景。", "特写。"],
      },
      {
        value: "multi-camera",
        label: "多机位",
        prompts: ["正面。", "左前。", "右前。", "俯拍。"],
        textPrompts: ["正面。", "左前。", "右前。", "俯拍。"],
      },
    ],
  },
  { key: "faceEmphasis", label: "脸部强调", type: "boolean", required: false },
];

test("toolbar routing keeps single-instruction presets on generation nodes and multi-output presets on the legacy tool path", () => {
  const fields = presetFields;
  for (const preset of [
    "three-view",
    "four-view",
    "face-three-view",
    "product-three-view",
  ]) {
    assert.equal(
      usesPresetGenerationNode(
        createCanvasToolTask("image-presets", ["source"], { preset }),
        fields,
      ),
      true,
      preset,
    );
  }
  for (const preset of ["storyboard", "multi-camera"]) {
    assert.equal(
      usesPresetGenerationNode(
        createCanvasToolTask("image-presets", ["source"], { preset }),
        fields,
      ),
      false,
      preset,
    );
  }
  assert.equal(
    usesPresetGenerationNode(
      createCanvasToolTask("outpaint", ["source"], {}),
      fields,
    ),
    false,
  );
});

const sourceImage = () =>
  createNode("image", { x: 20, y: 30 }, {
    title: "人物.png",
    src: "data:image/png;base64,c291cmNl",
    mimeType: "image/png",
    assetState: "ready",
    backendAssetId: "asset-source",
    mediaRole: "asset",
  });

test("appendPresetGeneration shares editable preset node creation and keeps the optional source task draft", () => {
  const source = sourceImage();
  const document = { ...createDocument("预设工程"), nodes: [source] };
  const settings = {
    ...document.settings,
    mode: "image" as const,
    modelConfigId: "selected",
    aspectRatio: "21:9",
  };
  const task = createCanvasToolTask("image-presets", [source.id], {
    preset: "four-view",
    faceEmphasis: true,
    imageModelConfigId: "selected",
  });
  const result = appendPresetGeneration(
    document,
    {
      documentId: document.id,
      nodeId: source.id,
      kind: source.type,
      src: source.data.src,
    },
    "人物四视图",
    settings,
    "four-view",
    true,
    { taskDraft: task },
  );
  const target = result.document.nodes.at(-1)!;
  assert.equal(target.data.mediaRole, "generation");
  assert.equal(target.data.settings?.modelConfigId, "selected");
  assert.equal(target.data.settings?.imagePreset, "four-view");
  assert.equal(target.data.settings?.faceEmphasis, true);
  assert.equal(target.data.settings?.aspectRatio, "21:9");
  assert.deepEqual(
    result.document.nodes.find((node) => node.id === source.id)?.data.taskDraft,
    task,
  );
  assert.deepEqual(
    result.document.edges.map((edge) => [edge.source, edge.target, edge.intent]),
    [[source.id, target.id, "generation_input"]],
  );
});

test("toolbar four-view preset creates an editable generation node with source, model, preset and face emphasis", () => {
  const source = sourceImage();
  const document = { ...createDocument("预设工程"), nodes: [source] };
  const first = imageModel("image-first", "fixture/first-image");
  const selected = imageModel("image-selected", "fixture/selected-image");
  const models = [first, selected];
  const task = createCanvasToolTask("image-presets", [source.id], {
    preset: "four-view",
    faceEmphasis: true,
    imageModelConfigId: selected.id,
  });
  const result = presetGenerationPlan({
    document,
    source,
    task,
    models,
    assets: [],
    title: "人物四视图",
    fields: presetFields,
  });
  assert.equal(result.status, "ready", result.status === "blocked" ? (result.message ?? "") : "");
  if (result.status !== "ready") return;
  const { node, document: next } = result;
  assert.equal(node.type, "image");
  assert.equal(node.data.mediaRole, "generation");
  assert.equal(node.data.title, "人物四视图");
  assert.equal(node.position.x, source.position.x + source.width + 100);
  assert.equal(node.data.settings?.modelConfigId, selected.id);
  assert.equal(node.data.settings?.model, "selected-image");
  assert.equal(node.data.settings?.imagePreset, "four-view");
  assert.equal(node.data.settings?.faceEmphasis, true);
  assert.equal(node.data.settings?.aspectRatio, "21:9");
  assert.deepEqual(
    next.nodes.find((item) => item.id === source.id)?.data.taskDraft,
    task,
  );
  assert.deepEqual(
    result.submissionDocument.nodes.find((item) => item.id === source.id)
      ?.data.taskDraft,
    task,
  );
  const submitted = result.submissionDocument.nodes.find(
    (item) => item.id === node.id,
  )!;
  assert.equal(submitted.data.settings?.modelConfigId, selected.id);
  assert.equal(submitted.data.settings?.imagePreset, "four-view");
  assert.equal(submitted.data.settings?.faceEmphasis, true);
  assert.equal(submitted.data.settings?.prompt, "");
  assert.equal(submitted.data.prompt, "");
  assert.deepEqual(
    result.submissionDocument.edges.map((edge) => edge.id),
    [result.edgeId],
  );
  assert.deepEqual(
    next.edges.map((edge) => [edge.id, edge.source, edge.target, edge.intent]),
    [[result.edgeId, source.id, node.id, "generation_input"]],
  );
  assert.deepEqual(
    incomingReferenceNodes(next, node.id).map((item) => item.id),
    [source.id],
  );
  assert.equal(result.plan.request.kind, "image");
  assert.equal(result.plan.request.config.id, selected.id);
  assert.equal(result.plan.request.prompt, "");
  assert.equal(
    result.plan.request.references.some(
      (ref) => ref.nodeId === source.id && !ref.contextOnly,
    ),
    true,
  );
  const settings = getNodeGenerationSettings(node, models);
  const presets = imagePresetsFromFields(presetFields);
  const active = presets.find((item) => item.value === settings.imagePreset);
  assert.equal(active?.value, "four-view");
  assert.equal(supportsFaceEmphasis(active), true);
  assert.equal(settings.faceEmphasis, true);
  assert.deepEqual(presetImageTitles(settings, [source], selected), ["人物.png"]);
  assert.equal(
    imagePresetPromptPrefix({ node, sources: [source], models, fields: presetFields }),
    "四视图并突出脸部。",
  );
});

test("toolbar presets other than four-view drop face emphasis while keeping the selected preset", () => {
  const source = sourceImage();
  const document = { ...createDocument("预设工程"), nodes: [source] };
  const selected = imageModel("image-selected", "fixture/selected-image");
  const task = createCanvasToolTask("image-presets", [source.id], {
    preset: "three-view",
    faceEmphasis: true,
    imageModelConfigId: selected.id,
  });
  const result = presetGenerationPlan({
    document,
    source,
    task,
    models: [selected],
    assets: [],
    title: "人物三视图",
    fields: presetFields,
  });
  assert.equal(result.status, "ready");
  if (result.status !== "ready") return;
  assert.equal(result.node.data.settings?.imagePreset, "three-view");
  assert.equal(result.node.data.settings?.faceEmphasis, false);
  assert.equal(result.node.data.settings?.aspectRatio, "16:9");
  assert.deepEqual(
    result.submissionDocument.nodes.find((item) => item.id === source.id)
      ?.data.taskDraft,
    task,
  );
  assert.equal(
    imagePresetPromptPrefix({
      node: result.node,
      sources: [source],
      models: [selected],
      fields: presetFields,
    }),
    "根据参考图生成三视图。",
  );
});

test("toolbar preset generation saves, reopens, keeps or changes the preset, and regenerates from the same source", async () => {
  const fixture = structuredClone(projectFixture) as unknown as ProjectSnapshot;
  const modelId = "00000000-0000-0000-0000-000000000014";
  const model = imageModel(modelId, "fixture/selected-image");
  const sourceItem = fixture.canvasItems.find(
    (item) => item.kind === "image" && item.binding.role === "material",
  )!;
  const client = new CreationClient(fixture.project.id);
  client.install(fixture);
  client.textContent = async () => "fixture text";
  client.mediaUrl = async () => "blob:fixture-media";
  client.view = async () => ({
    projectId: client.id,
    clientId: "fixture",
    viewport: { x: 0, y: 0, zoom: 1 },
    selectedItemIds: [],
    activeEditorId: null,
    playheads: [],
    generationCounts: {},
  });
  const projection = new CreationProjection(client);
  const opened = await projection.read();
  projection.baseline = opened;
  projection.basis = fixture;
  const sourceNode = opened.nodes.find((node) => node.id === sourceItem.id)!;
  const task = createCanvasToolTask("image-presets", [sourceNode.id], {
    preset: "four-view",
    faceEmphasis: true,
    imageModelConfigId: modelId,
  });
  const created = presetGenerationPlan({
    document: opened,
    source: sourceNode,
    task,
    models: [model],
    assets: [],
    title: "人物四视图",
    fields: presetFields,
  });
  assert.equal(created.status, "ready");
  if (created.status !== "ready") return;
  assert.equal(created.node.data.settings?.imagePreset, "four-view");
  assert.equal(created.node.data.settings?.faceEmphasis, true);
  assert.equal(created.node.data.settings?.aspectRatio, "21:9");
  const { operations } = await projection.prepare(created.submissionDocument);
  const specCreate = operations.find((op) => op.type === "generationSpec.create");
  assert.ok(specCreate && specCreate.type === "generationSpec.create");
  assert.equal(specCreate.payload.spec.kind, "image");
  assert.equal(specCreate.payload.spec.modelConfigId, modelId);
  const parameters = specCreate.payload.spec.parameters as
    | Record<string, unknown>
    | undefined;
  assert.equal(parameters?.preset, "four-view");
  assert.equal(parameters?.faceEmphasis, true);
  assert.equal(parameters?.aspectRatio, "21:9");
  const show = operations.find((op) => op.type === "canvas.show");
  assert.ok(show && show.type === "canvas.show");
  assert.equal(show.payload.item.id, created.node.id);
  assert.equal(show.payload.item.title, "人物四视图");
  const referenceAdd = operations.find((op) => op.type === "reference.add");
  assert.ok(referenceAdd && referenceAdd.type === "reference.add");
  const added = referenceAdd.payload.reference;
  assert.equal(added.id, created.edgeId);
  assert.equal(added.targetSpecId, specCreate.payload.spec.id);
  assert.equal(added.binding, "follow_current");
  assert.equal(
    "id" in added.source ? added.source.id : undefined,
    sourceNode.id,
  );

  let applied: ProjectSnapshot = structuredClone(fixture);
  for (const operation of operations) {
    if (operation.type === "generationSpec.create") {
      applied = {
        ...applied,
        generationSpecs: [
          ...applied.generationSpecs,
          operation.payload.spec as ProjectSnapshot["generationSpecs"][number],
        ],
      };
    } else if (operation.type === "canvas.show") {
      applied = {
        ...applied,
        canvasItems: [
          ...applied.canvasItems,
          {
            ...(operation.payload.item as ProjectSnapshot["canvasItems"][number]),
            visible: true,
          },
        ],
      };
    } else if (operation.type === "editor.save") {
      const saved = operation.payload
        .document as ProjectSnapshot["editorDocuments"][number];
      applied = {
        ...applied,
        editorDocuments: applied.editorDocuments.some(
          (document) => document.id === saved.id,
        )
          ? applied.editorDocuments.map((document) =>
              document.id === saved.id ? saved : document,
            )
          : [...applied.editorDocuments, saved],
      };
    } else if (operation.type === "reference.add") {
      applied = {
        ...applied,
        references: [
          ...applied.references,
          {
            ...operation.payload.reference,
            revision: 1,
            active: true,
          } as ProjectSnapshot["references"][number],
        ],
      };
    } else if (operation.type === "generationSpec.setPrompt") {
      applied = {
        ...applied,
        generationSpecs: applied.generationSpecs.map((spec) =>
          spec.id === operation.payload.specId
            ? ({
                ...spec,
                prompt: operation.payload.prompt,
                promptContent: operation.payload.promptContent,
              } as ProjectSnapshot["generationSpecs"][number])
            : spec,
        ),
      };
    } else {
      assert.fail(`unexpected save operation ${operation.type}`);
    }
  }

  const reopenedClient = new CreationClient(applied.project.id);
  reopenedClient.install(applied);
  reopenedClient.textContent = async () => "fixture text";
  reopenedClient.mediaUrl = async () => "blob:fixture-media";
  reopenedClient.view = async () => ({
    projectId: reopenedClient.id,
    clientId: "fixture",
    viewport: { x: 0, y: 0, zoom: 1 },
    selectedItemIds: [],
    activeEditorId: null,
    playheads: [],
    generationCounts: {},
  });
  const reopenedProjection = new CreationProjection(reopenedClient);
  const reopened = await reopenedProjection.read();
  const reopenedSource = reopened.nodes.find(
    (node) => node.id === sourceNode.id,
  )!;
  const reopenedNode = reopened.nodes.find(
    (node) => node.id === created.node.id,
  )!;
  assert.equal(reopenedNode.type, "image");
  assert.equal(reopenedNode.data.mediaRole, "generation");
  assert.equal(reopenedNode.data.settings?.modelConfigId, modelId);
  assert.equal(reopenedNode.data.settings?.imagePreset, "four-view");
  assert.equal(reopenedNode.data.settings?.faceEmphasis, true);
  assert.equal(reopenedNode.data.settings?.aspectRatio, "21:9");
  assert.deepEqual(
    incomingReferenceNodes(reopened, reopenedNode.id).map((node) => node.id),
    [reopenedSource.id],
  );
  assert.equal(
    reopenedSource.data.taskDraft?.parameters.preset,
    "four-view",
  );

  const incoming = incomingReferenceNodes(reopened, reopenedNode.id);
  const keptSources = presetReferenceSources({
    node: reopenedNode,
    incoming,
    assets: [],
  });
  const keptPrefix = imagePresetPromptPrefix({
    node: reopenedNode,
    sources: keptSources,
    models: [model],
    fields: presetFields,
  });
  assert.equal(keptPrefix, "四视图并突出脸部。");
  const keptPlan = serviceGenerationPlan({
    document: reopened,
    node: reopenedNode,
    incoming,
    models: [model],
    assets: [],
    promptPrefix: keptPrefix,
  });
  assert.equal(keptPlan.status, "ready");
  if (keptPlan.status !== "ready") return;
  assert.equal(keptPlan.request.kind, "image");
  assert.equal(keptPlan.request.config.id, modelId);
  assert.equal(keptPlan.request.nodeId, reopenedNode.id);
  assert.equal(keptPlan.request.prompt, "");
  assert.equal(keptPlan.request.aspectRatio, "21:9");
  assert.equal(
    keptPlan.request.references.some(
      (ref) => ref.nodeId === reopenedSource.id && !ref.contextOnly,
    ),
    true,
  );

  const changedDocument = {
    ...reopened,
    nodes: reopened.nodes.map((node) =>
      node.id === reopenedNode.id
        ? {
            ...node,
            data: {
              ...node.data,
              settings: {
                ...node.data.settings!,
                imagePreset: "three-view",
                faceEmphasis: false,
                aspectRatio: "16:9",
              },
            },
          }
        : node,
    ),
  };
  const changedNode = changedDocument.nodes.find(
    (node) => node.id === reopenedNode.id,
  )!;
  const changedSources = presetReferenceSources({
    node: changedNode,
    incoming,
    assets: [],
  });
  const changedPrefix = imagePresetPromptPrefix({
    node: changedNode,
    sources: changedSources,
    models: [model],
    fields: presetFields,
  });
  assert.equal(changedPrefix, "根据参考图生成三视图。");
  assert.doesNotMatch(changedPrefix ?? "", /脸部/);
  const changedPlan = serviceGenerationPlan({
    document: changedDocument,
    node: changedNode,
    incoming,
    models: [model],
    assets: [],
    promptPrefix: changedPrefix,
  });
  assert.equal(changedPlan.status, "ready");
  if (changedPlan.status !== "ready") return;
  assert.equal(changedPlan.request.kind, "image");
  assert.equal(changedPlan.request.config.id, modelId);
  assert.equal(changedPlan.request.nodeId, reopenedNode.id);
  assert.equal(changedPlan.request.prompt, "");
  assert.equal(changedPlan.request.aspectRatio, "16:9");
  assert.equal(
    changedPlan.request.references.some(
      (ref) => ref.nodeId === reopenedSource.id && !ref.contextOnly,
    ),
    true,
  );
});

test("multi-output presets keep four prompts and a pending tool result while single-instruction presets create editable generation nodes", () => {
  const source = sourceImage();
  const document = { ...createDocument("预设工程"), nodes: [source] };
  const model = imageModel("image-selected", "fixture/selected-image");
  const options = presetFields.find((field) => field.key === "preset")!.options!;
  const origin = {
    documentId: document.id,
    nodeId: source.id,
    kind: source.type,
    src: source.data.src,
  };
  for (const preset of ["storyboard", "multi-camera"]) {
    const option = options.find((item) => item.value === preset)!;
    assert.equal(option.prompts?.length, 4);
    const task = createCanvasToolTask("image-presets", [source.id], { preset });
    assert.equal(usesPresetGenerationNode(task, presetFields), false);
    const pending = appendPendingResult(document, origin, "image", option.label);
    assert.equal(pending.error, undefined);
    const [pendingId] = pending.ids;
    assert.ok(pendingId);
    assert.equal(
      pendingResultNode(pending.document, pendingId, option.label, "image")?.id,
      pendingId,
    );
    const pendingNode = pending.document.nodes.find(
      (node) => node.id === pendingId,
    )!;
    assert.equal(pendingNode.data.settings?.imagePreset, undefined);
    assert.equal(Boolean(pendingNode.data.src), false);
    assert.deepEqual(
      pending.document.edges.map((edge) => [
        edge.source,
        edge.target,
        edge.intent,
      ]),
      [[source.id, pendingId, "post_edit_result"]],
    );
  }
  const singleTask = createCanvasToolTask("image-presets", [source.id], {
    preset: "four-view",
    faceEmphasis: true,
    imageModelConfigId: model.id,
  });
  assert.equal(usesPresetGenerationNode(singleTask, presetFields), true);
  const generated = presetGenerationPlan({
    document,
    source,
    task: singleTask,
    models: [model],
    assets: [],
    title: "人物四视图",
    fields: presetFields,
  });
  assert.equal(generated.status, "ready");
  if (generated.status !== "ready") return;
  assert.equal(generated.node.data.mediaRole, "generation");
  assert.equal(generated.node.data.settings?.imagePreset, "four-view");
  assert.deepEqual(
    generated.document.edges.map((edge) => [
      edge.source,
      edge.target,
      edge.intent,
    ]),
    [[source.id, generated.node.id, "generation_input"]],
  );
  assert.equal(
    generated.document.edges.some((edge) => edge.intent === "post_edit_result"),
    false,
  );
});
