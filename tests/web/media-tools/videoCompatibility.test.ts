import assert from "node:assert/strict";
import test from "node:test";
import { describe, it } from "node:test";
import type { Asset } from "../../../apps/web/src/contracts/generated.ts";
import { inspectVideoPlaybackCompatibility } from "../../../apps/web/src/features/providers/videoCompatibility.ts";
import {
  clampSeekTime,
  formatMediaTime,
  videoFullscreenAction,
} from "../../../apps/web/src/features/canvas/mediaPlayback.ts";
import {
  videoOrigins,
  videoSelection,
  resolveComposite,
} from "../../../apps/web/src/features/media-tools/videoSelection.ts";
import { createNode } from "../../../apps/web/src/features/providers/model.ts";
import type { GenerationJob } from "../../../apps/web/src/features/canvas/generationHistory.ts";
import {
  captureVideoEndpoint,
  captureVideoFrame,
  extractVideoAudio,
  fitVideoTimeRange,
  initialVideoActionParameters,
  videoActionInputError,
} from "../../../apps/web/src/features/media-tools/videoActionRuntime.ts";
import {
  createCanvasToolTask,
  parseCanvasToolTaskValue,
} from "../../../apps/web/src/features/media-tools/toolCatalog.ts";
import { encodePcmWav } from "../../../apps/web/src/features/media-tools/localAudio.ts";
import {
  mediaBlobDataUrl,
  recordLocalVideoRange,
} from "../../../apps/web/src/features/media-tools/localMediaRuntime.ts";
import {
  centeredVideoCrop,
  fitVideoCrop,
  validateVideoCrop,
} from "../../../apps/web/src/features/media-tools/videoCrop.ts";

// Video Compatibility
function makeVideoAsset(
  overrides: Partial<Asset["metadata"]> & { name?: string } = {},
): Asset {
  const { name = "clip.mkv", ...meta } = overrides;
  return {
    id: "00000000-0000-4000-8000-000000000001",
    projectId: "00000000-0000-4000-8000-000000000002",
    revision: 1,
    kind: "video",
    name,
    fingerprint: "sha256:" + "a".repeat(64),
    path: "assets/00000000-0000-4000-8000-000000000001",
    metadata: {
      mimeType: "video/x-matroska",
      size: 1024,
      width: 1920,
      height: 1080,
      durationSeconds: 10,
      frameRate: 24,
      hasAudio: true,
      sampleRate: null,
      channels: null,
      videoCodec: "hevc",
      audioCodecs: ["ac3", "ac3"],
      ...meta,
    },
    provenance: {
      source: "upload",
      jobId: null,
      toolTaskId: null,
      sourceItemId: null,
      editorDocumentId: null,
      editorRevision: null,
      sources: [],
      inputFingerprint: null,
      agentRunId: null,
      agentRuntime: null,
      modelSnapshot: null,
      prompt: null,
      importedFrom: null,
    },
  };
}

describe("inspectVideoPlaybackCompatibility", () => {
  it("flags MKV with AC-3 audio tracks and deduplicates codec labels", () => {
    const issue = inspectVideoPlaybackCompatibility(makeVideoAsset());
    assert.deepEqual(issue, {
      reason: "unsupportedAudio",
      audioCodecs: ["AC-3"],
    });
  });

  it("flags MP4 with DTS audio tracks too", () => {
    const issue = inspectVideoPlaybackCompatibility(
      makeVideoAsset({
        name: "movie.mp4",
        mimeType: "video/mp4",
        audioCodecs: ["dts"],
      }),
    );
    assert.deepEqual(issue, {
      reason: "unsupportedAudio",
      audioCodecs: ["DTS"],
    });
  });

  it("returns null for MKV with browser-compatible AAC or Opus audio", () => {
    assert.equal(
      inspectVideoPlaybackCompatibility(makeVideoAsset({ audioCodecs: ["aac"] })),
      null,
    );
    assert.equal(
      inspectVideoPlaybackCompatibility(makeVideoAsset({ audioCodecs: ["opus"] })),
      null,
    );
  });

  it("gives a legacy MKV tip when audioCodecs is absent on older projects", () => {
    const issue = inspectVideoPlaybackCompatibility(
      makeVideoAsset({ audioCodecs: null, hasAudio: true }),
    );
    assert.deepEqual(issue, {
      reason: "mkvUnverifiedAudio",
      audioCodecs: [],
    });
  });

  it("flags playbackError when the browser video element fails to decode", () => {
    const issue = inspectVideoPlaybackCompatibility(
      makeVideoAsset({
        name: "clip.mp4",
        mimeType: "video/mp4",
        audioCodecs: ["aac"],
      }),
      { playbackError: true },
    );
    assert.deepEqual(issue, {
      reason: "playbackError",
      audioCodecs: [],
    });
  });
});

