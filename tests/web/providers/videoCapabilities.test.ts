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
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import {
  fillConnectedFrames,
  modelFrameCapabilities,
} from "../../../apps/web/src/features/canvas/frameReferences.ts";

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

test("custom seconds parse bounded ranges and reject malformed or oversized values", () => {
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
});

test("model and duration changes use capability data including non-contiguous seconds", () => {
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
});

test("unknown models advertise no guessed resolution or duration and cannot inherit FastH3 parameters", () => {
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
});

test("declared durations outside H3 range are available for other adapters", () => {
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
});

test("RunningHub accepts a last frame alone with no prompt and keeps text generation explicit", () => {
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
});

test("OpenRouter accepts dimensionless service video declarations and rejects explicit pixel dimensions", () => {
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
});

test("switching from OpenDev MAGI-2 to OpenRouter Muse Video 2 clears referenceMediaUrls and normalizes videoMode", () => {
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
});

test("reopening an agent-created OpenRouter Muse video normalizes first-last to reference before and after image connection", () => {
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
