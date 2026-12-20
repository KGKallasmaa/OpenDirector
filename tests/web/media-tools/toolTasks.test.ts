import assert from "node:assert/strict";
import test from "node:test";
import type { TestContext } from "node:test";
import { creationClient } from "../../../apps/web/src/backend/creationClient.ts";
import {
  submitToolTask,
  waitForToolTask,
  toolTaskMessage,
  type ToolTask,
  toolHistoryJobs,
} from "../../../apps/web/src/backend/tools.ts";
import type { ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import {
  CANVAS_TOOLS,
  createCanvasToolTask,
  initialToolParameters,
  toolFields,
  toolModelConfigIds,
  transcriptionSelection,
  validateToolTask,
  type ToolSource,
  type ToolParameters,
} from "../../../apps/web/src/features/media-tools/toolCatalog.ts";
import { translateTool, translateToolText } from "../../../apps/web/src/features/media-tools/toolText.ts";
import { deliverTool, pendingToolDelivery } from "../../../apps/web/src/backend/toolDeliveries.ts";
import { ApiError } from "../../../apps/web/src/backend/api.ts";
import { resilientRead } from "../../../apps/web/src/backend/resilientRead.ts";
import { toolReasonText } from "../../../apps/web/src/features/media-tools/toolReasonText.ts";
import { toolTaskError, toolTaskPhase } from "../../../apps/web/src/features/media-tools/toolTaskText.ts";
import {
  audioTaskParameters,
  chosenAudioTask,
  declaredAudioTasks,
  presetVoiceSelection,
  quotedSpeech,
  retitleDubbingLanguage,
} from "../../../apps/web/src/features/media-tools/audioTask.ts";
import { serviceAudioSettings, backendBlocker, type ModelConfig } from "../../../apps/web/src/backend/rules.ts";

// Tool Tasks
test("Tool Tasks — structured matting failures survive changed backend wording in both locales", async () => {
  // structured matting failures survive changed backend wording in both locales
  {
    const task: ToolTask = {
      id: "task", tool: "video-matting", status: "failed", outputs: [],
      phase: null, error: "Backend wording has changed entirely.",
    };
    try {
      for (const locale of ["zh-CN", "en-US"] as const) {
        setActiveLocale(locale);
        for (const [code, expected] of [
          ["tool_concept_translation", locale === "zh-CN" ? "改用简短的英文描述" : "short English description"],
          ["tool_no_video_match", locale === "zh-CN" ? "视频中没有识别到" : "Could not find"],
        ]) {
          const message = toolTaskMessage({ ...task, errorDetails: { code, params: { label: "三花猫" } } })!;
          assert.ok(message.includes(expected));
          assert.ok(message.includes("三花猫"));
        }
      }
    } finally {
      setActiveLocale("zh-CN");
    }
  }
  // depth connection failure explains that no depth request was sent
  {
    const task: ToolTask = {
      id: "offline", tool: "video-depth-capture", status: "failed", outputs: [],
      phase: null, error: "offline", errorDetails: { code: "tool_depth_unreachable" },
    };
    try {
      setActiveLocale("en-US");
      assert.match(toolTaskMessage(task)!, /No depth request was sent/);
      setActiveLocale("zh-CN");
      assert.match(toolTaskMessage(task)!, /深度请求未发送/);
    } finally {
      setActiveLocale("zh-CN");
    }
  }
  // tool cancellation messages distinguish stopping, remote acknowledgement and historical uncertainty
  {
    const task: ToolTask = {
      id: "task",
      tool: "outpaint",
      status: "cancelled",
      outputs: [],
      phase: null,
      error: "已取消。",
    };
    assert.match(toolTaskMessage(task)!, /历史记录.*未提供.*确认/);
    const requested = {
      ...task,
      cancelRequested: true,
      localState: "stopping" as const,
    };
    assert.match(toolTaskMessage(requested)!, /停止处理中/);
    for (const [state, expected] of [
      ["requested", "等待远端确认"],
      ["confirmed", "远端已确认取消"],
      ["unknown", "远端取消结果未知"],
      ["unsupported", "远端不支持取消"],
      ["not_applicable", "尚未提交模型调用"],
      ["not_required", "已有结果与执行记录已保留"],
      ["not_requested", "尚未向远端发送取消请求"],
    ] as const)
      assert.ok(
        toolTaskMessage({
          ...requested,
          localState: "stopped",
          remoteCancellation: state,
        })!.includes(expected),
      );
  }
  // interrupted tool jobs report the original remote execution without suggesting resubmission
  {
    const task: ToolTask = {
      id: "task",
      tool: "outpaint",
      status: "interrupted",
      outputs: [],
      phase: null,
      error: null,
      modelCalls: [{ state: "running" }],
    };
    assert.match(toolTaskMessage(task)!, /远端任务仍在运行/);
    assert.match(
      toolTaskMessage({ ...task, modelCalls: [{ state: "unknown" }] })!,
      /结果未知.*核对原任务/,
    );
    assert.match(
      toolTaskMessage({ ...task, modelCalls: [{ state: "succeeded" }] })!,
      /已登记结果已保留/,
    );
  }
  // tool submission forwards the selected model with its saved source and editor versions
  {
    const fetch = globalThis.fetch;
    const windowDescriptor = Object.getOwnPropertyDescriptor(
      globalThis,
      "window",
    );
    const projectId = crypto.randomUUID();
    const modelId = crypto.randomUUID();
    const sourceId = crypto.randomUUID();
    const sourceNodeId = crypto.randomUUID();
    const editorId = crypto.randomUUID();
    creationClient(projectId).snapshot = {
      canvasItems: [
        {
          id: sourceNodeId,
          revision: 3,
          editors: [{ kind: "media_edit", id: editorId }],
        },
      ],
      editorDocuments: [
        {
          id: editorId,
          revision: 4,
          kind: "media_edit",
          data: { sources: [{ assetId: sourceId }] },
        },
      ],
    } as unknown as ProjectSnapshot;
    let submitted: Record<string, unknown> | undefined;
    Object.defineProperty(globalThis, "window", {
      configurable: true,
      value: { setInterval: () => 1, addEventListener: () => {} },
    });
    globalThis.fetch = (async (url, options) => {
      const path = String(url);
      if (path.startsWith("data:")) return fetch(url, options);
      if (path.endsWith("/open")) return new Response(null, { status: 204 });
      if (path.endsWith("/assets")) return Response.json([]);
      if (path.includes("/assets/")) return Response.json({ id: sourceId });
      if (path.endsWith("/tool-tasks")) {
        submitted = JSON.parse(String(options?.body));
        return Response.json({ id: "selected-model-task" });
      }
      throw new Error(`Unexpected request: ${path}`);
    }) as typeof globalThis.fetch;
    try {
      await submitToolTask(
        {
          id: crypto.randomUUID(),
          canvas: { nodeId: sourceNodeId, sourceNodeIds: [sourceNodeId] },
          documentId: projectId,
          documentTitle: "改图测试",
          tool: "smart-edit",
          sources: [
            {
              kind: "image",
              title: "原图",
              src: "data:image/png;base64,aW1hZ2U=",
            },
          ],
          parameters: { prompt: "换成红色外套" },
          modelConfigIds: { "image.edit": modelId },
        },
        new AbortController().signal,
      );
      assert.deepEqual(submitted?.modelConfigIds, { "image.edit": modelId });
      assert.deepEqual(submitted?.sourceAssetIds, [sourceId]);
      assert.deepEqual(submitted?.draft, {
        itemId: sourceNodeId,
        itemRevision: 3,
        editorId,
        editorRevision: 4,
      });
    } finally {
      globalThis.fetch = fetch;
      if (windowDescriptor)
        Object.defineProperty(globalThis, "window", windowDescriptor);
      else Reflect.deleteProperty(globalThis, "window");
    }
  }
});

test("Tool Tasks — waitForToolTask", async () => {
  // a status read stalled in transit is abandoned and retried instead of hanging the follow loop
  {
    const fetch = globalThis.fetch;
    const seen: string[] = [];
    let reads = 0;
    globalThis.fetch = (async (
      url: string | URL | Request,
      options?: RequestInit,
    ) => {
      const path = String(url);
      seen.push(path);
      if (path.includes("/tool-tasks/") && ++reads === 1)
        // The first read never answers, like a request stuck in a tunnel.
        return new Promise((_, reject) =>
          options!.signal!.addEventListener("abort", () =>
            reject(options!.signal!.reason),
          ),
        );
      if (path.includes("/tool-tasks/"))
        return Response.json({
          id: "task",
          tool: "outpaint",
          status: "succeeded",
          phase: null,
          error: null,
          outputs: [
            {
              id: "asset",
              kind: "image",
              name: "扩图.png",
              type: "image/png",
              title: "扩图",
            },
          ],
        });
      return new Response(new Blob(["png"], { type: "image/png" }));
    }) as typeof globalThis.fetch;
    try {
      const files = await waitForToolTask(
        "project",
        "task",
        new AbortController().signal,
        undefined,
        {
          status: 50,
          download: 1000,
        },
      );
      assert.equal(reads, 2);
      assert.equal(files.length, 1);
      assert.equal(files[0]!.file.name, "扩图.png");
      assert.ok(
        seen.some((path) =>
          path.endsWith("/creation/projects/project/assets/asset/content"),
        ),
      );
    } finally {
      globalThis.fetch = fetch;
    }
  }
  // a rejected status read is reported, not retried
  {
    const fetch = globalThis.fetch;
    let reads = 0;
    globalThis.fetch = (async () => {
      reads++;
      return Response.json(
        { detail: "工具任务不存在。", code: "not_found" },
        { status: 404 },
      );
    }) as typeof globalThis.fetch;
    try {
      await assert.rejects(
        waitForToolTask("project", "task", new AbortController().signal),
        /工具任务不存在/,
      );
      assert.equal(reads, 1);
    } finally {
      globalThis.fetch = fetch;
    }
  }
});

// Tool Catalog
const source: ToolSource = {
  nodeId: "image-1",
  kind: "image",
  title: "Scene",
  src: "data:image/png;base64,a",
  mimeType: "image/png",
  width: 1024,
  height: 1024,
};
test("Tool Catalog — createCanvasToolTask / validateToolTask", () => {
  // outpaint derives fixed output count, resolution and maximum dimension, rejects empty expansion
  {
    const params = initialToolParameters(
      CANVAS_TOOLS.find((tool) => tool.id === "outpaint")!,
    );
    const task = createCanvasToolTask("outpaint", [source.nodeId], {
      ...params,
      outputWidth: 2048,
      outputHeight: 1536,
    });
    assert.equal(task.parameters.maxSize, 2048);
    assert.equal(task.parameters.candidateCount, 1);
    assert.equal(task.parameters.resolution, "2K");
    assert.deepEqual(validateToolTask(task, [source]), []);
    assert.ok(
      validateToolTask(
        {
          ...task,
          parameters: {
            ...task.parameters,
            top: 0,
            bottom: 0,
            left: 0,
            right: 0,
          },
        },
        [source],
      ).some((error) => error.includes("至少扩展")),
    );
    assert.ok(
      validateToolTask(
        { ...task, parameters: { ...task.parameters, maxSize: 1024 } },
        [source],
      ).some((error) => error.includes("长边")),
    );
  }
  // normal upscaling excludes Pro fields and duplicate sources do not pass batch validation
  {
    const task = createCanvasToolTask("image-hd", [source.nodeId], {
      kind: "normal",
      resolution: "4K",
      detailStrength: 0.5,
    });
    assert.deepEqual(task.parameters, { kind: "normal" });
    assert.deepEqual(validateToolTask(task, [source]), []);
    assert.ok(
      validateToolTask(
        { ...task, sourceNodeIds: [source.nodeId, source.nodeId] },
        [source],
      ).some((error) => error.includes("不能重复")),
    );
  }
  // manual masks are bound to the exact source and original pixel dimensions
  {
    const task = createCanvasToolTask(
      "cutout",
      [source.nodeId],
      { selectionMode: "manual" },
      {
        sourceNodeId: source.nodeId,
        width: 1024,
        height: 1024,
        maskDataUrl: "data:image/png;base64,mask",
      },
    );
    assert.deepEqual(validateToolTask(task, [source]), []);
    assert.ok(
      validateToolTask(
        { ...task, selection: { ...task.selection!, sourceNodeId: "another" } },
        [source],
      ).some((error) => error.includes("不属于")),
    );
    assert.ok(
      validateToolTask(
        { ...task, selection: { ...task.selection!, width: 320, height: 320 } },
        [source],
      ).some((error) => error.includes("原图尺寸")),
    );
  }
  // layer decomposition distinguishes unknown format metadata from a known incompatible input
  {
    const task = createCanvasToolTask("layer-decompose", [source.nodeId], {
      mode: "smart",
      resolution: "auto",
      prompt: "",
    });
    assert.deepEqual(
      validateToolTask(task, [{ ...source, mimeType: undefined }], {
        available: true,
        parametersConfirmed: true,
      }),
      [],
    );
    assert.ok(
      validateToolTask(task, [{ ...source, mimeType: "image/webp" }]).some(
        (error) => error.includes("PNG / JPEG"),
      ),
    );
    assert.ok(
      validateToolTask(task, [{ ...source, width: 256, height: 256 }]).some(
        (error) => error.includes("262,144"),
      ),
    );
  }
  // dynamic options and unknown task protocols cannot be guessed into a valid request
  {
    const task = createCanvasToolTask("view-control", [source.nodeId], {
      yaw: -10.2,
      pitch: 11.6,
      distance: "close",
    });
    assert.equal(task.parameters.yaw, 350);
    assert.equal(task.parameters.pitch, 12);
    assert.ok(
      validateToolTask(task, [source]).some((error) =>
        error.includes("可用选项"),
      ),
    );
    assert.deepEqual(
      validateToolTask(task, [source], {
        available: true,
        fields: [
          {
            key: "distance",
            label: "距离",
            type: "select",
            required: true,
            options: [{ value: "close", label: "近景" }],
          },
        ],
      }),
      [],
    );
    assert.ok(
      validateToolTask(createCanvasToolTask("multi-size", [source.nodeId], {}), [
        source,
      ]).some((error) => error.includes("尚未接入")),
    );
  }
});

test("Tool Catalog — face emphasis only accompanies the four-view preset", () => {
  // face emphasis only accompanies the four-view preset
  {
    assert.deepEqual(
      createCanvasToolTask("image-presets", [source.nodeId], {
        preset: "four-view",
        faceEmphasis: true,
      }).parameters,
      { preset: "four-view", faceEmphasis: true },
    );
    assert.deepEqual(
      createCanvasToolTask("image-presets", [source.nodeId], {
        preset: "three-view",
        faceEmphasis: true,
      }).parameters,
      { preset: "three-view" },
    );
  }
  // observed marketing presets derive exact pixels while custom dimensions remain explicit
  {
    const confirmed = { available: true, parametersConfirmed: true };
    for (const [aspectRatio, outputWidth, outputHeight] of [
      ["1:1", 1200, 1200],
      ["3:4", 1200, 1600],
      ["9:16", 1080, 1920],
      ["16:9", 1920, 1080],
      ["4:3", 1600, 1200],
      ["21:9", 2520, 1080],
      ["2:3", 1200, 1800],
      ["3:2", 1800, 1200],
    ] as const) {
      const task = createCanvasToolTask("multi-size", [source.nodeId], {
        aspectRatio,
        outputWidth: 42,
        outputHeight: 17,
      });
      assert.equal(task.parameters.outputWidth, outputWidth);
      assert.equal(task.parameters.outputHeight, outputHeight);
      assert.deepEqual(validateToolTask(task, [source], confirmed), []);
      assert.ok(
        validateToolTask(
          { ...task, parameters: { ...task.parameters, outputHeight: 17 } },
          [source],
          confirmed,
        ).some((error) => error.includes("实测尺寸")),
      );
      assert.ok(
        validateToolTask(task, [source]).some((error) =>
          error.includes("尚未接入"),
        ),
      );
    }
    const custom = createCanvasToolTask("multi-size", [source.nodeId], {
      aspectRatio: "custom",
      outputWidth: 1000,
      outputHeight: 800,
    });
    assert.deepEqual(validateToolTask(custom, [source], confirmed), []);
    const incompleteCustom: ToolParameters[] = [
      { aspectRatio: "custom" },
      { aspectRatio: "custom", outputWidth: 0, outputHeight: 800 },
      { aspectRatio: "custom", outputWidth: 1000, outputHeight: 1.5 },
    ];
    for (const parameters of incompleteCustom)
      assert.ok(
        validateToolTask(
          createCanvasToolTask("multi-size", [source.nodeId], parameters),
          [source],
          confirmed,
        ).some((error) => error.includes("自定义尺寸")),
      );
  }
  // layer split modes require their own input without treating observed UI as a connected protocol
  {
    const confirmed = { available: true, parametersConfirmed: true };
    const make = (mode: string, prompt = "") =>
      createCanvasToolTask("layer-decompose", [source.nodeId], {
        mode,
        prompt,
        resolution: "auto",
      });
    assert.deepEqual(validateToolTask(make("smart"), [source], confirmed), []);
    assert.ok(
      validateToolTask(make("description", "  "), [source], confirmed).some(
        (error) => error.includes("拆分描述"),
      ),
    );
    assert.deepEqual(
      validateToolTask(
        make("description", "背景与主体分别成层"),
        [source],
        confirmed,
      ),
      [],
    );
    assert.ok(
      validateToolTask(make("boxes"), [source], confirmed).some((error) =>
        error.includes("矩形选区"),
      ),
    );
    const boxed = {
      ...make("boxes"),
      selection: {
        sourceNodeId: source.nodeId,
        width: 1024,
        height: 1024,
        boxes: [{ x: 10, y: 20, width: 200, height: 300 }],
      },
    };
    assert.deepEqual(validateToolTask(boxed, [source], confirmed), []);
    assert.ok(
      validateToolTask(
        {
          ...boxed,
          selection: {
            ...boxed.selection,
            boxes: [{ x: 1000, y: 0, width: 200, height: 100 }],
          },
        },
        [source],
        confirmed,
      ).some((error) => error.includes("拆分区域")),
    );
    assert.ok(
      validateToolTask(boxed, [source]).some((error) =>
        error.includes("尚未接入"),
      ),
    );
  }
});

test("Tool Catalog — video edit uses actual 4–30 second source metadata and rejects invented resolution/background options", () => {
  // video edit uses actual 4–30 second source metadata and rejects invented resolution/background options
  {
    const confirmed = { available: true, parametersConfirmed: true };
    const video: ToolSource = {
      nodeId: "video-1",
      kind: "video",
      title: "Scene",
      src: "data:video/mp4;base64,a",
      durationSeconds: 4,
    };
    const edit = createCanvasToolTask("video-edit", [video.nodeId], {
      prompt: "更换背景",
      annotationTool: "rectangle",
    });
    for (const durationSeconds of [4, 30])
      assert.deepEqual(
        validateToolTask(edit, [{ ...video, durationSeconds }], confirmed),
        [],
      );
    for (const durationSeconds of [3.99, 30.01])
      assert.ok(
        validateToolTask(edit, [{ ...video, durationSeconds }], confirmed).some(
          (error) => error.includes("4–30"),
        ),
      );
    assert.ok(
      validateToolTask(
        edit,
        [{ ...video, durationSeconds: undefined }],
        confirmed,
      ).some((error) => error.includes("无法确认视频时长")),
    );
    for (const background of ["black", "green", "transparent"])
      assert.deepEqual(
        validateToolTask(
          createCanvasToolTask("video-matting", [video.nodeId], { background }),
          [video],
          confirmed,
        ),
        [],
      );
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-matting", [video.nodeId], {
          background: "white",
        }),
        [video],
        confirmed,
      ).some((error) => error.includes("可用选项")),
    );
    for (const resolution of ["480P", "720P"])
      assert.deepEqual(
        validateToolTask(
          createCanvasToolTask("video-depth-capture", [video.nodeId], {
            resolution,
          }),
          [video],
          confirmed,
        ),
        [],
      );
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-depth-capture", [video.nodeId], {
          resolution: "1080P",
        }),
        [video],
        confirmed,
      ).some((error) => error.includes("可用选项")),
    );
    for (const resolution of ["480P", "720P"])
      assert.deepEqual(
        validateToolTask(
          createCanvasToolTask("video-structure-reference", [video.nodeId], {
            output: "subject-depth",
            resolution,
            prompt: "人物，狗",
          }),
          [video],
          confirmed,
        ),
        [],
      );
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-structure-reference", [video.nodeId], {
          resolution: "1080P",
        }),
        [video],
        confirmed,
      ).some((error) => error.includes("可用选项")),
    );
    const blockout = CANVAS_TOOLS.find((tool) => tool.id === "video-blockout")!;
    assert.deepEqual(initialToolParameters(blockout), {});
    assert.deepEqual(
      validateToolTask(
        createCanvasToolTask("video-blockout", [video.nodeId], {}),
        [video],
        confirmed,
      ),
      [],
    );
    const noExtra = CANVAS_TOOLS.find(
      (tool) => tool.id === "video-subtitle-erasure",
    )!;
    assert.deepEqual(initialToolParameters(noExtra), {});
    assert.equal(noExtra.execution, "remote");
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-subtitle-erasure", [video.nodeId], {}),
        [video],
      ).some((error) => error.includes("尚未接入")),
    );
  }
  // panorama uses connected editing models and rejects a removed selection
  {
    const definition = CANVAS_TOOLS.find((tool) => tool.id === "panorama")!;
    const capability = {
      available: true,
      parametersConfirmed: true,
      models: { "image.edit": [{ id: "editor-1", label: "Image editor" }] },
      fields: [
        {
          key: "resolution",
          label: "清晰度",
          type: "select" as const,
          default: "2K",
          options: [{ value: "2K", label: "2K" }],
        },
      ],
    };
    const parameters = initialToolParameters(definition, capability);
    assert.equal(parameters.imageModelConfigId, "editor-1");
    const task = createCanvasToolTask("panorama", [source.nodeId], parameters);
    assert.deepEqual(validateToolTask(task, [source], capability), []);
    assert.ok(
      validateToolTask(task, [source], {
        ...capability,
        models: { "image.edit": [] },
      }).some((error) => error.includes("可用选项")),
    );
  }
  // adapter-supplied field labels and options are translated for display
  {
    const tool = CANVAS_TOOLS.find((item) => item.id === "audio-separation")!;
    setActiveLocale("en-US");
    const fields = toolFields(tool, {
      available: true,
      fields: [
        {
          key: "mode",
          label: "分离方式",
          type: "select",
          options: [{ value: "all", label: "完整音轨" }],
        },
      ],
    });
    const field = fields.find((item) => item.key === "mode")!;
    assert.equal(field.label, "Separation mode");
    assert.equal(field.options?.[0]?.label, "Full soundtrack");
    assert.equal(field.options?.[0]?.value, "all");
    setActiveLocale("zh-CN");
    assert.equal(
      toolFields(tool, {
        available: true,
        fields: [{ key: "mode", label: "分离方式", type: "select" }],
      }).find((item) => item.key === "mode")!.label,
      "分离方式",
    );
  }
});