// Video Preview
test("Video Preview — formatMediaTime pads minutes and seconds", () => {
  // formatMediaTime pads minutes and seconds
  {
    assert.equal(formatMediaTime(0), "00:00");
    assert.equal(formatMediaTime(2), "00:02");
    assert.equal(formatMediaTime(4), "00:04");
    assert.equal(formatMediaTime(59), "00:59");
    assert.equal(formatMediaTime(60), "01:00");
    assert.equal(formatMediaTime(125), "02:05");
  }
  // formatMediaTime keeps the hour only when it is needed
  {
    assert.equal(formatMediaTime(3599), "59:59");
    assert.equal(formatMediaTime(3600), "1:00:00");
    assert.equal(formatMediaTime(3725), "1:02:05");
  }
  // formatMediaTime tolerates unknown media durations
  {
    assert.equal(formatMediaTime(Number.NaN), "00:00");
    assert.equal(formatMediaTime(Number.POSITIVE_INFINITY), "00:00");
    assert.equal(formatMediaTime(-3), "00:00");
  }
  // formatMediaTime floors fractional seconds instead of rounding
  {
    assert.equal(formatMediaTime(1.99), "00:01");
    assert.equal(formatMediaTime(0.4), "00:00");
  }
  // clampSeekTime keeps a request inside the media range
  {
    assert.equal(clampSeekTime(2.5, 4), 2.5);
    assert.equal(clampSeekTime(-1, 4), 0);
    assert.equal(clampSeekTime(10, 4), 4);
    assert.equal(clampSeekTime(0, 4), 0);
    assert.equal(clampSeekTime(4, 4), 4);
  }
});

test("Video Preview — clampSeekTime refuses to seek when the duration is unknown", () => {
  // clampSeekTime refuses to seek when the duration is unknown
  {
    assert.equal(clampSeekTime(3, 0), 0);
    assert.equal(clampSeekTime(3, Number.NaN), 0);
    assert.equal(clampSeekTime(3, Number.POSITIVE_INFINITY), 0);
    // Not-yet-loaded metadata reports NaN for the duration.
    assert.equal(clampSeekTime(Number.NaN, 4), 0);
  }
  // clampSeekTime accepts the boundaries produced by a ratio multiply
  {
    const duration = 4;
    assert.equal(clampSeekTime(0 * duration, duration), 0);
    assert.equal(clampSeekTime(1 * duration, duration), 4);
    // A pointer slightly outside the track must not overshoot.
    assert.equal(clampSeekTime(1.2 * duration, duration), 4);
    assert.equal(clampSeekTime(-0.2 * duration, duration), 0);
  }
  // fullscreen exits the active element after captions toggle off
  {
    const frame = {} as HTMLElement;
    const video = {} as HTMLElement;
    assert.deepEqual(videoFullscreenAction(null, frame, video, true), {
      target: frame,
      exit: false,
    });
    assert.deepEqual(videoFullscreenAction(frame, frame, video, false), {
      target: null,
      exit: true,
    });
    assert.deepEqual(videoFullscreenAction(video, frame, video, false), {
      target: null,
      exit: true,
    });
    assert.deepEqual(videoFullscreenAction({} as HTMLElement, frame, video, false), {
      target: video,
      exit: false,
    });
  }
});

