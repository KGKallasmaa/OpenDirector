import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import {
  creationClient,
  CreationClient,
  type CreationOperation,
} from "../../../apps/web/src/backend/creationClient.ts";
import { fingerprint } from "../../../apps/web/src/backend/generation.ts";
import { previewImageSelection } from "../../../apps/web/src/backend/imageSelections.ts";
import { openBackendProject, releaseBackendProject } from "../../../apps/web/src/backend/projects.ts";
import type { ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";
import { INITIAL_CROP_OPTIONS, parseImageCrop } from "../../../apps/web/src/features/media-tools/imageCrop.ts";
import {
  containImage,
  expandedSize,
  expansionForAspect,
  readImageInk,
  resizeExpansion,
  paintImageInk,
  writeImageInk,
  type ImageInkStroke,
} from "../../../apps/web/src/features/media-tools/imageActionGeometry.ts";
import { readFileSync } from "node:fs";
import { CreationProjection } from "../../../apps/web/src/backend/creationProjection.ts";
import { serviceGenerationSettings, type ModelConfig } from "../../../apps/web/src/backend/rules.ts";
import {
  copyGenerationSettings,
  isGenerationSettings,
  sameGenerationSettings,
} from "../../../apps/web/src/features/canvas/dataBoundary.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import { assistantToolText } from "../../../apps/web/src/features/assistant/assistantToolText.ts";
import { getActiveLocale, setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";

// Image Selection
async function fixture(t: TestContext, unified: boolean) {
  const original = globalThis.fetch;
  const descriptor = Object.getOwnPropertyDescriptor(globalThis, "window");
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      location: { search: unified ? "" : "" },
      setInterval: () => 1,
      addEventListener() {},
    },
  });
  const projectId = crypto.randomUUID();
  const src = "data:image/png;base64,aW1hZ2U=";
  const asset = {
    id: crypto.randomUUID(),
    kind: "image",
    name: "Source.png",
    type: "image/png",
    fingerprint: await fingerprint(await (await original(src)).blob()),
  };
  if (unified)
    creationClient(projectId).snapshot = {
      project: { id: projectId },
      assets: [asset],
    } as unknown as ProjectSnapshot;
  const prefix = unified ? "/api/creation" : "/api";
  const paths: string[] = [];
  let lease: string | null = null;
  let previewBody: Record<string, unknown> | undefined;
  let interceptor:
    | ((path: string, options?: RequestInit) => Promise<Response | undefined>)
    | undefined;
  globalThis.fetch = (async (url, options) => {
    const path = String(url);
    paths.push(path);
    const intercepted = await interceptor?.(path, options);
    if (intercepted) return intercepted;
    if (path.startsWith("data:")) return original(url, options);
    if (path.endsWith("/open")) {
      lease = path.split("/").at(-2)!;
      return new Response(null, { status: 204 });
    }
    if (path.startsWith(`${prefix}/sessions/`)) {
      lease = null;
      return new Response(null, { status: 204 });
    }
    if (path === `${prefix}/projects/${projectId}/assets`)
      return Response.json([asset]);
    if (path === `${prefix}/projects/${projectId}/image-selections`) {
      previewBody = JSON.parse(String(options?.body));
      return Response.json({
        sourceAssetId: asset.id,
        width: 32,
        height: 24,
        instances: [],
      });
    }
    throw new Error(`Unexpected request: ${path}`);
  }) as typeof fetch;
  t.after(async () => {
    try {
      await releaseBackendProject();
    } finally {
      globalThis.fetch = original;
      if (descriptor) Object.defineProperty(globalThis, "window", descriptor);
      else Reflect.deleteProperty(globalThis, "window");
    }
  });
  await openBackendProject(projectId, "Selection");
  paths.length = 0;
  return {
    projectId,
    asset,
    prefix,
    paths,
    lease: () => lease,
    body: () => previewBody,
    query: {
      documentId: projectId,
      documentTitle: "Selection",
      source: { kind: "image" as const, title: "Source", src },
    },
    intercept: (value: typeof interceptor) => {
      interceptor = value;
    },
  };
}