test("Tool Catalog — mask composite takes two video sources: the content, then its mask", () => {
  // mask composite takes two video sources: the content, then its mask
  {
    const confirmed = { available: true, parametersConfirmed: true };
    const clip = (nodeId: string): ToolSource => ({
      nodeId,
      kind: "video",
      title: nodeId,
      src: "data:video/mp4;base64,a",
      mimeType: "video/mp4",
      width: 64,
      height: 36,
      durationSeconds: 5,
    });
    const task = createCanvasToolTask("video-mask-composite", ["depth", "mask"], {
      stretch: true,
    });
    assert.deepEqual(
      validateToolTask(task, [clip("depth"), clip("mask")], confirmed),
      [],
    );
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-mask-composite", ["depth"], {
          stretch: true,
        }),
        [clip("depth")],
        confirmed,
      ).length > 0,
    );
    assert.ok(
      validateToolTask(
        createCanvasToolTask("video-mask-composite", ["depth", source.nodeId], {
          stretch: true,
        }),
        [clip("depth"), source],
        confirmed,
      ).length > 0,
    );
    assert.deepEqual(
      initialToolParameters(
        CANVAS_TOOLS.find((tool) => tool.id === "video-matting")!,
      ).background !== undefined,
      true,
    );
  }
  // every tool's title and description read in English in the English interface
  {
    const cjk = /[\u3400-\u9fff]/;
    for (const tool of CANVAS_TOOLS) {
      const shown = translateTool("en-US", tool);
      assert.ok(!cjk.test(shown.title), `${tool.id} title: ${shown.title}`);
      assert.ok(!cjk.test(shown.description), `${tool.id} description`);
      assert.ok(!cjk.test(translateToolText("en-US", tool.title)), `${tool.id} result node title`);
    }
    const blockout = CANVAS_TOOLS.find((tool) => tool.id === "video-blockout")!;
    assert.equal(translateToolText("en-US", blockout.title), "3D blockout");
    assert.equal(translateToolText("zh-CN", blockout.title), "三维白模");
  }
  // transcription accepts one audio or video source and selects only ASR models
  {
    const tool = CANVAS_TOOLS.find((entry) => entry.id === "audio-transcribe")!;
    const capability = {
      available: true,
      parametersConfirmed: true,
      models: {
        "audio.transcribe": [{ id: "asr", label: "ASR" }],
        "image.edit": [{ id: "image", label: "Image" }],
      },
    };
    const values = initialToolParameters(tool, capability);
    assert.equal(values.transcriptionModelConfigId, "asr");
    const task = createCanvasToolTask(tool.id, ["clip"], values);
    assert.deepEqual(toolModelConfigIds(task), { "audio.transcribe": "asr" });
    for (const kind of ["audio", "video", "image"] as const) {
      const clip = { ...source, nodeId: "clip", kind, mimeType: kind + "/mp4", src: "clip.mp4" };
      assert.equal(validateToolTask(task, [clip], capability).length === 0, kind !== "image");
    }
  }
  // transcription dispatches only the sole eligible model and keeps valid draft choices
  {
    const qwen = { id: "qwen", label: "Qwen", ready: true };
    const moss = { id: "moss", label: "MOSS", ready: true };
    const remote = { id: "remote", label: "Remote", ready: false };
    const capability = (...choices: typeof qwen[]) => ({
      available: true,
      models: { "audio.transcribe": choices },
    });
    assert.deepEqual(transcriptionSelection(capability(remote)), { mode: "choose", modelId: "remote" });
    assert.deepEqual(transcriptionSelection(capability(remote, qwen), "remote"), { mode: "choose", modelId: "qwen" });
    assert.deepEqual(transcriptionSelection(capability()), { mode: "unavailable" });
    assert.deepEqual(transcriptionSelection({ ...capability(qwen), available: false }), { mode: "unavailable" });
    assert.deepEqual(transcriptionSelection(capability(qwen), "moss"), { mode: "direct", modelId: "qwen" });
    assert.deepEqual(transcriptionSelection(capability(qwen, moss), "gone"), { mode: "choose", modelId: "qwen" });
    assert.deepEqual(transcriptionSelection(capability(qwen, moss), "moss"), { mode: "choose", modelId: "moss" });
  }
});