// Video Action Runtime
test("Video Action Runtime — range gestures clamp to the real duration and retain a positive selection", async () => {
  // range gestures clamp to the real duration and retain a positive selection
  {
    assert.deepEqual(fitVideoTimeRange({ start: -4, end: 15 }, 10), {
      start: 0,
      end: 10,
    });
    assert.deepEqual(fitVideoTimeRange({ start: 2, end: 8 }, 10), {
      start: 2,
      end: 8,
    });
    assert.deepEqual(fitVideoTimeRange({ start: NaN, end: Infinity }, 10), {
      start: 0,
      end: 10,
    });
    assert.deepEqual(fitVideoTimeRange({ start: 2, end: 8 }, 0), {
      start: 0,
      end: 0,
    });
    const short = fitVideoTimeRange({ start: 2, end: 0 }, 0.005);
    assert.equal(short.start, 0);
    assert.equal(short.end, 0.005);
    const clipped = fitVideoTimeRange({ start: 12, end: 9 }, 10);
    assert.equal(clipped.start, 9.99);
    assert.equal(clipped.end, 10);
  }
  // dedicated video settings survive the shared task persistence boundary
  {
    for (const tool of [
      "video-upscale",
      "video-depth-capture",
      "video-structure-reference",
      "video-blockout",
      "video-frame-interpolation",
      "video-matting",
      "audio-separation",
    ] as const) {
      const task = createCanvasToolTask(
        tool,
        ["source-video"],
        initialVideoActionParameters(tool),
      );
      const restored = parseCanvasToolTaskValue(JSON.parse(JSON.stringify(task)));
      assert.deepEqual(restored, task);
      assert.equal(
        videoActionInputError(tool, restored.parameters, 6, { start: 0, end: 6 }),
        undefined,
      );
    }
    const reshoot = createCanvasToolTask(
      "video-partial-reshoot",
      ["source-video"],
      { prompt: "在所选片段中增加雨滴", startMs: 1250, endMs: 3500 },
    );
    assert.deepEqual(
      parseCanvasToolTaskValue(reshoot).parameters,
      reshoot.parameters,
    );
    const crop = createCanvasToolTask(
      "video-crop",
      ["source-video"],
      { aspectRatio: "16:9" },
      {
        sourceNodeId: "source-video",
        width: 1920,
        height: 1080,
        boxes: [{ x: 160, y: 90, width: 1600, height: 900 }],
      },
    );
    assert.deepEqual(parseCanvasToolTaskValue(crop), crop);
  }
  // AI video controls reject incomplete descriptions, invalid restored choices and unsupported duration
  {
    const range = { start: 1, end: 3 };
    assert.match(
      videoActionInputError("video-partial-reshoot", { prompt: "" }, 6, range)!,
      /填写/,
    );
    assert.match(
      videoActionInputError("video-partial-reshoot", { prompt: "change" }, 6, {
        start: 5,
        end: 8,
      })!,
      /范围/,
    );
    assert.equal(
      videoActionInputError(
        "video-partial-reshoot",
        { prompt: "change" },
        6,
        range,
      ),
      undefined,
    );
    assert.match(
      videoActionInputError("video-edit", { prompt: "change" }, 3.9, range)!,
      /4–30/,
    );
    assert.match(
      videoActionInputError("video-edit", { prompt: "change" }, 30.1, range)!,
      /4–30/,
    );
    assert.match(
      videoActionInputError(
        "video-depth-capture",
        { resolution: "720P" },
        31,
        range,
      )!,
      /30/,
    );
    assert.match(
      videoActionInputError(
        "video-structure-reference",
        { resolution: "720P" },
        31,
        range,
      )!,
      /结构参考.*30/,
    );
    assert.match(
      videoActionInputError(
        "video-structure-reference",
        { resolution: "1080P" },
        6,
        range,
      )!,
      /选项/,
    );
    assert.match(
      videoActionInputError("video-blockout", {}, 31, range)!,
      /视频脱模.*30/,
    );
    assert.match(
      videoActionInputError("video-frame-interpolation", { fps: 48 }, 6, range)!,
      /选项/,
    );
    assert.match(
      videoActionInputError(
        "audio-separation",
        { mode: "description", description: "  " },
        6,
        range,
      )!,
      /描述/,
    );
    assert.equal(
      videoActionInputError(
        "audio-separation",
        { mode: "description", description: "脚步声" },
        6,
        range,
      ),
      undefined,
    );
    assert.match(
      videoActionInputError(
        "video-subtitle-erasure",
        { confirmed: false },
        6,
        range,
      )!,
      /确认/,
    );
  }
  // frame capture rejects pending seeks and retains original pixels and position
  {
    const video = {
      seeking: true,
      readyState: 2,
      videoWidth: 1920,
      videoHeight: 1080,
      currentTime: 1.25,
    } as HTMLVideoElement;
    assert.throws(() => captureVideoFrame(video, "source"), /解码/);
    const descriptor = Object.getOwnPropertyDescriptor(globalThis, "document");
    const draws: unknown[][] = [];
    const canvas = {
      width: 0,
      height: 0,
      getContext: () => ({ drawImage: (...args: unknown[]) => draws.push(args) }),
      toDataURL: (type: string) => `data:${type};base64,cGl4ZWxz`,
    };
    Object.defineProperty(globalThis, "document", {
      configurable: true,
      value: { createElement: () => canvas },
    });
    try {
      Object.assign(video, { seeking: false });
      const output = captureVideoFrame(video, "source");
      assert.deepEqual(draws, [[video, 0, 0]]);
      assert.equal(canvas.width, 1920);
      assert.equal(canvas.height, 1080);
      assert.equal(output.title, "source · 1.25s");
      assert.equal(output.mimeType, "image/png");
      assert.deepEqual(output.media, { width: 1920, height: 1080 });
    } finally {
      if (descriptor) Object.defineProperty(globalThis, "document", descriptor);
      else Reflect.deleteProperty(globalThis, "document");
    }
  }
  // cancelled endpoint extraction performs no decode or network access
  {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      captureVideoEndpoint(
        "/never-read.mp4",
        "source",
        "last",
        controller.signal,
      ),
      { name: "AbortError" },
    );
  }
});