{
  const unified = true;
  const mode = unified ? "unified" : "workspace";
  for (const cached of [false, true]) {
    test(`${mode}: selection preview reuses its owned source (${cached ? "cached" : "uncached"})`, async (t) => {
      const f = await fixture(t, unified);
      const result = await previewImageSelection(
        {
          ...f.query,
          ...(cached ? { sourceAssetId: f.asset.id } : {}),
          boxes: [{ x: 0, y: 0, width: 16, height: 16 }],
        },
        new AbortController().signal,
      );
      assert.equal(result.sourceAssetId, f.asset.id);
      assert.equal(f.body()?.sourceAssetId, f.asset.id);
      assert.ok(
        f.paths.includes(
          `${f.prefix}/projects/${f.projectId}/image-selections`,
        ),
      );
      assert.equal(
        f.paths.some(
          (path) => path.includes("tool-tasks") || path.endsWith("/open"),
        ),
        false,
      );
      if (unified)
        assert.equal(
          f.paths.some((path) => path.startsWith("/api/projects/")),
          false,
        );
      assert.equal(f.lease(), f.projectId);
    });
  }

  for (const abort of [false, true]) {
    test(`${mode}: ${abort ? "cancelled" : "stale"} preview cannot reactivate its project behind a navigation`, async (t) => {
      const f = await fixture(t, unified);
      const nextId = crypto.randomUUID();
      let release!: () => void;
      let entered!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.intercept(async (path) => {
        if (path.endsWith(`/${nextId}/open`)) {
          entered();
          await blocked;
        }
        return undefined;
      });
      const switching = openBackendProject(nextId, "Next");
      await started;
      const controller = new AbortController();
      const preview = previewImageSelection(
        { ...f.query, sourceAssetId: f.asset.id },
        controller.signal,
      );
      const rejected = assert.rejects(preview, { name: "AbortError" });
      if (abort) controller.abort();
      release();
      await switching;
      await rejected;
      assert.equal(f.lease(), nextId);
      assert.equal(f.paths.filter((path) => path.endsWith("/open")).length, 1);
      assert.equal(
        f.paths.some((path) => path.endsWith("/image-selections")),
        false,
      );
    });
  }

  test(`${mode}: cancelling recognition aborts the request without creating a task`, async (t) => {
    const f = await fixture(t, unified);
    let entered!: () => void;
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let requestSignal: AbortSignal | undefined;
    f.intercept(async (path, options) => {
      if (!path.endsWith("/image-selections")) return undefined;
      requestSignal = options?.signal ?? undefined;
      entered();
      return new Promise<Response>((_, reject) =>
        requestSignal!.addEventListener(
          "abort",
          () => reject(requestSignal!.reason),
          { once: true },
        ),
      );
    });
    const controller = new AbortController();
    const preview = previewImageSelection(
      { ...f.query, sourceAssetId: f.asset.id },
      controller.signal,
    );
    const rejected = assert.rejects(preview, { name: "AbortError" });
    await started;
    controller.abort();
    await rejected;
    assert.equal(requestSignal?.aborted, true);
    assert.equal(
      f.paths.some((path) => path.includes("tool-tasks")),
      false,
    );
    assert.equal(f.lease(), f.projectId);
  });
}

// Image Crop
const crop = {
  src: "data:image/png;base64,a",
  width: 240,
  height: 180,
  options: {
    ...INITIAL_CROP_OPTIONS,
    rotation: 90 as const,
    aspect: "4:3" as const,
  },
};
test("crop boundaries retain editable options and reject remote sources and invalid parameters", () => {
  assert.deepEqual(parseImageCrop(crop), crop);
  for (const invalid of [
    { ...crop, src: "https://external.example/source.png" },
    { ...crop, src: "blob:null/123" },
    { ...crop, width: 0 },
    { ...crop, options: { ...crop.options, rotation: 45 } },
    { ...crop, options: { ...crop.options, brightness: Infinity } },
    { ...crop, options: { ...crop.options, freeWidth: 0 } },
  ])
    assert.throws(() => parseImageCrop(invalid));
});