// Tool Deliveries
test("lost tool acceptance queries the original task without another POST", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const project = crypto.randomUUID(),
    item = crypto.randomUUID(),
    id = crypto.randomUUID();
  const seen: string[] = [];
  globalThis.fetch = async (input, options) => {
    seen.push(`${options?.method ?? "GET"} ${input}`);
    if (options?.method === "POST") throw new TypeError("lost response");
    return Response.json({ id, status: "queued" });
  };
  assert.equal(
    (
      await deliverTool(project, item, {
        id,
        parameters: { prompt: "original" },
      })
    ).id,
    id,
  );
  assert.equal(seen.length, 2);
  assert.ok(seen[1]!.endsWith(id));
  assert.equal(pendingToolDelivery(project, item), undefined);
});

test("unknown delivery survives reload, blocks a new ID and explicitly replays exact input", async (t) => {
  const original = globalThis.fetch;
  const host = globalThis as unknown as Record<string, unknown>;
  const storage = Object.getOwnPropertyDescriptor(host, "sessionStorage");
  const saved = new Map<string, string>();
  Object.defineProperty(host, "sessionStorage", {
    configurable: true,
    value: {
      getItem: (k: string) => saved.get(k) ?? null,
      setItem: (k: string, v: string) => saved.set(k, v),
      removeItem: (k: string) => saved.delete(k),
    },
  });
  t.after(() => {
    globalThis.fetch = original;
    if (storage) Object.defineProperty(host, "sessionStorage", storage);
    else delete host.sessionStorage;
  });
  const project = crypto.randomUUID(),
    item = crypto.randomUUID(),
    id = crypto.randomUUID();
  const body = {
    id,
    draft: { editorRevision: 2 },
    parameters: { prompt: "fixed" },
  };
  globalThis.fetch = async () => {
    throw new TypeError("offline");
  };
  await assert.rejects(deliverTool(project, item, body));
  assert.deepEqual(pendingToolDelivery(project, item), body);
  await assert.rejects(
    deliverTool(project, item, { id: crypto.randomUUID() }),
    /尚未确认/,
  );
  // Simulate a new page module reading persisted transport state.
  const reloaded = await import(
    `../../../apps/web/src/backend/toolDeliveries.ts?reload=${id}`
  );
  assert.deepEqual(reloaded.pendingToolDelivery(project, item), body);
  globalThis.fetch = async (_input, options) => {
    assert.deepEqual(JSON.parse(String(options?.body)), body);
    return Response.json({ id });
  };
  await reloaded.deliverTool(project, item, {
    id,
    parameters: { prompt: "must not replace original" },
  });
  assert.equal(saved.size, 0);
});