test("Video Action Runtime — extractVideoAudio", async () => {
  // audio extraction releases its decoder and returns no result after cancellation during decoding
  {
    const fetchBefore = globalThis.fetch;
    const audioBefore = Object.getOwnPropertyDescriptor(
      globalThis,
      "AudioContext",
    );
    const controller = new AbortController();
    let closed = 0;
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]));
    class Context {
      async decodeAudioData() {
        controller.abort();
        return {
          numberOfChannels: 1,
          sampleRate: 8,
          getChannelData: () => new Float32Array(8),
        };
      }
      async close() {
        closed++;
      }
    }
    Object.defineProperty(globalThis, "AudioContext", {
      configurable: true,
      value: Context,
    });
    try {
      await assert.rejects(
        extractVideoAudio(
          "/source.mp4",
          "source",
          { start: 0, end: 1 },
          controller.signal,
        ),
        { name: "AbortError" },
      );
      assert.equal(closed, 1);
    } finally {
      globalThis.fetch = fetchBefore;
      if (audioBefore)
        Object.defineProperty(globalThis, "AudioContext", audioBefore);
      else Reflect.deleteProperty(globalThis, "AudioContext");
    }
  }
  // quick audio extraction uses the decoded sample count when no range was supplied
  {
    const fetchBefore = globalThis.fetch;
    const audioBefore = Object.getOwnPropertyDescriptor(
      globalThis,
      "AudioContext",
    );
    const readerBefore = Object.getOwnPropertyDescriptor(
      globalThis,
      "FileReader",
    );
    let closed = 0;
    globalThis.fetch = async () => new Response(new Uint8Array([1, 2, 3]));
    class Context {
      async decodeAudioData() {
        return {
          numberOfChannels: 1,
          sampleRate: 8,
          length: 4,
          duration: Infinity,
          getChannelData: () => new Float32Array([0, 0.25, 0.5, 1]),
        };
      }
      async close() {
        closed++;
      }
    }
    class Reader {
      result: string | null = null;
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
    Object.defineProperty(globalThis, "AudioContext", {
      configurable: true,
      value: Context,
    });
    Object.defineProperty(globalThis, "FileReader", {
      configurable: true,
      value: Reader,
    });
    try {
      const result = await extractVideoAudio(
        "/source.mp4",
        "source",
        undefined,
        new AbortController().signal,
      );
      assert.equal(result.media?.durationSeconds, 0.5);
      assert.equal(result.mimeType, "audio/wav");
      const wav = Buffer.from(result.src.split(",")[1]!, "base64");
      assert.equal(wav.toString("ascii", 0, 4), "RIFF");
      assert.equal(wav.readUInt32LE(40), 8);
      assert.equal(wav.readInt16LE(50), 32767);
      assert.equal(closed, 1);
    } finally {
      globalThis.fetch = fetchBefore;
      if (audioBefore)
        Object.defineProperty(globalThis, "AudioContext", audioBefore);
      else Reflect.deleteProperty(globalThis, "AudioContext");
      if (readerBefore)
        Object.defineProperty(globalThis, "FileReader", readerBefore);
      else Reflect.deleteProperty(globalThis, "FileReader");
    }
  }
});

