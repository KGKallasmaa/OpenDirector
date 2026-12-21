import assert from "node:assert/strict";
import test from "node:test";
import {
  backendAspectRatios,
  backendBlocker,
  backendDurations,
  backendResolutions,
  serviceGenerationSettings,
  serviceVideoSettings,
  type ModelConfig,
  type VideoCapabilities,
} from "../../../apps/web/src/backend/rules.ts";
import {
  createVideoCapabilities,
  parseVideoSeconds,
  videoOutputDrafts,
} from "../../../apps/web/src/backend/videoCapabilities.ts";
import {
  createNode,
  createDocument,
  applyCommand,
  canAddReference,
  type CanvasDocument,
  type CanvasEdge,
} from "../../../apps/web/src/features/providers/model.ts";
import {
  generationDefaults,
  changeGenerationSettings,
} from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import {
  fillConnectedFrames,
  modelFrameCapabilities,
} from "../../../apps/web/src/features/canvas/frameReferences.ts";
import { parseDocument, serializeDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import {
  nodePorts,
  referenceIssue,
  connectedCreationKinds,
} from "../../../apps/web/src/features/canvas/connectionPolicy.ts";
import {
  copySelection,
  pasteFragment,
  stackSelection,
  updateStack,
  unstackSelection,
} from "../../../apps/web/src/features/canvas/operations.ts";
import { projectCanvasStacks } from "../../../apps/web/src/features/media-tools/stackProjection.ts";
import { createHistory, recordChange, undo, redo } from "../../../apps/web/src/features/canvas/history.ts";
import {
  availabilityCardDetails,
  availabilityNotice,
  availabilityRow,
  availabilitySummary,
} from "../../../apps/web/src/features/providers/availabilityPresentation.ts";
import { assistantToolText } from "../../../apps/web/src/features/assistant/assistantToolText.ts";
import { toolTaskError } from "../../../apps/web/src/features/media-tools/toolTaskText.ts";
import { toolReasonText } from "../../../apps/web/src/features/media-tools/toolReasonText.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { availabilityProfile, availabilityReason } from "../../../apps/web/src/backend/availability.ts";
import type { ModelAvailability, OperationAvailability } from "../../../apps/web/src/contracts/generated.ts";

// Video Capabilities
{
  const caps: VideoCapabilities = {
    outputs: [
      { resolution: "540P", durations: [3, 5], width: 960, height: 540 },
      { resolution: "720P", durations: [5, 7], width: 1280, height: 720 },
    ],
    defaultResolution: "720P",
    defaultDuration: 7,
    dimensionStep: 2,
  };
  const config: ModelConfig = {
    id: crypto.randomUUID(),
    kind: "video",
    url: "http://model.test/v1",
    modelId: "custom-video",
    connectionType: "self_hosted",
    protocol: "vllm_omni",
    authMode: "none",
    videoAdapter: "standard",
    videoCapabilities: caps,
    inputRules: {
      profile: "standard-video",
      allowedKinds: ["text", "image"],
      maxImages: 1,
      maxVideos: 0,
      maxAudios: 0,
      videoModes: ["first_frame"],
      outputResolutions: ["540P", "720P"],
      videoCapabilities: caps,
    },
  };
  const settings = {
    ...generationDefaults("video"),
    model: config.modelId,
    modelConfigId: config.id,
    prompt: "山间日出",
    resolution: "720P",
    durationSeconds: 7,
  };

  test("Video Capabilities — custom seconds parse bounded ranges and reject malformed or oversized values", () => {
    // custom seconds parse bounded ranges and reject malformed or oversized values
    {
      assert.deepEqual(parseVideoSeconds("3,5-7，7"), [3, 5, 6, 7]);
      for (const invalid of ["", "0", "61", "3-100000000", "7-4", "2.5", "1e2"])
        assert.throws(() => parseVideoSeconds(invalid));
      assert.deepEqual(
        createVideoCapabilities(videoOutputDrafts(caps), "720P", 7, 2),
        caps,
      );
      assert.throws(
        () => createVideoCapabilities(videoOutputDrafts(caps), "540P", 7, 2),
        /默认/,
      );
    }
    // model and duration changes use capability data including non-contiguous seconds
    {
      assert.deepEqual(backendDurations(config), [3, 5, 7]);
      assert.deepEqual(backendResolutions(settings, config), ["auto", "720P"]);
      assert.deepEqual(
        backendResolutions({ ...settings, durationSeconds: 5 }, config),
        ["auto", "540P", "720P"],
      );
      const selected = serviceVideoSettings(
        { ...settings, durationSeconds: 15 },
        config,
        [],
        true,
      );
      assert.equal(selected.durationSeconds, 7);
      assert.equal(selected.resolution, "720P");
      const shorter = serviceVideoSettings(
        { ...settings, durationSeconds: 3 },
        config,
      );
      assert.equal(shorter.resolution, "auto");
      assert.equal(backendBlocker(settings, [], [config]), null);
      assert.match(
        backendBlocker({ ...settings, resolution: "540P" }, [], [config])!,
        /分辨率/,
      );
      assert.match(
        backendBlocker({ ...settings, durationSeconds: 6 }, [], [config])!,
        /时长/,
      );
    }
    // unknown models advertise no guessed resolution or duration and cannot inherit FastH3 parameters
    {
      const unknown = {
        ...config,
        inputRules: {
          ...config.inputRules,
          videoCapabilities: null,
          outputResolutions: [],
        },
      };
      assert.deepEqual(backendResolutions(settings, unknown), ["auto"]);
      assert.deepEqual(backendDurations(unknown), []);
      assert.equal(serviceVideoSettings(settings, unknown).resolution, "auto");
    }
    // declared durations outside H3 range are available for other adapters
    {
      const extended = {
        ...config,
        inputRules: {
          ...config.inputRules,
          videoCapabilities: {
            ...caps,
            outputs: [{ resolution: "720P", durations: [20, 30] }],
            defaultDuration: 20,
          },
        },
      };
      assert.equal(
        backendBlocker({ ...settings, durationSeconds: 30 }, [], [extended]),
        null,
      );
    }
    // RunningHub accepts a last frame alone with no prompt and keeps text generation explicit
    {
      const model: ModelConfig = {
        ...config, protocol: "runninghub", modelId: "kling-v4.5-preview",
        inputRules: {
          ...config.inputRules, profile: "runninghub", maxImages: 2,
          frameRoles: ["first_frame", "last_frame"], outputResolutions: ["480P", "1080P"],
          videoCapabilities: {
            ...caps, defaultResolution: "1080P", defaultDuration: 5,
            outputs: [{ resolution: "480P", durations: [3, 5, 45] }, { resolution: "1080P", durations: [3, 5, 45] }],
          },
        },
      };
      const frame = createNode("image", undefined, { src: "data:image/png;base64,AA==", assetState: "ready" });
      const video = serviceVideoSettings({ ...settings, prompt: "", durationSeconds: 45 }, model, [], true);
      assert.equal(video.videoMode, "first-last");
      assert.equal(video.resolution, "1080P");
      assert.notEqual(backendBlocker(video, [], [model]), null);
      assert.equal(backendBlocker({ ...video, prompt: "Dawn" }, [], [model]), null);
      assert.notEqual(backendBlocker({ ...video, prompt: "Dawn" }, [frame], [model]), null);
      const last = { ...video, lastFrameNodeId: frame.id };
      assert.equal(backendBlocker(last, [frame], [model]), null);
      assert.notEqual(backendBlocker({ ...last, durationSeconds: 46 }, [frame], [model]), null);
      assert.notEqual(backendBlocker({ ...last, resolution: "720P" }, [frame], [model]), null);
    }
  });

  test("Video Capabilities — OpenRouter accepts dimensionless service video declarations and rejects explicit pixel dimensions", () => {
    // OpenRouter accepts dimensionless service video declarations and rejects explicit pixel dimensions
    {
      const veoCaps: VideoCapabilities = {
        outputs: [
          { resolution: "720P", durations: [4, 6, 8] },
          { resolution: "1080P", durations: [4, 6, 8] },
          { resolution: "4K", durations: [4, 6, 8] },
        ],
        defaultResolution: "auto",
        defaultDuration: 4,
        dimensionStep: 2,
      };
      assert.deepEqual(
        createVideoCapabilities(videoOutputDrafts(veoCaps), "auto", 4, 2, "auto", "openrouter"),
        veoCaps,
      );
      assert.throws(
        () =>
          createVideoCapabilities(
            [{ resolution: "720P", seconds: "4,6,8", width: "1280", height: "720" }],
            "720P",
            4,
            2,
            "auto",
            "openrouter",
          ),
        /像素|pixel/i,
      );
      assert.throws(
        () => createVideoCapabilities(videoOutputDrafts(veoCaps), "auto", 4, 2, "auto", "vllm_omni"),
        /像素|pixel/i,
      );
    }
    // switching from OpenDev MAGI-2 to OpenRouter Muse Video 2 clears referenceMediaUrls and normalizes videoMode
    {
      const muse: ModelConfig = {
        ...config,
        protocol: "openrouter",
        connectionType: "api",
        authMode: "bearer",
        modelId: "meta/muse-video-2",
        inputRules: {
          ...config.inputRules,
          profile: "openrouter-video",
          allowedKinds: ["text", "image", "video", "audio"],
          maxImages: 20,
          maxVideos: 5,
          maxAudios: 5,
          videoModes: ["first_frame", "reference"],
          frameRoles: [],
          outputResolutions: ["720P"],
          videoCapabilities: {
            outputs: [{ resolution: "720P", durations: [4, 5, 6, 7, 8] }],
            defaultResolution: "720P",
            defaultDuration: 5,
            dimensionStep: 2,
          },
        },
      };
      const updated = serviceVideoSettings(
        {
          ...settings,
          videoMode: "first-last",
          referenceMediaUrls: [{ kind: "image", url: "https://example.test/ref.png" }],
        },
        muse,
        [],
        true,
      );
      assert.equal(updated.videoMode, "reference");
      assert.equal(updated.referenceMediaUrls, undefined);
    }
    // reopening an agent-created OpenRouter Muse video normalizes first-last to reference before and after image connection
    {
      const muse: ModelConfig = {
        ...config,
        id: crypto.randomUUID(),
        protocol: "openrouter",
        connectionType: "api",
        authMode: "bearer",
        modelId: "meta/muse-video-2",
        inputRules: {
          ...config.inputRules,
          profile: "openrouter-video",
          allowedKinds: ["text", "image", "video", "audio"],
          maxImages: 20,
          maxVideos: 5,
          maxAudios: 5,
          videoModes: ["first_frame", "reference"],
          frameRoles: [],
          outputResolutions: ["720P"],
          videoCapabilities: {
            outputs: [{ resolution: "720P", durations: [4, 5, 6, 7, 8] }],
            defaultResolution: "720P",
            defaultDuration: 5,
            dimensionStep: 2,
          },
        },
      };
      const veo: ModelConfig = {
        ...muse,
        id: crypto.randomUUID(),
        modelId: "google/veo-3.1",
        inputRules: {
          ...muse.inputRules,
          frameRoles: ["first_frame", "last_frame"],
        },
      };
      const museNode = createNode("video");
      museNode.data.prompt = "Slow camera push-in on a golden lantern";
      museNode.data.settings = {
        ...settings,
        modelConfigId: muse.id,
        videoMode: "first-last",
        frameSlotsInitialized: true,
        resolution: "720P",
        durationSeconds: 5,
      };
      const img = createNode("image");
      img.data.src = "data:image/png;base64,iVBORw0KGgo=";

      const resolved = getNodeGenerationSettings(museNode, [muse, veo]);
      assert.equal(resolved.videoMode, "reference");
      assert.equal(resolved.firstFrameNodeId, undefined);
      assert.equal(backendBlocker(resolved, [img], [muse, veo]), null);

      const connected = fillConnectedFrames(
        museNode.data.settings,
        [img],
        modelFrameCapabilities([muse, veo]),
      );
      assert.equal(connected.videoMode, "reference");
      assert.equal(connected.firstFrameNodeId, undefined);

      const veoNode = createNode("video");
      veoNode.data.settings = {
        ...settings,
        modelConfigId: veo.id,
        videoMode: "first-last",
        frameSlotsInitialized: true,
      };
      const resolvedVeo = getNodeGenerationSettings(veoNode, [muse, veo]);
      assert.equal(resolvedVeo.videoMode, "first-last");
      const connectedVeo = fillConnectedFrames(
        veoNode.data.settings,
        [img],
        modelFrameCapabilities([muse, veo]),
      );
      assert.equal(connectedVeo.videoMode, "first-last");
      assert.equal(connectedVeo.firstFrameNodeId, img.id);
    }
  });

  test("OpenRouter image capabilities expose aspect ratios with auto sizing only and block fixed pixel sizes", () => {
    const openrouterImage: ModelConfig = {
      id: crypto.randomUUID(),
      kind: "image",
      url: "https://openrouter.ai/api/v1",
      modelId: "meta/muse-image-2",
      connectionType: "api",
      protocol: "openrouter",
      authMode: "bearer",
      inputRules: {
        profile: "openrouter-image",
        allowedKinds: ["text", "image"],
        maxImages: 10,
        maxVideos: 0,
        maxAudios: 0,
        videoModes: [],
        imageOutputs: [
          { aspectRatio: "1:1", size: "auto" },
          { aspectRatio: "16:9", size: "auto" },
          { aspectRatio: "9:16", size: "auto" },
        ],
      },
    };
    const selected = serviceGenerationSettings(
      {
        ...generationDefaults("image"),
        prompt: "A lantern in rain",
        modelConfigId: openrouterImage.id,
        aspectRatio: "16:9",
        resolution: "1344x768",
      },
      openrouterImage,
      [],
      true,
    );
    assert.equal(selected.aspectRatio, "16:9");
    assert.equal(selected.resolution, "auto");
    assert.deepEqual(backendAspectRatios(selected, openrouterImage), ["auto", "1:1", "16:9", "9:16"]);
    assert.deepEqual(backendResolutions(selected, openrouterImage), ["auto"]);
    assert.deepEqual(backendResolutions({ ...selected, aspectRatio: "auto" }, openrouterImage), ["auto"]);
    assert.equal(backendBlocker(selected, [], [openrouterImage]), null);
    assert.notEqual(backendBlocker({ ...selected, resolution: "1344x768" }, [], [openrouterImage]), null);
    assert.notEqual(backendBlocker({ ...selected, resolution: "2K" }, [], [openrouterImage]), null);
  });
}

// Video Resolution
{
  const config: ModelConfig = {
    id: crypto.randomUUID(),
    kind: "video",
    modelId: "FastH3-Omni-3090",
    url: "http://model.test/v1",
    connectionType: "self_hosted",
    protocol: "vllm_omni",
    authMode: "bearer",
    inputRules: {
      profile: "fasth3-omni",
      allowedKinds: ["text", "image", "video", "audio"],
      maxImages: 9,
      maxVideos: 3,
      maxAudios: 3,
      videoModes: ["reference"],
      outputResolutions: ["480P", "768P"],
    },
  };
  const settings = {
    ...generationDefaults("video"),
    model: config.modelId,
    modelConfigId: config.id,
    resolution: "768P",
    prompt: "山间日出",
  };

  test("Video Resolution — self-hosted resolution choices come from capabilities and block unsupported outputs", () => {
    // self-hosted resolution choices come from capabilities and block unsupported outputs
    {
      assert.deepEqual(backendResolutions(settings, config), [
        "auto",
        "480P",
        "768P",
      ]);
      const photo = createNode(
        "image",
        { x: 0, y: 0 },
        { src: "data:image/png;base64,AA==", assetState: "ready" },
      );
      assert.equal(backendBlocker(settings, [photo], [config]), null);
      assert.match(
        backendBlocker({ ...settings, resolution: "4K" }, [], [config])!,
        /分辨率/,
      );
      assert.deepEqual(backendResolutions(settings, undefined), ["auto"]);
      assert.deepEqual(
        backendResolutions({ ...settings, videoMode: "continuation" }, config),
        ["auto"],
      );
    }
    // model selection and persisted canvases retain an explicit service resolution
    {
      const selected = changeGenerationSettings(generationDefaults("video"), {
        model: config.modelId,
        modelConfigId: config.id,
        resolution: "768P",
      });
      assert.equal(selected.resolution, "768P");
      const document = createDocument();
      const node = createNode("video", { x: 0, y: 0 }, { settings: selected });
      document.nodes.push(node);
      const saved = serializeDocument(document);
      if (!saved.ok) throw new Error(saved.error.message);
      const restored = parseDocument(saved.value);
      if (!restored.ok) throw new Error(restored.error.message);
      assert.equal(
        restored.value.nodes.find((item) => item.id === node.id)!.data.settings!
          .resolution,
        "768P",
      );
    }
    // image reference restrictions narrow Seedance choices
    {
      const seedance: ModelConfig = {
        ...config,
        protocol: "volcengine",
        inputRules: {
          ...config.inputRules,
          profile: "seedance-2.0",
          outputResolutions: ["480P", "720P", "1080P", "4K"],
          referenceImageResolutions: ["480P", "720P", "4K"],
        },
      };
      const photo = createNode(
        "image",
        { x: 0, y: 0 },
        { src: "data:image/png;base64,AA==", assetState: "ready" },
      );
      assert.deepEqual(backendResolutions(settings, seedance, [photo]), [
        "auto",
        "480P",
        "720P",
        "4K",
      ]);
      assert.deepEqual(backendResolutions(settings, seedance), [
        "auto",
        "480P",
        "720P",
        "1080P",
        "4K",
      ]);
    }
    // Seedance 2.0 mini offers its 480P/720P ladder and 4–15 second durations
    {
      const mini: ModelConfig = {
        ...config,
        modelId: "doubao-seedance-2.0-mini",
        protocol: "volcengine",
        inputRules: {
          ...config.inputRules,
          profile: "seedance-2.0",
          outputResolutions: ["480P", "720P"],
          referenceImageResolutions: ["480P", "720P"],
          videoModes: ["first_frame", "reference"],
          videoCapabilities: {
            outputs: ["480P", "720P"].map((resolution) => ({
              resolution,
              durations: Array.from({ length: 12 }, (_, index) => index + 4),
            })),
            defaultResolution: "auto",
            defaultDuration: 5,
            dimensionStep: 2,
          },
        },
      };
      assert.deepEqual(backendResolutions(settings, mini), ["auto", "480P", "720P"]);
      assert.deepEqual(backendDurations(mini), [
        4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15,
      ]);
      // A node left on an older model's 16 seconds has to land on the model's own
      // default, otherwise the duration trigger would open on an unsupported value.
      assert.equal(
        serviceVideoSettings(
          { ...settings, model: mini.modelId, modelConfigId: mini.id, durationSeconds: 16 },
          mini,
          [],
          true,
        ).durationSeconds,
        5,
      );
    }
  });
}

// Canvas Capabilities
{
  test("Canvas Capabilities — createDocument / applyCommand", () => {
    // interactive reference policy enforces ports and source capabilities while allowing cycles
    {
      const kinds = [
        "image",
        "video",
        "text",
        "stack",
        "timeline",
        "tool",
        "external",
      ] as const;
      const nodes = kinds.map((kind) =>
        createNode(kind, undefined, {
          src: `data:${kind}/fixture`,
          text: kind === "text" ? "saved text" : undefined,
        }),
      );
      const [image, video, text, stack, timeline, tool, external] = nodes;
      let doc: CanvasDocument = { ...createDocument(), nodes };
      assert.deepEqual(nodePorts("timeline"), { source: false, target: true });
      assert.deepEqual(nodePorts("subject"), { source: true, target: true });
      assert.deepEqual(nodePorts("tool"), { source: true, target: false });
      assert.deepEqual(nodePorts("stack"), { source: false, target: false });
      for (const [a, b] of [
        [image, stack],
        [stack, image],
        [timeline, video],
        [image, tool],
        [external, image],
        [video, image],
      ]) {
        const next = applyCommand(doc, {
          type: "add-edge",
          edge: { id: crypto.randomUUID(), source: a!.id, target: b!.id },
        });
        assert.equal(next, doc);
      }
      doc = applyCommand(doc, {
        type: "add-edge",
        edge: { id: "ab", source: image!.id, target: text!.id },
      });
      assert.equal(doc.edges.length, 1);
      assert.equal(referenceIssue(doc, text!.id, image!.id), null);
      assert.equal(canAddReference(doc, image!.id, video!.id), true);
    }
    // reference capacity counts inputs but never charges provenance against the target
    {
      const sources = Array.from({ length: 8 }, () =>
          createNode("image", undefined, { src: "data:image/fixture" }),
        ),
        target = createNode("audio");
      let doc: CanvasDocument = {
        ...createDocument(),
        nodes: [...sources, target],
      };
      for (const source of sources.slice(0, 7))
        doc = applyCommand(doc, {
          type: "add-edge",
          edge: { id: crypto.randomUUID(), source: source.id, target: target.id },
        });
      assert.equal(doc.edges.length, 7);
      assert.equal(
        referenceIssue(doc, sources[7]!.id, target.id),
        "capacity_exceeded",
      );
      doc = {
        ...doc,
        edges: doc.edges.map((edge) => ({ ...edge, intent: "post_edit_result" })),
      };
      assert.equal(canAddReference(doc, sources[7]!.id, target.id), true);
    }
    // connected creation menu and frame disconnection consume only generation-input relationships
    {
      const image = createNode("image"),
        video = createNode("video"),
        audio = createNode("audio");
      let doc: CanvasDocument = {
        ...createDocument(),
        nodes: [image, video, audio],
      };
      assert.deepEqual(
        connectedCreationKinds(doc, audio.id, "target", [
          "image",
          "text",
          "tool",
          "video",
        ]),
        [], // Creating an empty upstream node cannot manufacture a usable reference.
      );
      video.data.settings = {
        ...doc.settings,
        mode: "video",
        firstFrameNodeId: image.id,
      };
      doc = {
        ...doc,
        edges: [
          { id: "input", source: image.id, target: video.id },
          {
            id: "result",
            source: image.id,
            target: video.id,
            intent: "post_edit_result",
          },
        ],
      };
      const disconnected = applyCommand(doc, {
        type: "remove-edges",
        ids: ["input"],
      });
      assert.equal(
        disconnected.nodes[1]!.data.settings!.firstFrameNodeId,
        undefined,
      );
      assert.equal(disconnected.edges[0]!.id, "result");
      const removedResult = applyCommand(doc, {
        type: "remove-edges",
        ids: ["result"],
      });
      assert.equal(
        removedResult.nodes[1]!.data.settings!.firstFrameNodeId,
        image.id,
      );
      assert.equal(parseDocument({ ...doc, edges: [doc.edges[1]] }).ok, false);
    }
    // result provenance supports external and cross-media origins, survives JSON, and stays distinct from references
    {
      const external = createNode("external"),
        audio = createNode("audio"),
        image = createNode("image");
      let doc: CanvasDocument = {
        ...createDocument(),
        nodes: [external, audio, image],
      };
      for (const origin of [external, audio])
        doc = applyCommand(doc, {
          type: "add-edge",
          edge: {
            id: crypto.randomUUID(),
            source: origin.id,
            target: image.id,
            intent: "post_edit_result",
          },
        });
      assert.equal(doc.edges.length, 2);
      assert.equal(canAddReference(doc, external.id, image.id), false);
      const encoded = serializeDocument(doc);
      assert.equal(encoded.ok, true);
      if (encoded.ok) {
        const parsed = parseDocument(encoded.value);
        assert.equal(parsed.ok, true);
        if (parsed.ok) assert.deepEqual(parsed.value.edges, doc.edges);
      }
      assert.equal(
        parseDocument({ ...doc, edges: [{ ...doc.edges[0], intent: "invented" }] })
          .ok,
        false,
      );
    }
  });

  function stackedFixture() {
    const a = createNode("image", { x: 0, y: 0 }),
      b = createNode("image", { x: 400, y: 0 }),
      c = createNode("video", { x: 900, y: 0 });
    const edges: CanvasEdge[] = [
      { id: "inside", source: a.id, target: b.id },
      { id: "outside", source: b.id, target: c.id },
      {
        id: "provenance",
        source: c.id,
        target: a.id,
        intent: "post_edit_result",
      },
    ];
    const original = { ...createDocument(), nodes: [a, b, c], edges };
    const doc = stackSelection(original, [a.id, b.id]);
    return { a, b, c, doc, stack: doc.nodes.at(-1)! };
  }

  test("Canvas Capabilities — stackedFixture / projectCanvasStacks", () => {
    // stack projection hides members/internal edges and redirects external edges without touching durable identity
    {
      const { a, b, c, doc, stack } = stackedFixture();
      const snapshot = structuredClone(doc),
        projected = projectCanvasStacks(doc.nodes, doc.edges);
      assert.deepEqual(doc, snapshot);
      for (const id of [a.id, b.id]) {
        const n = projected.nodes.find((n) => n.id === id)!;
        assert.equal("hidden" in n && n.hidden, true);
        assert.equal("selectable" in n && n.selectable, false);
      }
      assert.equal(projected.edges[0]!.hidden, true);
      assert.equal(projected.edges[1]!.source, stack.id);
      assert.equal(projected.edges[1]!.target, c.id);
      assert.equal(projected.edges[2]!.target, stack.id);
      assert.equal(projected.edges[2]!.intent, "post_edit_result");
      assert.equal(projected.ownerByNodeId.get(a.id), stack.id);
      const hidden = projectCanvasStacks(
        doc.nodes,
        doc.edges.map((e) => ({ ...e, hidden: true })),
      );
      assert.ok(hidden.edges.every((e) => e.hidden));
    }
    // removing one of two stack members dissolves only wrapper and preserves content/links with undo
    {
      const { a, b, doc, stack } = stackedFixture();
      stack.position = { x: 1800, y: 1200 };
      const released = updateStack(doc, stack.id, {
        nodeIds: [b.id],
        activeIndex: 0,
      });
      assert.equal(
        released.nodes.some((n) => n.id === stack.id),
        false,
      );
      assert.equal(released.nodes.find((n) => n.id === a.id)!.data, a.data);
      assert.deepEqual(released.edges, doc.edges);
      assert.equal(released.nodes.find((n) => n.id === a.id)!.position.x, 1800);
      assert.equal(
        projectCanvasStacks(released.nodes, released.edges).ownerByNodeId.size,
        0,
      );
      const history = recordChange(createHistory(doc), released);
      assert.deepEqual(undo(history).present, doc);
    }
    // unstack preserves locked member coordinates and copy remaps membership and provenance
    {
      const { a, b, doc, stack } = stackedFixture();
      a.locked = true;
      const released = unstackSelection(doc, [stack.id]);
      assert.equal(
        released.nodes.find((n) => n.id === a.id),
        a,
      );
      const pasted = pasteFragment(doc, copySelection(doc, [stack.id]));
      const newStack = pasted.document.nodes.find(
        (n) => pasted.ids.includes(n.id) && n.type === "stack",
      )!;
      assert.ok(
        newStack.data.stack!.nodeIds.every(
          (id) => pasted.ids.includes(id) && id !== a.id && id !== b.id,
        ),
      );
      assert.equal(
        projectCanvasStacks(pasted.document.nodes, pasted.document.edges)
          .ownerByNodeId.size,
        4,
      );
    }
  });
}

// Capability Presentation
{
  const operation = (
    profile: string,
    reasonCode = "supported",
  ): OperationAvailability => ({
    operation: "image_edit",
    profile,
    path: "/v1/images/edits",
    method: "POST",
    output: "image",
    status: reasonCode === "supported" ? "available" : "unknown",
    reasonCode,
    checkedAt: null,
    expiresAt: null,
    inputDetails: [],
  });
  const availability = (
    operations: OperationAvailability[],
  ): ModelAvailability => ({
    configId: "one",
    modelId: "served",
    identity: "one",
    autoCheck: false,
    status: "unknown",
    reasonCode: "mixed_operations",
    checkedAt: null,
    expiresAt: null,
    revision: "test",
    operations,
  });

  test("Capability Presentation — setActiveLocale", () => {
    // transcription has its own request label in both languages
    {
      setActiveLocale("zh-CN");
      assert.equal(availabilityProfile("audio_to_text"), "语音转录");
      setActiveLocale("en-US");
      assert.equal(availabilityProfile("audio_to_text"), "Speech transcription");
    }
    // normal cards have no aggregate summary; shared expiry is presented once
    {
      setActiveLocale("en-US");
      assert.equal(
        availabilityNotice(availability([operation("text_to_image")])),
        null,
      );
      const stale = operation("image_to_image", "observation_expired");
      const notice = availabilityNotice(
        availability([stale, { ...stale, profile: "images_to_image" }]),
      );
      assert.equal(notice, "observation_expired");
      assert.deepEqual(availabilityRow(stale, notice), {
        status: "unknown",
        muted: true,
        text: "—",
      });
      assert.equal(
        availabilityRow(operation("image_to_image", "input_count_unknown"), null)
          .text,
        "Image count not confirmed",
      );
    }
    // a shared failed check covers secondary unknown projections
    {
      for (const reason of [
        "not_checked",
        "connection_failed",
        "authentication_failed",
        "protocol_unavailable",
        "query_failed",
        "observation_expired",
      ]) {
        const multi = operation("images_to_image", "input_count_unknown");
        const value = {
          ...availability([
            operation("text_to_image", reason),
            operation("image_to_image", reason),
            multi,
          ]),
          reasonCode: reason,
        };
        const notice = availabilityNotice(value);
        assert.equal(notice, reason);
        assert.deepEqual(availabilityRow(multi, notice), {
          status: "unknown",
          muted: true,
          text: "—",
        });
      }
      for (const [locale, expected] of [
        [
          "zh-CN",
          [
            "检查结果已过期，请刷新",
            "无法连接服务，请检查地址",
            "认证失败，请检查密钥",
            "不支持",
            "待确认",
          ],
        ],
        [
          "en-US",
          [
            "Results expired. Refresh to check again.",
            "Cannot connect. Check the service URL.",
            "Authentication failed. Check the API key.",
            "Not supported",
            "Unknown",
          ],
        ],
      ] as const) {
        setActiveLocale(locale);
        assert.deepEqual(
          [
            "observation_expired",
            "connection_failed",
            "authentication_failed",
            "profile_unsupported",
            "mixed_operations",
          ].map(availabilityReason),
          expected,
        );
      }
    }
    // a failed query keeps its reason instead of expiring with the retry window
    {
      setActiveLocale("en-US");
      const now = Date.now();
      const failed = {
        ...operation("text_to_image", "protocol_unavailable"),
        checkedAt: now - 10_000,
        expiresAt: now - 8_000,
      };
      assert.equal(
        availabilitySummary(availability([failed])),
        availabilityReason("protocol_unavailable"),
      );

      const expired = {
        ...operation("text_to_image"),
        checkedAt: now - 60_000,
        expiresAt: now - 30_000,
      };
      assert.equal(
        availabilitySummary(availability([expired])),
        availabilityReason("observation_expired"),
      );
    }
    // shared input requirements appear once, differing route limits keep their scope
    {
      const detail = {
        name: "image",
        source: "service" as const,
        support: "supported" as const,
        minCount: 1,
        maxCount: 3,
        min: null,
        max: null,
        multipleOf: null,
        values: null,
      };
      const first = {
        ...operation("image_to_image"),
        inputDetails: [detail, { ...detail, name: "private_unknown_field" }],
      };
      const second = { ...operation("images_to_image"), inputDetails: [detail] };
      assert.equal(availabilityCardDetails([first, second]).length, 1);
      assert.equal(availabilityCardDetails([first, second])[0].scope, undefined);
      assert.equal(
        availabilityCardDetails([
          first,
          { ...second, inputDetails: [{ ...detail, maxCount: 4 }] },
        ]).length,
        2,
      );
      assert.match(
        availabilityCardDetails([
          first,
          { ...second, inputDetails: [{ ...detail, maxCount: 4 }] },
        ])[0].scope!,
        /Single-image/,
      );
      setActiveLocale("zh-CN");
      assert.equal(availabilityCardDetails([first])[0].label, "图片");
      assert.equal(availabilityCardDetails([first])[0].source, "服务声明");
    }
  });

  test("tools and assistant retain concrete capability and selection failures in either language", () => {
    const cases = [
      ["该模型不支持文字回复。", "This model does not support text replies."],
      ["服务未开放图片编辑。", "The service has not enabled image editing."],
      ["最多支持 2 张图片，当前为 3 张。", "Up to 2 images; 3 added."],
      ["该工具需要 2 张来源图片。", "This tool requires 2 source images."],
      [
        "图片宽度不符合服务要求。",
        "Image width does not meet the service requirements.",
      ],
      [
        "选区与图片的尺寸不一致。",
        "The selection and image dimensions must match.",
      ],
      ["请提供图片或音频。", "Provide images or audio."],
      [
        "首帧图片输入数量不足：至少需要 2，当前请求提供 1。",
        "Not enough inputs (a first-frame image): at least 2 required; this request provides 1.",
      ],
      [
        "图片输入数量不足：至少需要 2，当前请求提供 0。",
        "Not enough inputs (images): at least 2 required; this request provides 0.",
      ],
      [
        "该模型不支持首帧图片输入。",
        "This model does not accept a first-frame image.",
      ],
      [
        "该模型不支持参考视频输入。",
        "This model does not accept a reference video.",
      ],
      [
        "该模型不支持编辑源视频输入。",
        "This model does not accept a source video for editing.",
      ],
      [
        "该模型不支持视频编辑蒙版输入。",
        "This model does not accept a video editing mask.",
      ],
      [
        "该模型不支持音频编辑蒙版输入。",
        "This model does not accept an audio editing mask.",
      ],
      [
        "视频生成模式不符合服务要求。",
        "Video task mode does not meet the service requirements.",
      ],
    ];
    for (const [zh, en] of cases) {
      setActiveLocale("en-US");
      assert.equal(
        assistantToolText(zh, undefined, "capability_unavailable"),
        en,
      );
      assert.equal(toolReasonText(zh), en);
      assert.equal(toolTaskError(zh), en);
      setActiveLocale("zh-CN");
      assert.equal(
        assistantToolText(zh, undefined, "capability_unavailable"),
        zh,
      );
      assert.equal(toolTaskError(zh), zh);
    }
  });
}