test("definitive rejection releases the intent for a corrected attempt", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const project = crypto.randomUUID(),
    item = crypto.randomUUID();
  globalThis.fetch = async () =>
    Response.json({ detail: "stale source" }, { status: 409 });
  await assert.rejects(
    deliverTool(project, item, { id: crypto.randomUUID() }),
    /stale source/,
  );
  assert.equal(pendingToolDelivery(project, item), undefined);
});

test("a retry rejection does not erase an earlier unknown acceptance", async (t) => {
  const original = globalThis.fetch;
  t.after(() => {
    globalThis.fetch = original;
  });
  const project = crypto.randomUUID(),
    item = crypto.randomUUID(),
    id = crypto.randomUUID();
  globalThis.fetch = async () => {
    throw new TypeError("offline");
  };
  await assert.rejects(deliverTool(project, item, { id }));
  globalThis.fetch = async (_input, options) =>
    Response.json(
      { detail: "session conflict" },
      { status: options?.method === "POST" ? 409 : 404 },
    );
  await assert.rejects(deliverTool(project, item, { id }), /session conflict/);
  assert.deepEqual(pendingToolDelivery(project, item), { id });
  globalThis.fetch = async () => Response.json({ id });
  await deliverTool(project, item, { id });
  assert.equal(pendingToolDelivery(project, item), undefined);
});