test("mask composite matches the original asset, not node names or every video", () => {
  const video = (id: string) =>
    createNode("video", undefined, {
      title: "Mask",
      src: id,
      backendAssetId: id,
    });
  const clip = video("clip"),
    depth = video("depth"),
    mask = video("mask");
  const other = video("other"),
    second = video("second");
  const nodes = [clip, depth, other, mask, video("mask"), second];
  const result = (
    id: string,
    source: string,
    background: string,
  ): GenerationJob => ({
    id,
    nodeId: clip.id,
    title: id,
    time: "",
    status: "succeeded",
    tool: createCanvasToolTask(
      id === "depth" ? "video-depth-capture" : "video-matting",
      [clip.id],
      { background },
    ),
    toolTask: {
      placement: "placed",
      outputIds: [],
      sourceAssetId: source,
      videoRole: background === "mask" ? "mask" : id === "depth" ? "depth" : "other",
      outputAssetIds: [id],
    },
  });
  const jobs = [
    result("depth", "clip", ""),
    result("other", "clip", "black"),
    result("second", "old", "mask"),
  ];
  const context = (...selection: typeof nodes) =>
    videoSelection(selection, nodes, videoOrigins(jobs));
  const matches = () =>
    context(clip)?.apply?.binding.masks.map((m) => m.nodeId);
  assert.equal(context(clip)?.apply, undefined);
  assert.equal(context(clip, depth), undefined);
  assert.equal(context(other, clip), undefined);
  assert.equal(context(clip, video("raw"))?.choices?.length, 2);
  jobs.push(result("mask", "clip", "mask"));
  assert.deepEqual(matches(), [mask.id]);
  assert.equal(context(mask)?.apply?.content, clip);
  assert.equal(context(mask, depth)?.apply?.content, depth);
  assert.equal(context(depth, mask)?.apply?.binding.custom, false);
  assert.equal(context(other, mask)?.apply?.binding.custom, true);
  assert.equal(context(other)?.apply, undefined);
  const binding = context(depth)!.apply!.binding;
  assert.equal(resolveComposite(binding, depth, nodes).masks[0].id, mask.id);
  assert.deepEqual(resolveComposite(binding, depth, [depth]), {
    ...binding,
    masks: [],
  });
  jobs.splice(2, 1, result("second", "clip", "mask"));
  assert.deepEqual(matches(), [mask.id, second.id]);
  assert.equal(context(mask, second), undefined);
  second.data.assetState = "missing";
  assert.deepEqual(matches(), [mask.id]);
  clip.data.backendAssetId = "replacement";
  assert.equal(matches(), undefined);
  mask.data.backendAssetId = "replacement-mask";
  assert.equal(resolveComposite(binding, depth, nodes).masks.length, 0);
});

// Local Media
type FixtureOptions = {
  constructorFails?: boolean;
  startFails?: boolean;
  canvasFails?: boolean;
  drawFailsAfter?: number;
};

test("Local Media — WAV output has the selected interleaved PCM samples and matching RIFF metadata", () => {
  // WAV output has the selected interleaved PCM samples and matching RIFF metadata
  {
    const encoded = encodePcmWav(
      [
        new Float32Array([-2, -0.5, 0, 0.5, 2]),
        new Float32Array([1, 0.25, 0, -0.25, -1]),
      ],
      10,
      0.1,
      0.4,
    );
    const view = new DataView(encoded),
      ascii = (at: number, length: number) =>
        new TextDecoder().decode(encoded.slice(at, at + length));
    assert.equal(ascii(0, 4), "RIFF");
    assert.equal(ascii(8, 4), "WAVE");
    assert.equal(ascii(36, 4), "data");
    assert.equal(view.getUint32(4, true), encoded.byteLength - 8);
    assert.equal(view.getUint16(22, true), 2);
    assert.equal(view.getUint32(24, true), 10);
    assert.equal(view.getUint32(28, true), 40);
    assert.equal(view.getUint16(32, true), 4);
    assert.equal(view.getUint32(40, true), 12);
    assert.deepEqual(
      Array.from({ length: 6 }, (_, i) => view.getInt16(44 + i * 2, true)),
      [-16384, 8192, 0, 0, 16384, -8192],
    );
  }
  // WAV partial sample boundaries, source end clipping, and PCM saturation are explicit
  {
    const channels = [new Float32Array([-2, -0.5, 0, 0.5, 2])];
    const fractional = new DataView(encodePcmWav(channels, 10, 0.15, 0.31));
    assert.equal(fractional.byteLength, 50);
    assert.deepEqual(
      [44, 46, 48].map((at) => fractional.getInt16(at, true)),
      [-16384, 0, 16384],
    );
    const clipped = new DataView(encodePcmWav(channels, 10, 0, 9));
    assert.equal(clipped.byteLength, 54);
    assert.equal(clipped.getInt16(44, true), -32768);
    assert.equal(clipped.getInt16(52, true), 32767);
  }
  // WAV rejects mismatched channels, empty intervals, nonfinite input and overflowing header rates
  {
    const channels = [new Float32Array(8)];
    for (const [start, end] of [
      [1, 1],
      [-1, 1],
      [0, Infinity],
      [NaN, 1],
      [8, 9],
    ])
      assert.throws(() => encodePcmWav(channels, 1, start!, end!));
    assert.throws(() => encodePcmWav([], 10, 0, 1));
    assert.throws(() =>
      encodePcmWav([new Float32Array(2), new Float32Array(3)], 10, 0, 1),
    );
    assert.throws(() => encodePcmWav(channels, 0xffffffff, 0, 1));
  }
});