// Image Action Geometry
test("Image Action Geometry — expansion is source-sized and every aspect retains the entire source", () => {
  // expansion is source-sized and every aspect retains the entire source
  {
    for (const source of [
      { width: 800, height: 600 },
      { width: 200, height: 900 },
    ]) {
      const original = expandedSize(source, expansionForAspect(source));
      assert.equal(original.width, source.width * 1.5);
      assert.equal(original.height, source.height * 1.5);
      for (const aspect of [21 / 9, 16 / 9, 4 / 3, 1, 3 / 4, 9 / 16]) {
        const expansion = expansionForAspect(source, aspect),
          output = expandedSize(source, expansion);
        assert.ok(output.width >= source.width && output.height >= source.height);
        assert.ok(Math.abs(output.width / output.height - aspect) < 0.005);
        assert.ok(Object.values(expansion).every((value) => value >= 0));
      }
    }
  }
  // outpaint dragging uses preview scale without cropping source or moving opposite edges
  {
    const initial = { left: 0.25, right: 0.25, top: 0.25, bottom: 0.25 };
    const small = resizeExpansion(initial, "nw", -20, -10, {
      width: 200,
      height: 100,
    });
    const large = resizeExpansion(initial, "nw", -80, -40, {
      width: 800,
      height: 400,
    });
    assert.deepEqual(small, large);
    assert.deepEqual(small, { left: 0.35, right: 0.25, top: 0.35, bottom: 0.25 });
    assert.deepEqual(
      resizeExpansion(initial, "se", -9999, -9999, { width: 200, height: 100 }),
      { left: 0.25, right: 0, top: 0.25, bottom: 0 },
    );
    assert.deepEqual(
      resizeExpansion(initial, "e", 100, 800, { width: 200, height: 100 }),
      { ...initial, right: 0.75 },
    );
  }
  // contain image keeps letterboxing out of drawing coordinates
  {
    assert.deepEqual(
      containImage({ width: 800, height: 400 }, { width: 300, height: 300 }),
      { x: 0, y: 75, width: 300, height: 150 },
    );
    assert.deepEqual(
      containImage({ width: 400, height: 800 }, { width: 300, height: 300 }),
      { x: 75, y: 0, width: 150, height: 300 },
    );
  }
  // saved annotations cannot move to another source or source dimensions
  {
    const size = { width: 800, height: 600 };
    const strokes: ImageInkStroke[] = [
      { tool: "brush", points: [{ x: 30, y: 50 }], size: 12, color: "#abcdef" },
    ];
    const saved = JSON.stringify({ sourceNodeId: "image-1", ...size, strokes });
    assert.deepEqual(readImageInk(saved, "image-1", size), strokes);
    assert.deepEqual(readImageInk(saved, "image-2", size), []);
    assert.deepEqual(
      readImageInk(saved, "image-1", { ...size, width: 1600 }),
      [],
    );
    assert.deepEqual(readImageInk("broken", "image-1", size), []);
    assert.deepEqual(
      readImageInk(
        JSON.stringify({
          sourceNodeId: "image-1",
          ...size,
          strokes: [{ ...strokes[0], points: [{ x: null, y: 4 }] }],
        }),
        "image-1",
        size,
      ),
      [],
    );
  }
  // annotation writes fit the persisted task parameter limit
  {
    const size = { width: 800, height: 600 };
    const stroke: ImageInkStroke = {
      tool: "text",
      size: 24,
      color: "#ffffff",
      points: [{ x: 10, y: 20 }],
      text: "label",
    };
    const serialized = writeImageInk([stroke], "source", size);
    assert.deepEqual(readImageInk(serialized, "source", size), [stroke]);
    assert.throws(
      () =>
        writeImageInk([{ ...stroke, text: "x".repeat(100_000) }], "source", size),
      /保存上限/,
    );
  }
});

test("mask painter uses white alpha and eraser only removes the annotation layer", () => {
  const operations: unknown[][] = [];
  const ctx = new Proxy({} as CanvasRenderingContext2D, {
    get:
      (_, key) =>
      (...args: unknown[]) =>
        operations.push([key, ...args]),
    set: (_, key, value) => {
      operations.push([key, value]);
      return true;
    },
  });
  paintImageInk(
    ctx,
    [
      { tool: "brush", size: 10, color: "#ff0000", points: [{ x: 20, y: 30 }] },
      { tool: "erase", size: 8, color: "#ff0000", points: [{ x: 20, y: 30 }] },
      { tool: "clear", size: 1, color: "#ffffff", points: [] },
    ],
    { width: 800, height: 600 },
    true,
  );
  assert.ok(
    operations.some(
      (operation) => operation[0] === "fillStyle" && operation[1] === "#ffffff",
    ),
  );
  assert.ok(
    operations.some(
      (operation) =>
        operation[0] === "globalCompositeOperation" &&
        operation[1] === "destination-out",
    ),
  );
  assert.ok(
    operations.some(
      (operation) =>
        operation[0] === "clearRect" &&
        operation[3] === 800 &&
        operation[4] === 600,
    ),
  );
  assert.ok(!operations.some((operation) => operation[0] === "drawImage"));
});

// Image Quality test
const gpt: ModelConfig = {
  id: crypto.randomUUID(),
  kind: "image",
  modelId: "gpt-image-2",
  url: "http://fixture.invalid/v1",
  protocol: "openai",
  connectionType: "api",
  authMode: "none",
  inputRules: {
    profile: "openai-gpt-image",
    allowedKinds: ["text", "image"],
    maxImages: 16,
    maxVideos: 0,
    maxAudios: 0,
    videoModes: [],
    imageQualities: ["auto", "low", "medium", "high"],
  },
};
const compatible: ModelConfig = {
  ...gpt,
  modelId: "compatible-image",
  inputRules: { ...gpt.inputRules, profile: "compatible", imageQualities: undefined },
};