// Tool History Reads
const reads = { timeouts: { status: 20, download: 20 }, retryDelayMs: 1 };
const originalFetch = globalThis.fetch;
const stalled = () => new Promise<Response>(() => {});
const image = () => new Response(new Blob(["png"], { type: "image/png" }));
const task = {
  id: "task",
  tool: "outpaint",
  status: "succeeded",
  phase: null,
  error: null,
  placement: "pending",
  canvas: {
    nodeId: "source",
    sourceNodeIds: ["source"],
    targetNodeId: "result",
    targetKind: "image",
    targetTitle: "Pending",
  },
  outputs: [
    {
      id: "asset",
      canvasItemId: "result",
      kind: "image",
      name: "result.png",
      title: "Result",
      type: "image/png",
      width: 64,
      height: 48,
    },
  ],
};
const list = () => Response.json({ tasks: [task] });

// Media decoding uses DOM fixtures; requests, caches and history projection remain real.
function browser(t: TestContext) {
  const host = globalThis as unknown as Record<string, unknown>;
  class ImageFixture {
    naturalWidth = 64;
    naturalHeight = 48;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    set src(_value: string) {
      queueMicrotask(() => this.onload?.());
    }
    removeAttribute() {}
  }
  class ReaderFixture {
    result = "";
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    readAsDataURL(blob: Blob) {
      void blob.arrayBuffer().then((bytes) => {
        this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`;
        this.onload?.();
      });
    }
    abort() {
      this.onabort?.();
    }
  }
  const values = {
    window: { location: { search: "" } },
    Image: ImageFixture,
    HTMLImageElement: ImageFixture,
    HTMLMediaElement: class {},
    HTMLVideoElement: class {},
    FileReader: ReaderFixture,
  };
  for (const [key, value] of Object.entries(values)) {
    const descriptor = Object.getOwnPropertyDescriptor(host, key);
    Object.defineProperty(host, key, {
      configurable: true,
      writable: true,
      value,
    });
    t.after(() => {
      if (descriptor) Object.defineProperty(host, key, descriptor);
      else delete host[key];
    });
  }
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
}

{
  const mode = "unified";
  const prefix = "/api/creation/projects/";
  const assetPath = "/assets/asset/content";

  test(`${mode}: active history list recovers from stalled headers and body`, async (t) => {
    browser(t);
    let calls = 0;
    const paths: string[] = [];
    globalThis.fetch = (async (url, options) => {
      paths.push(String(url));
      assert.ok(options?.signal);
      calls++;
      if (calls === 1) return stalled();
      if (calls === 2) return new Response(new ReadableStream({ start() {} }));
      return Response.json({ tasks: [] });
    }) as typeof fetch;
    assert.deepEqual(await toolHistoryJobs(crypto.randomUUID(), [], reads), []);
    assert.equal(calls, 3);
    assert.ok(
      paths.every(
        (path) => path.startsWith(prefix) && path.endsWith("/tool-tasks"),
      ),
    );
  });

  test(`${mode}: real history output reads recover and retain stable rows`, async (t) => {
    browser(t);
    const project = crypto.randomUUID();
    let downloads = 0;
    globalThis.fetch = (async (url, options) => {
      const path = String(url);
      assert.ok(options?.signal);
      assert.equal(
        options?.method,
        undefined,
        "following a task must never resubmit it",
      );
      if (path.endsWith("/tool-tasks")) return list();
      assert.ok(path.includes(assetPath));
      return ++downloads === 1 ? stalled() : image();
    }) as typeof fetch;
    const first = await toolHistoryJobs(project, [], reads);
    assert.equal(downloads, 2);
    assert.equal(first[0]!.status, "succeeded");
    assert.equal(first[0]!.targetNodeId, "result");
    assert.equal(first[0]!.nodeId, "source");
    assert.equal(first[0]!.toolTask!.unavailable, false);
    assert.deepEqual(first[0]!.toolTask!.outputIds, ["result"]);
    assert.ok(first[0]!.outputs?.length);
    const next = await toolHistoryJobs(project, first, reads);
    assert.equal(next[0], first[0], "successful polls preserve memoized rows");
    assert.equal(downloads, 2);
  });

  test(`${mode}: failed shared downloads expire and the next poll can recover`, async (t) => {
    browser(t);
    const project = crypto.randomUUID();
    let downloads = 0;
    let healthy = false;
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/tool-tasks")) return list();
      downloads++;
      return healthy ? image() : stalled();
    }) as typeof fetch;
    const [first, peer] = await Promise.all([
      toolHistoryJobs(project, [], reads),
      toolHistoryJobs(project, [], reads),
    ]);
    assert.equal(downloads, 3, "concurrent consumers share bounded retries");
    assert.equal(first[0]!.toolTask!.unavailable, true);
    assert.equal(peer[0]!.message, first[0]!.message);
    assert.match(first[0]!.message!, /暂时失败.*重试/);
    assert.doesNotMatch(first[0]!.message!, /文件缺失/);
    healthy = true;
    const recovered = await toolHistoryJobs(project, first, reads);
    assert.equal(downloads, 4);
    assert.equal(recovered[0]!.toolTask!.unavailable, false);
    assert.equal(recovered[0]!.outputs?.length, 1);
  });

  test(`${mode}: HTTP rejections stop immediately and missing files stay distinct`, async (t) => {
    browser(t);
    for (const status of [401, 404, 422]) {
      let downloads = 0;
      globalThis.fetch = (async (url) => {
        if (String(url).endsWith("/tool-tasks")) return list();
        downloads++;
        return Response.json(
          { detail: "Fixture rejection", code: "rejected" },
          { status },
        );
      }) as typeof fetch;
      const rows = await toolHistoryJobs(crypto.randomUUID(), [], reads);
      assert.equal(downloads, 1);
      assert.match(
        rows[0]!.message!,
        status === 404 ? /文件缺失/ : /Fixture rejection/,
      );
      assert.doesNotMatch(rows[0]!.message!, /自动重试/);
    }
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return Response.json(
        { detail: "Missing task", code: "not_found" },
        { status: 404 },
      );
    }) as typeof fetch;
    await assert.rejects(
      toolHistoryJobs(crypto.randomUUID(), [], reads),
      (error: unknown) => error instanceof ApiError && error.status === 404,
    );
    assert.equal(calls, 1);
  });

  test(`${mode}: cancelling a consumer leaves its peer's media read intact`, async (t) => {
    browser(t);
    const project = crypto.randomUUID();
    const controller = new AbortController();
    let downloads = 0;
    let release!: (response: Response) => void;
    let started!: () => void;
    const downloadStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    globalThis.fetch = (async (url) => {
      if (String(url).endsWith("/tool-tasks")) return list();
      downloads++;
      started();
      return new Promise<Response>((resolve) => {
        release = resolve;
      });
    }) as typeof fetch;
    const options = { ...reads, timeouts: { status: 100, download: 500 } };
    const cancelled = toolHistoryJobs(project, [], {
      ...options,
      signal: controller.signal,
    });
    const rejected = assert.rejects(cancelled, { name: "AbortError" });
    await downloadStarted;
    const peer = toolHistoryJobs(project, [], options);
    controller.abort();
    await rejected;
    release(image());
    const rows = await peer;
    assert.equal(downloads, 1);
    assert.equal(rows[0]!.toolTask!.unavailable, false);
    assert.equal(
      await creationClient(project).mediaUrl("asset"),
      rows[0]!.outputs![0]!.kind !== "text" && rows[0]!.outputs![0]!.src,
    );
  });

  test(`${mode}: abandoning a history read cancels its status request`, async (t) => {
    browser(t);
    const controller = new AbortController();
    let calls = 0;
    let attemptSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url, options) => {
      calls++;
      attemptSignal = options?.signal ?? undefined;
      return stalled();
    }) as typeof fetch;
    const pending = toolHistoryJobs(crypto.randomUUID(), [], {
      ...reads,
      signal: controller.signal,
    });
    const rejected = assert.rejects(pending, { name: "AbortError" });
    controller.abort();
    await rejected;
    assert.equal(calls, 1);
    assert.equal(attemptSignal?.aborted, true);
  });
}