async function browserFixture(
  run: (fixture: ReturnType<typeof createFixture>) => Promise<void>,
  options: FixtureOptions = {},
) {
  const fixture = createFixture(options);
  const replacement: Record<string, unknown> = {
    FileReader: fixture.Reader,
    MediaRecorder: fixture.Recorder,
    requestAnimationFrame: fixture.raf,
    cancelAnimationFrame: fixture.cancelRaf,
    document: fixture.document,
  };
  const previous = new Map(
    Object.keys(replacement).map((key) => [
      key,
      Object.getOwnPropertyDescriptor(globalThis, key),
    ]),
  );
  for (const [key, value] of Object.entries(replacement))
    Object.defineProperty(globalThis, key, {
      configurable: true,
      writable: true,
      value,
    });
  try {
    await run(fixture);
  } finally {
    for (const [key, descriptor] of previous) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    }
  }
}

function createFixture(options: FixtureOptions) {
  const readers: Reader[] = [],
    recorders: Recorder[] = [],
    frames = new Map<number, FrameRequestCallback>(),
    decodedFrames = new Map<number, VideoFrameRequestCallback>();
  let nextFrame = 0,
    trackStops = 0;
  const track = (kind: string) => ({
    kind,
    stops: 0,
    stop() {
      this.stops++;
      trackStops++;
    },
  });
  const sourceVideo = track("video"),
    sourceAudio = track("audio"),
    canvasVideo = track("video");
  const stream = (tracks: ReturnType<typeof track>[]) =>
    ({
      getTracks: () => tracks,
      getAudioTracks: () => tracks.filter((track) => track.kind === "audio"),
      addTrack: (item: ReturnType<typeof track>) => tracks.push(item),
    }) as unknown as MediaStream;
  const sourceStream = stream([sourceVideo, sourceAudio]);
  const canvasStream = stream([canvasVideo]);
  const draws: unknown[][] = [];
  const canvas = {
    width: 0,
    height: 0,
    captureRate: 0,
    getContext: () =>
      options.canvasFails
        ? null
        : {
            drawImage: (...args: unknown[]) => {
              if (
                options.drawFailsAfter !== undefined &&
                draws.length >= options.drawFailsAfter
              )
                throw new Error("draw failed");
              draws.push(args);
            },
          },
    captureStream: (rate: number) => {
      canvas.captureRate = rate;
      return canvasStream;
    },
  };
  class Reader {
    result: string | null = null;
    onload: (() => void) | null = null;
    onerror: (() => void) | null = null;
    onabort: (() => void) | null = null;
    aborts = 0;
    constructor() {
      readers.push(this);
    }
    readAsDataURL() {}
    abort() {
      this.aborts++;
      this.onabort?.();
    }
    finish() {
      this.result = "data:audio/wav;base64,result";
      this.onload?.();
    }
  }
  class Recorder {
    static isTypeSupported() {
      return true;
    }
    state = "inactive";
    ondataavailable: ((event: { data: Blob }) => void) | null = null;
    onerror: (() => void) | null = null;
    onstop: (() => void) | null = null;
    mimeType: string | undefined;
    stream: MediaStream;
    constructor(stream: MediaStream, recorderOptions: MediaRecorderOptions) {
      if (options.constructorFails) throw new Error("constructor failed");
      this.mimeType = recorderOptions.mimeType;
      this.stream = stream;
      recorders.push(this);
    }
    start() {
      if (options.startFails) throw new Error("start failed");
      this.state = "recording";
    }
    stop() {
      if (this.state === "inactive") throw new Error("double stop");
      this.state = "inactive";
      queueMicrotask(() => {
        this.ondataavailable?.({ data: new Blob(["real encoder bytes"]) });
        this.onstop?.();
      });
    }
  }
  class Video extends EventTarget {
    videoWidth = 640;
    videoHeight = 360;
    currentTime = 0;
    seeking = false;
    paused = true;
    ended = false;
    playbackRate = 2;
    requestVideoFrameCallback(callback: VideoFrameRequestCallback) {
      const id = ++nextFrame;
      decodedFrames.set(id, (...args) => {
        decodedFrames.delete(id);
        callback(...args);
      });
      return id;
    }
    cancelVideoFrameCallback(id: number) {
      decodedFrames.delete(id);
    }
    listeners = new Set<string>();
    override addEventListener(
      type: string,
      callback: EventListenerOrEventListenerObject | null,
      options?: AddEventListenerOptions | boolean,
    ) {
      this.listeners.add(type);
      super.addEventListener(type, callback, options);
    }
    override removeEventListener(
      type: string,
      callback: EventListenerOrEventListenerObject | null,
      options?: EventListenerOptions | boolean,
    ) {
      this.listeners.delete(type);
      super.removeEventListener(type, callback, options);
    }
    pause() {
      const changed = !this.paused;
      this.paused = true;
      if (changed) queueMicrotask(() => this.dispatchEvent(new Event("pause")));
    }
    async play() {
      this.paused = false;
    }
    captureStream() {
      return sourceStream;
    }
  }
  return {
    Reader,
    Recorder,
    readers,
    recorders,
    frames,
    decodedFrames,
    video: new Video(),
    sourceVideo,
    sourceAudio,
    canvasVideo,
    canvas,
    draws,
    document: {
      createElement: (tag: string) => {
        assert.equal(tag, "canvas");
        return canvas;
      },
    },
    get trackStops() {
      return trackStops;
    },
    raf: (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    },
    cancelRaf: (id: number) => {
      frames.delete(id);
    },
  };
}
const settleStartup = async () => {
  for (let i = 0; i < 6; i++) await Promise.resolve();
};