test("Image Quality test — quality-only changes survive copying and are detected for saving", () => {
  // quality-only changes survive copying and are detected for saving
  {
    const settings = { ...generationDefaults("image"), imageQuality: "high" as const };
    const copy = copyGenerationSettings(settings);
    assert.equal(copy.imageQuality, "high");
    assert.equal(isGenerationSettings(copy), true);
    assert.equal(sameGenerationSettings(copy, { ...copy, imageQuality: "low" }), false);
    assert.equal(isGenerationSettings({ ...copy, imageQuality: "ultra" }), false);
    assert.equal(isGenerationSettings(generationDefaults("image")), true);
  }
  // quality rejection explains the next action in both languages
  {
    const previous = getActiveLocale();
    const message = "当前模型不支持所选图片质量，请选择自动或切换模型。";
    try {
      setActiveLocale("en-US");
      assert.equal(assistantToolText(message), "The selected model does not support this image quality. Choose Auto or another model.");
      setActiveLocale("zh-CN");
      assert.equal(assistantToolText(message), message);
    } finally {
      setActiveLocale(previous);
    }
  }
  // model changes keep supported quality and clear unsupported quality
  {
    const settings = {
      ...generationDefaults("image"),
      modelConfigId: gpt.id,
      imageQuality: "high" as const,
    };
    assert.equal(serviceGenerationSettings(settings, gpt, [], true).imageQuality, "high");
    const switched = serviceGenerationSettings(settings, compatible, [], true);
    assert.equal(switched.mode, "image");
    assert.equal(switched.imageQuality, undefined);
  }
  // reopening the same edited model configuration drops a hidden unsupported quality
  {
    const node = createNode("image");
    node.data.settings = {
      ...generationDefaults("image"),
      modelConfigId: gpt.id,
      imageQuality: "high",
    };
    assert.equal(getNodeGenerationSettings(node, [gpt]).imageQuality, "high");
    const reopened = getNodeGenerationSettings(node, [compatible]);
    assert.equal(reopened.modelConfigId, gpt.id);
    assert.equal(reopened.model, "compatible-image");
    assert.equal(reopened.imageQuality, undefined);
  }
});

for (const quality of ["auto", "low", "medium", "high"] as const)
  test(`saved ${quality} quality reopens and can be changed through the same spec`, async () => {
    const snapshot: ProjectSnapshot = JSON.parse(readFileSync(
      new URL("../../fixtures/creation-project.json", import.meta.url), "utf8",
    ));
    const original = snapshot.generationSpecs.find((spec) => spec.kind === "image");
    assert.ok(original?.kind === "image");
    const spec = {
      ...original,
      currentResultId: null,
      parameters: { ...original.parameters, ...(quality === "auto" ? {} : { quality }) },
    };
    const client = new CreationClient(snapshot.project.id);
    client.install({
      ...snapshot,
      generationSpecs: [spec],
      assets: [], references: [], editorDocuments: [], jobs: [], results: [],
      canvasItems: snapshot.canvasItems.filter((item) =>
        item.binding.role === "generation" && item.binding.objectRef.id === spec.id),
    });
    client.view = async () => ({
      projectId: client.id, clientId: crypto.randomUUID(),
      viewport: { x: 0, y: 0, zoom: 1 }, selectedItemIds: [],
      activeEditorId: null, playheads: [], generationCounts: {},
    });
    const operations: CreationOperation[] = [];
    client.batch = async (batch) => { operations.push(...batch); return undefined; };
    const projection = new CreationProjection(client);
    const document = await projection.read();
    assert.equal(document.nodes[0]!.data.settings!.imageQuality, quality);
    projection.baseline = document;
    projection.basis = client.snapshot;
    const changed = structuredClone(document);
    changed.nodes[0]!.data.settings!.imageQuality = quality === "high" ? "auto" : "high";
    await projection.save(changed);
    const update = operations.find((operation) => operation.type === "generationSpec.update");
    assert.ok(update?.type === "generationSpec.update");
    assert.equal(update.payload.spec.kind, "image");
    if (update.payload.spec.kind !== "image") throw new Error("Expected an image spec");
    assert.equal(update.payload.spec.parameters?.quality, quality === "high" ? undefined : "high");
    assert.equal(update.payload.spec.id, original.id);
  });