test("Tool History Reads — resilientRead", async () => {
  // cancellation during retry backoff does not start another request
  {
    const controller = new AbortController();
    let calls = 0;
    const pending = resilientRead(
      async () => {
        calls++;
        setTimeout(() => controller.abort(), 5);
        throw new TypeError("Network interrupted");
      },
      { signal: controller.signal, timeoutMs: 100, retryDelayMs: 1000 },
    );
    await assert.rejects(pending, { name: "AbortError" });
    assert.equal(calls, 1);
  }
  // invalid JSON and pre-cancelled reads do not retry
  {
    let calls = 0;
    await assert.rejects(
      resilientRead(
        async () => {
          calls++;
          throw new SyntaxError("Invalid response");
        },
        { retryDelayMs: 1 },
      ),
      SyntaxError,
    );
    assert.equal(calls, 1);
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      resilientRead(
        async () => {
          calls++;
        },
        { signal: controller.signal },
      ),
      { name: "AbortError" },
    );
    assert.equal(calls, 1);
  }
});

test("a queued transcription keeps its text target through polling and only loads the transcript", async (t) => {
  browser(t);
  const projectId = crypto.randomUUID();
  const transcription = {
    ...task,
    tool: "audio-transcribe",
    canvas: { ...task.canvas, targetKind: "text" },
    createdAt: "2026-12-13T07:00:00Z",
  };
  let response = { ...transcription, status: "queued", outputs: [] as unknown[] };
  const readsSeen: string[] = [];
  globalThis.fetch = async (url) => {
    if (String(url).endsWith("/tool-tasks")) return Response.json({ tasks: [response] });
    readsSeen.push(String(url));
    return new Response(new Blob(["Hello"], { type: "text/plain" }));
  };
  const waiting = await toolHistoryJobs(projectId, [], reads);
  assert.equal(waiting[0]?.activityPhase, "queued");
  assert.equal(waiting[0]?.targetNodeId, "result");
  response = { ...response, status: "succeeded", outputs: [
    { id: "transcript", kind: "text", title: "Transcript", canvasItemId: "result" },
    { id: "segments", kind: "text", title: "Segments", canvasItemId: null },
  ] };
  const completed = await toolHistoryJobs(projectId, waiting, reads);
  assert.deepEqual(completed[0]?.toolTask?.outputIds, ["result"]);
  assert.deepEqual(completed[0]?.outputs, [
    { kind: "text", text: "Hello", title: "Transcript", assetId: "transcript" },
  ]);
  assert.deepEqual(readsSeen, [`/api/creation/projects/${projectId}/assets/transcript/content`]);
});