test("Local Media — browserFixture", async () => {
  // cancelling Blob conversion aborts its reader and cannot deliver a late result
  {
    await browserFixture(async (fixture) => {
      const controller = new AbortController();
      const result = mediaBlobDataUrl(new Blob(["samples"]), controller.signal);
      controller.abort();
      await assert.rejects(result, { name: "AbortError" });
      assert.equal(fixture.readers[0]?.aborts, 1);
      fixture.readers[0]?.finish();
      assert.equal(fixture.readers[0]?.onload, null);
      await assert.rejects(mediaBlobDataUrl(new Blob(), controller.signal), {
        name: "AbortError",
      });
      assert.equal(fixture.readers.length, 1);
    });
  }
  // recording releases captured tracks even if construction or start fails
  {
    for (const options of [{ constructorFails: true }, { startFails: true }])
      await browserFixture(async (fixture) => {
        await assert.rejects(
          recordLocalVideoRange(
            fixture.video as unknown as HTMLVideoElement,
            0,
            1,
            new AbortController().signal,
            () => {},
          ),
          /failed/,
        );
        assert.ok(fixture.trackStops > 0);
        assert.equal(fixture.frames.size, 0);
        assert.equal(fixture.video.listeners.size, 0);
        assert.equal(fixture.video.paused, true);
        assert.equal(fixture.video.playbackRate, 2);
      }, options);
  }
  // recording stops and cleans up on cancellation or unexpected media pause
  {
    for (const reason of ["cancel", "pause"] as const)
      await browserFixture(async (fixture) => {
        const controller = new AbortController();
        const result = recordLocalVideoRange(
          fixture.video as unknown as HTMLVideoElement,
          0,
          1,
          controller.signal,
          () => {},
        );
        await settleStartup();
        assert.equal(fixture.recorders[0]?.state, "recording");
        if (reason === "cancel") controller.abort();
        else fixture.video.pause();
        await assert.rejects(
          result,
          reason === "cancel" ? { name: "AbortError" } : /暂停/,
        );
        assert.ok(fixture.trackStops > 0);
        assert.equal(fixture.frames.size, 0);
        assert.equal(fixture.video.listeners.size, 0);
        assert.equal(fixture.recorders[0]?.onstop, null);
      });
  }
  // timeupdate finalizes a recording even when animation frames are suspended
  {
    await browserFixture(async (fixture) => {
      const positions: number[] = [];
      const result = recordLocalVideoRange(
        fixture.video as unknown as HTMLVideoElement,
        0,
        1,
        new AbortController().signal,
        (value) => positions.push(value),
      );
      await settleStartup();
      fixture.video.currentTime = 1;
      fixture.video.dispatchEvent(new Event("timeupdate"));
      const blob = await result;
      assert.ok(blob.size > 0);
      assert.equal(fixture.recorders[0]?.mimeType, "video/webm;codecs=vp9,opus");
      assert.equal(blob.type, "video/webm");
      // Exercise the data URL representation with the actual output bytes; this
      // checks the MIME contract, not a simulated browser's FileReader behavior.
      const bytes = Buffer.from(await blob.arrayBuffer());
      const dataUrl = `data:${blob.type};base64,${bytes.toString("base64")}`;
      assert.equal(
        dataUrl.slice(0, dataUrl.indexOf(",")),
        "data:video/webm;base64",
      );
      const decoded = await fetch(dataUrl);
      assert.equal(decoded.headers.get("content-type"), "video/webm");
      assert.deepEqual(Buffer.from(await decoded.arrayBuffer()), bytes);
      assert.deepEqual(positions, [1]);
      assert.ok(fixture.trackStops > 0);
      assert.equal(fixture.frames.size, 0);
      assert.equal(fixture.video.listeners.size, 0);
      assert.equal(fixture.video.playbackRate, 2);
    });
  }
  // cancelling while seeking prevents capture and removes seek listeners
  {
    await browserFixture(async (fixture) => {
      const controller = new AbortController();
      const result = recordLocalVideoRange(
        fixture.video as unknown as HTMLVideoElement,
        0.5,
        1,
        controller.signal,
        () => {},
      );
      controller.abort();
      await assert.rejects(result, { name: "AbortError" });
      assert.equal(fixture.recorders.length, 0);
      assert.equal(fixture.video.listeners.size, 0);
      assert.equal(fixture.video.paused, true);
    });
  }
});

test("Local Media — video crop geometry stays in original pixels and rejects invalid recording rectangles", async () => {
  // video crop geometry stays in original pixels and rejects invalid recording rectangles
  {
    assert.deepEqual(centeredVideoCrop(640, 360, 1), {
      x: 140,
      y: 0,
      width: 360,
      height: 360,
    });
    assert.deepEqual(centeredVideoCrop(640, 360, 9 / 16), {
      x: 219,
      y: 0,
      width: 203,
      height: 360,
    });
    assert.deepEqual(
      fitVideoCrop({ x: -4, y: 350, width: 321.4, height: 240 }, 640, 360),
      { x: 0, y: 120, width: 321, height: 240 },
    );
    for (const crop of [
      { x: 0, y: 0, width: 641, height: 360 },
      { x: -1, y: 0, width: 20, height: 20 },
      { x: 0, y: 0, width: 0, height: 10 },
      { x: 0, y: 0, width: 1.5, height: 2 },
      { x: NaN, y: 0, width: 2, height: 2 },
      {},
    ])
      assert.throws(() =>
        validateVideoCrop(
          crop as Parameters<typeof validateVideoCrop>[0],
          640,
          360,
        ),
      );
  }
  // cropped recording uses source pixel bounds and retains audio without retaining the uncropped video track
  {
    await browserFixture(async (fixture) => {
      const result = recordLocalVideoRange(
        fixture.video as unknown as HTMLVideoElement,
        0,
        1,
        new AbortController().signal,
        () => {},
        { crop: { x: 160, y: 60, width: 320, height: 240 } },
      );
      await settleStartup();
      assert.equal(fixture.canvas.width, 320);
      assert.equal(fixture.canvas.height, 240);
      assert.equal(fixture.canvas.captureRate, 30);
      assert.equal(fixture.decodedFrames.size, 1);
      assert.deepEqual(fixture.draws[0], [
        fixture.video,
        160,
        60,
        320,
        240,
        0,
        0,
        320,
        240,
      ]);
      assert.deepEqual(fixture.recorders[0]!.stream.getTracks(), [
        fixture.canvasVideo,
        fixture.sourceAudio,
      ]);
      fixture.video.currentTime = 0.5;
      fixture.video.dispatchEvent(new Event("timeupdate"));
      assert.equal(fixture.draws.length, 2);
      fixture.video.currentTime = 1;
      fixture.video.dispatchEvent(new Event("timeupdate"));
      assert.equal((await result).type, "video/webm");
      for (const track of [
        fixture.sourceVideo,
        fixture.sourceAudio,
        fixture.canvasVideo,
      ])
        assert.ok(track.stops > 0);
      assert.equal(fixture.canvas.width, 0);
      assert.equal(fixture.canvas.height, 0);
      assert.equal(fixture.frames.size, 0);
      assert.equal(fixture.decodedFrames.size, 0);
      assert.equal(fixture.video.listeners.size, 0);
    });
  }
  // crop capture setup, paint failure and cancellation all release owned source/canvas tracks
  {
    for (const reason of ["canvas", "paint", "cancel"] as const)
      await browserFixture(
        async (fixture) => {
          const controller = new AbortController();
          const result = recordLocalVideoRange(
            fixture.video as unknown as HTMLVideoElement,
            0,
            1,
            controller.signal,
            () => {},
            { crop: { x: 0, y: 0, width: 320, height: 240 } },
          );
          await settleStartup();
          if (reason === "cancel") controller.abort();
          if (reason === "paint") {
            fixture.video.currentTime = 0.3;
            fixture.video.dispatchEvent(new Event("timeupdate"));
          }
          await assert.rejects(
            result,
            reason === "cancel"
              ? { name: "AbortError" }
              : reason === "paint"
                ? /绘制失败/
                : /Canvas/,
          );
          assert.ok(fixture.sourceVideo.stops > 0);
          assert.ok(fixture.sourceAudio.stops > 0);
          if (reason !== "canvas") assert.ok(fixture.canvasVideo.stops > 0);
          assert.equal(fixture.canvas.width, 0);
          assert.equal(fixture.frames.size, 0);
          assert.equal(fixture.decodedFrames.size, 0);
          assert.equal(fixture.video.listeners.size, 0);
        },
        reason === "canvas"
          ? { canvasFails: true }
          : reason === "paint"
            ? { drawFailsAfter: 1 }
            : {},
      );
  }
});