// Tool Reason Text
test("tool availability reasons are translated without leaking capability labels", () => {
  setActiveLocale("en-US");
  assert.equal(
    toolReasonText("需要接入具备「图像编辑、视频局部重绘」能力的模型。"),
    "Connect a model with these capabilities: image editing, video inpainting.",
  );
  assert.equal(
    toolReasonText("接入图像分割模型后可自动识别选区；仍可手动画选区。"),
    "Connect an image segmentation model to detect selections automatically; you can still draw one manually.",
  );
  assert.equal(
    toolReasonText("需要接入具备「视频抠像、相机与场景估计、三维人体重建」能力的模型。"),
    "Connect a model with these capabilities: video matting, camera and scene estimation, 3D body reconstruction.",
  );
  assert.equal(toolReasonText("connect an image model"), "connect an image model");
  assert.equal(toolReasonText("新增的暂停说明", undefined, "execution_paused"), "Service paused");
  assert.equal(toolReasonText("服务未开放图片编辑。", undefined, "operation_disabled"), "The service has not enabled image editing.");
  setActiveLocale("zh-CN");
  assert.equal(
    toolReasonText("需要接入具备「图像编辑」能力的模型。"),
    "需要接入具备「图像编辑」能力的模型。",
  );
});

// Tool Task Text
test("Tool Task Text — setActiveLocale", () => {
  // tool progress messages are localized, including counters
  {
    setActiveLocale("en-US");
    assert.equal(toolTaskPhase("准备素材"), "Preparing media");
    assert.equal(toolTaskPhase("transcription.running"), "Transcribing speech");
    assert.equal(
      toolTaskPhase("正在增强细节（2/4）"),
      "Enhancing details (2/4)",
    );
    assert.equal(toolTaskPhase("正在补帧到 60 fps"), "Interpolating to 60 fps");
    assert.equal(toolTaskPhase("正在识别并跟踪「猫、狗」"), 'Detecting and tracking "猫、狗"');
    assert.equal(
      toolTaskPhase("正在渲染结构参考"),
      "Rendering the structure reference",
    );
    assert.equal(toolTaskPhase("正在跟踪人物"), "Tracking people");
    assert.equal(toolTaskPhase("正在估计相机和场景"), "Estimating the camera and scene");
    assert.equal(toolTaskPhase("正在重建三维人体"), "Reconstructing 3D bodies");
    assert.equal(toolTaskPhase("正在渲染白模"), "Rendering the blockout");
    assert.equal(toolTaskPhase("provider custom text"), "provider custom text");
    assert.equal(toolTaskPhase(null), undefined);
    assert.equal(toolTaskPhase("正在生成人物三视图（1/1）"), "Generating Character three-view (1/1)");
    assert.equal(toolTaskPhase("正在生成面部三视图（1/1）"), "Generating Face three-view (1/1)");
    assert.equal(toolTaskPhase("正在生成产品三视图（1/1）"), "Generating Product three-view (1/1)");
    setActiveLocale("zh-CN");
    assert.equal(toolTaskPhase("准备素材"), "准备素材");
    assert.equal(toolTaskPhase("transcription.running"), "正在识别语音");
  }
  // temporary model outages do not prompt a blind retry
  {
    const text = "生成服务暂时不可用。 请先核对已有任务，再处理当前步骤。 不会自动重新提交。";
    const failure = { code: "operation_rejected" };
    setActiveLocale("en-US");
    assert.match(toolTaskError(text, undefined, failure)!, /temporarily unavailable/);
    setActiveLocale("zh-CN");
    assert.match(toolTaskError(text, undefined, failure)!, /服务暂时不可用/);
  }
  // tool task errors never leak persisted Chinese
  {
    setActiveLocale("en-US");
    const unknownSubmission = "生成请求的提交结果不明。 请先核对供应商是否已接收请求，避免重复生成。 不会自动重新提交。";
    assert.match(toolTaskError(unknownSubmission)!, /acceptance is unknown/);
    assert.doesNotMatch(toolTaskError(unknownSubmission)!, /Try again/);
    assert.equal(
      toolTaskError("服务重启，任务已中断，请重新提交。"),
      "The service restarted and the task was interrupted. Submit it again.",
    );
    assert.equal(
      toolTaskError("工具执行出错，请检查素材和参数后重试。"),
      "The tool failed. Check the media and parameters and try again.",
    );
    for (const [code, english, chinese] of [
      [
        "tool_structure_reference_duration",
        /no longer than 30 seconds/,
        /不超过 30 秒/,
      ],
      [
        "tool_structure_reference_frames",
        /at most 2048 frames/,
        /最多处理 2048 帧/,
      ],
      [
        "tool_structure_reference_misaligned",
        /different number of frames than the video/,
        /帧数与视频不一致/,
      ],
      ["tool_blockout_duration", /no longer than 30 seconds/, /不超过 30 秒/],
      ["tool_blockout_frames", /at most 2048 frames/, /最多处理 2048 帧/],
      ["tool_blockout_misaligned", /cannot be aligned/, /无法逐帧对齐/],
      ["tool_blockout_people", /8,192 person-frames/, /8192 个人物帧/],
    ] as const) {
      assert.match(toolTaskError("后端文案已更新", undefined, { code })!, english);
      setActiveLocale("zh-CN");
      assert.match(toolTaskError("后端文案已更新", undefined, { code })!, chinese);
      setActiveLocale("en-US");
    }
    assert.equal(
      toolTaskError("unexpected provider exception"),
      "unexpected provider exception",
    );
    assert.equal(
      toolTaskError("新的中文错误"),
      "The tool task did not complete. Try again.",
    );
    assert.equal(toolTaskError(null), undefined);
    setActiveLocale("zh-CN");
  }
  // matting errors distinguish prompt translation from an empty tracking result in both locales
  {
    const translation = "无法识别「三花猫」，请改用英文描述，或在“模型接入”中添加对话模型以自动翻译。";
    const missing = "视频中没有识别到「cat」，请换一种描述后重试。";
    try {
      setActiveLocale("zh-CN");
      assert.match(toolTaskError(translation)!, /「三花猫」.*改用简短的英文描述/);
      assert.equal(toolTaskError(missing), missing);
      setActiveLocale("en-US");
      assert.match(toolTaskError(translation)!, /translate "三花猫".*short English description/);
      assert.match(toolTaskError(missing)!, /Could not find "cat" in the video/);
    } finally {
      setActiveLocale("zh-CN");
    }
  }
});

// Audio Task
const seedAudio = (
  tasks: (
    | "text2audio"
    | "separation"
    | "dubbing"
  )[],
): ModelConfig => ({
  id: crypto.randomUUID(),
  kind: "audio",
  url: "http://127.0.0.1:8010/v1",
  modelId: "doubao-seed-audio-1-5-261128",
  connectionType: "self_hosted",
  protocol: "volcengine",
  authMode: "none",
  inputRules: {
    profile: "seed-audio",
    allowedKinds: ["image", "audio", "video"],
    maxImages: 1,
    maxVideos: 1,
    maxAudios: 6,
    videoModes: [],
    audioTasks: tasks,
    outputFormats: ["mp3", "wav"],
  },
});

const dubbing = {
  mode: "audio" as const,
  model: "",
  aspectRatio: "auto",
  durationSeconds: 0,
  resolution: "auto",
  prompt: "Dub the speech into the target language.",
  audioCreationType: "audio" as const,
  audioMode: "unified" as const,
  audioTask: "dubbing" as const,
};

test("Audio Task — a model only offers the operations it publishes, in its own order", () => {
  // a model only offers the operations it publishes, in its own order
  {
    assert.deepEqual(declaredAudioTasks(["dubbing", "text2audio", "unknown"]), [
      "dubbing",
      "text2audio",
    ]);
    assert.deepEqual(declaredAudioTasks(undefined), []);
    assert.equal(chosenAudioTask({}, ["separation", "dubbing"]), "separation");
    assert.equal(chosenAudioTask({ audioTask: "dubbing" }, ["separation"]), "separation");
    assert.equal(chosenAudioTask({ audioTask: "dubbing" }, []), "text2audio");
    assert.equal(chosenAudioTask({ audioTask: "dubbing" }), "dubbing");
  }
  // a persisted operation the model does not publish falls back to speech
  {
    assert.equal(
      chosenAudioTask({ audioTask: "reference" } as never),
      "text2audio",
    );
  }
  // only dubbing asks the provider for a language
  {
    assert.deepEqual(
      audioTaskParameters({ audioTask: "text2audio", targetLanguage: "en" }),
      {},
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "separation", targetLanguage: "en" }),
      { taskType: "separation" },
    );
    assert.deepEqual(
      audioTaskParameters({
        audioTask: "dubbing",
        targetLanguage: "en",
        sourceLanguage: "zh",
      }),
      {
        taskType: "dubbing",
        targetLanguage: "en",
        sourceLanguage: "zh",
      },
    );
    assert.deepEqual(audioTaskParameters({ audioTask: "dubbing", targetLanguage: "xx" }), {
      taskType: "dubbing",
      targetLanguage: "en",
    });
    assert.deepEqual(audioTaskParameters({ audioTask: "dubbing" }), {
      taskType: "dubbing",
      targetLanguage: "en",
    });
    assert.deepEqual(
      audioTaskParameters({ audioTask: "dubbing", sourceLanguage: "en" }),
      { taskType: "dubbing", targetLanguage: "zh", sourceLanguage: "en" },
    );
  }
  // result subtitles are generated by default and only the opt-out is sent
  {
    assert.deepEqual(
      audioTaskParameters({ audioTask: "dubbing", generateSubtitles: true }),
      { taskType: "dubbing", targetLanguage: "en" },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "dubbing", generateSubtitles: false }),
      { taskType: "dubbing", targetLanguage: "en", generateSubtitles: false },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "text2audio", generateSubtitles: false }),
      {},
    );
  }
  // a public video link rides with speech or dubbing but never separation
  {
    const link = "https://cdn.example/clip.mp4";
    assert.deepEqual(
      audioTaskParameters({
        audioTask: "text2audio",
        videoUrl: ` ${link} `,
        outputVideo: true,
      }),
      { outputVideo: true, videoUrl: link },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "dubbing", videoUrl: link }),
      { taskType: "dubbing", targetLanguage: "en", videoUrl: link },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "separation", videoUrl: link }),
      { taskType: "separation" },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "text2audio", videoUrl: "ftp://cdn.example/a" }),
      {},
    );
  }
});

test("Audio Task — a playable re-voice is requested only for speech", () => {
  // a playable re-voice is requested only for speech
  {
    assert.deepEqual(
      audioTaskParameters({ audioTask: "text2audio", outputVideo: true }),
      { outputVideo: true },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "dubbing", outputVideo: true }),
      { taskType: "dubbing", targetLanguage: "en" },
    );
    assert.deepEqual(
      audioTaskParameters({ audioTask: "text2audio" }),
      {},
    );
  }
  // switching to a model without dubbing drops the language it collected
  {
    const settings = { ...dubbing, targetLanguage: "en" };
    const kept = serviceAudioSettings(settings, seedAudio(["text2audio", "dubbing"]));
    assert.equal(kept.audioTask, "dubbing");
    assert.equal(kept.targetLanguage, "en");
    const dropped = serviceAudioSettings(settings, seedAudio(["text2audio"]));
    assert.equal(dropped.audioTask, "text2audio");
    assert.equal(dropped.targetLanguage, undefined);
  }
  // dubbing fills the language it has to translate into
  {
    setActiveLocale("zh-CN");
    const model = seedAudio(["text2audio", "dubbing"]);
    const link = "https://cdn.example/clip.mp4";
    const settings = serviceAudioSettings(
      { ...dubbing, modelConfigId: model.id, videoUrl: link },
      model,
    );
    assert.equal(settings.targetLanguage, "en");
    assert.equal(backendBlocker(settings, [], [model]), null);
    const fromEnglish = serviceAudioSettings(
      {
        ...dubbing,
        sourceLanguage: "en",
        modelConfigId: model.id,
        videoUrl: link,
      },
      model,
    );
    assert.equal(fromEnglish.targetLanguage, "zh");
    assert.equal(fromEnglish.sourceLanguage, "en");
    setActiveLocale("zh-CN");
  }
  // a dubbing title follows the language it now produces
  {
    assert.equal(
      retitleDubbingLanguage("⑩ 同源多语种 · 日语", "日语", "阿拉伯语"),
      "⑩ 同源多语种 · 阿拉伯语",
    );
    assert.equal(
      retitleDubbingLanguage("Dubbing · Japanese  ", "Japanese", "Arabic"),
      "Dubbing · Arabic  ",
    );
    assert.equal(
      retitleDubbingLanguage("Dubbing · Japanese", "Japanese", "Arabic"),
      "Dubbing · Arabic",
    );
    assert.equal(
      retitleDubbingLanguage("⑫ 按字幕重配音 · 英语（审定 SRT）", "英语", "英语"),
      "⑫ 按字幕重配音 · 英语（审定 SRT）",
    );
    assert.equal(
      retitleDubbingLanguage("⑩ 同源多语种", "日语", "阿拉伯语"),
      "⑩ 同源多语种",
    );
    assert.equal(retitleDubbingLanguage("", "日语", "阿拉伯语"), "");
  }
  // a preset picked from the menu carries the same voice selection as the library
  {
    const selection = presetVoiceSelection(
      "zh_female_vv_uranus_bigtts",
      "connection-a",
      "Vivi（中文女声）",
    );
    assert.deepEqual(selection, {
      connectionId: "connection-a",
      voiceId: "zh_female_vv_uranus_bigtts",
      name: "Vivi（中文女声）",
      source: "builtin",
      hasReferenceAudio: false,
      embeddingDim: null,
      refText: null,
    });
    assert.equal(
      presetVoiceSelection("zh_female_vv_uranus_bigtts", undefined, "Vivi"),
      undefined,
      "a stale model connection cannot carry a selection",
    );
    assert.equal(
      presetVoiceSelection("file://file-1", "connection-a", "Uploaded"),
      undefined,
      "uploaded voices come from the library record, not the preset menu",
    );
  }
});

test("quoted speech is separated from the delivery instruction", () => {
  assert.equal(
    quotedSpeech(
      "参考样音中的女声音色，跟随画面的节奏说：“欢迎来到课堂。”语速自然。",
    ),
    "欢迎来到课堂。",
  );
  assert.equal(quotedSpeech('Say "Hello there." warmly.'), "Hello there.");
  assert.equal(
    quotedSpeech("说：“第一句。”然后停顿，再说：“第二句。”"),
    "第一句。\n第二句。",
  );
  assert.equal(quotedSpeech("跟着画面配一段动效声。"), null);
  assert.equal(quotedSpeech(undefined), null);
});
