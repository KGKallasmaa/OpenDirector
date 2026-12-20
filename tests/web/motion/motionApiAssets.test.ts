import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_INLINE_IMAGE_DATA_URI_BYTES,
  PENDING_ASSET_DATA_URI,
  blobToSandboxSafeEntry,
  extractMotionApiAssetUrls,
  rewriteMotionBindingsApiUrls,
  rewriteMotionWebApiUrls,
} from "../../../apps/web/src/features/motion/motionWebApiAssets.ts";
import {
  type MotionWebDoc,
  type MotionWebMediaBinding,
  mergeWebDocOverrides,
  parseClipElementBase,
  resolveClipMediaChoiceIndex,
  type ClipElementLike,
  type MotionWebClipOverride,
  canEditElementText,
  stripScriptElements,
  type MotionWebClipInfo,
  type TextEditableElementChildLike,
  type TextEditableElementLike,
  createEmptyMotionWebDoc,
} from "../../../apps/web/src/features/motion/motionWebDoc.ts";
import {
  DARK_NEUTRAL_BACKDROP,
  LIGHT_NEUTRAL_BACKDROP,
  MAX_SVG_SOURCE_CHARS,
  REF_IMAGE_MAX_EDGE,
  analyzeRgbaTransparency,
  captureReferenceMediaAsJpeg,
  extractSvgSourceIfApplicable,
  isAllowedReferenceUrl,
  isSvgReferenceSource,
  parseSvgIntrinsicSize,
  pickTransparentBackdropColor,
  renderDrawableToReferenceBundle,
  sourceMayHaveTransparency,
  type CanvasLike,
  type CanvasLikeContext2D,
} from "../../../apps/web/src/features/motion/referenceMedia.ts";
import { compileMotionPreviewAudioPlan } from "../../../apps/web/src/features/motion/motionAudioMixer.ts";
import {
  type MotionInputData,
  defaultMotionData,
  type MotionData,
} from "../../../apps/web/src/features/motion/motionPresets.ts";
import {
  buildMotionSummarySegments,
  pickPrimaryUnlockedClipForSegment,
  toPackedClip,
  buildCompactTimelineRows,
  buildVerticalDropLanePatches,
  canMergeIntoRow,
  clipsCrossfadeSafeCollide,
  computeSelectedMotionClipVisualBounds,
  computeTimelineVisualBounds,
  computeVerticalDropTargetFromGeometry,
  computeVerticalProbeY,
  packClipsIntoLanes,
  resolveMoveDragAxes,
  shouldSuppressSummarySegment,
  type MeasuredRowRect,
  type VerticalDropDragInfo,
  type VerticalDropRowInfo,
} from "../../../apps/web/src/features/motion/motionTimelineLayout.ts";
import type {
  MotionChatStreamEvent,
  streamMotionDirectorChat,
} from "../../../apps/web/src/features/motion/motionGenerate.ts";
import type { LinkedMediaResult } from "../../../apps/web/src/features/canvas/linkedResults.ts";
import {
  abortMotionRun,
  abortMotionRunsMissingNodes,
  abortMotionRunsNotInProject,
  attachMotionRun,
  cancelMotionExport,
  detachMotionRunIfIdle,
  discardMotionRunIfIdle,
  enqueueMotionAiTurn,
  getMotionRunSnapshot,
  motionRunKey,
  resetMotionConversation,
  startMotionAiTurn,
  startMotionExport,
  stopMotionAiTurn,
  subscribeMotionRun,
  updateMotionRun,
  type MotionAiRunEnv,
  type MotionExportRunEnv,
  type QueuedMotionTurn,
} from "../../../apps/web/src/features/motion/motionRunStore.ts";

// Motion Api Assets
{
  test("Motion Api Assets — extractMotionApiAssetUrls discovers deduplicated sandbox-blocked asset URLs across html, css, script, and bindings", () => {
    // extractMotionApiAssetUrls discovers deduplicated sandbox-blocked asset URLs across html, css, script, and bindings
    {
      const projUrl =
        "/api/creation/projects/eee8a766-1c2b-438e-a998-f8c67738a632/assets/d5d27d8f-2867-579b-9116-22aa87b6037c/content";
      const projBrowserImgUrl =
        "/api/creation/projects/eee8a766-1c2b-438e-a998-f8c67738a632/assets/22222222-3333-4444-5555-666666666666/browser-image";
      const libUrl = "/api/library/items/11111111-2222-3333-4444-555555555555/content";
      const parentBlobUrl = "blob:http://127.0.0.1:18000/abc-123";

      const web: MotionWebDoc = {
        version: 1,
        baseWidth: 1920,
        baseHeight: 1080,
        theme: { background: "#0B1120", accentColor: "#4C7DF5", textColor: "#FFFFFF" },
        html: `<div data-clip-id="c1"><img src="${projUrl}" /><img src="${projUrl}" /><img src="data:image/png;base64,AAAA" /></div>`,
        css: `.bg { background-image: url("${projBrowserImgUrl}"); }`,
        script: `const src = '${libUrl}';`,
      };
      const bindings: MotionWebMediaBinding[] = [
        { id: "b1", kind: "image", title: "Ref", src: projUrl },
        { id: "b2", kind: "image", title: "Parent Blob", src: parentBlobUrl },
        { id: "b3", kind: "video", title: "Iframe Null Blob", src: "blob:null/f8066d7e-4e8a-4afb-95c0-e971e6755f67" },
      ];

      const urls = extractMotionApiAssetUrls(web, bindings);
      assert.deepEqual(urls, [projUrl, projBrowserImgUrl, libUrl, parentBlobUrl]);
    }
    // rewriteMotionWebApiUrls and rewriteMotionBindingsApiUrls substitute resolved sandbox-safe URLs and pending placeholders without mutating persisted doc
    {
      const projUrl =
        "/api/creation/projects/eee8a766-1c2b-438e-a998-f8c67738a632/assets/d5d27d8f-2867-579b-9116-22aa87b6037c/content";
      const libUrl = "/api/library/items/11111111-2222-3333-4444-555555555555/content";
      const parentBlobUrl = "blob:http://127.0.0.1:18000/existing";
      const original: MotionWebDoc = {
        version: 1,
        baseWidth: 1920,
        baseHeight: 1080,
        theme: { background: "#0B1120", accentColor: "#4C7DF5", textColor: "#FFFFFF" },
        html: `<div data-clip-id="c1"><img src="${projUrl}" /></div>`,
        css: `.bg { background-image: url('${libUrl}'); }`,
        script: `const s = "${projUrl}";`,
      };

      const pending = rewriteMotionWebApiUrls(original, {});
      assert.ok(pending.html.includes(PENDING_ASSET_DATA_URI));
      assert.ok(!pending.html.includes("/api/creation/"));
      assert.ok(pending.css.includes(PENDING_ASSET_DATA_URI));
      assert.ok(original.html.includes(projUrl));
      assert.ok(original.css.includes(libUrl));

      const resolved = rewriteMotionWebApiUrls(original, {
        [projUrl]: "data:image/png;base64,TE9HTw==",
        [libUrl]: "data:image/webp;base64,Qkc=",
      });
      assert.equal(resolved.html, '<div data-clip-id="c1"><img src="data:image/png;base64,TE9HTw==" /></div>');
      assert.equal(resolved.css, ".bg { background-image: url('data:image/webp;base64,Qkc='); }");
      assert.equal(resolved.script, 'const s = "data:image/png;base64,TE9HTw==";');

      const bindings: MotionWebMediaBinding[] = [
        { id: "m1", kind: "image", title: "Brand", src: projUrl },
        { id: "m2", kind: "image", title: "Pending Parent Blob", src: parentBlobUrl },
      ];
      const rewrittenBindings = rewriteMotionBindingsApiUrls(
        bindings,
        { [projUrl]: "data:image/png;base64,TE9HTw==" },
        "",
      );
      assert.equal(rewrittenBindings[0].src, "data:image/png;base64,TE9HTw==");
      assert.equal(rewrittenBindings[1].src, "");
      assert.equal(bindings[0].src, projUrl);
      assert.equal(bindings[1].src, parentBlobUrl);
    }
    // extractMotionApiAssetUrls and rewriters support opendirector-asset:// virtual asset sources
    {
      const virtualSrc =
        "opendirector-asset://eee8a766-1c2b-438e-a998-f8c67738a632/d5d27d8f-2867-579b-9116-22aa87b6037c";
      const web: MotionWebDoc = {
        version: 1,
        baseWidth: 1920,
        baseHeight: 1080,
        theme: { background: "#0B1120", accentColor: "#4C7DF5", textColor: "#FFFFFF" },
        html: `<div data-clip-id="v1"><img src="${virtualSrc}" /></div>`,
        css: "",
        script: "",
      };
      const bindings: MotionWebMediaBinding[] = [
        { id: "m1", kind: "video", title: "Clip", src: virtualSrc },
      ];
      assert.deepEqual(extractMotionApiAssetUrls(web, bindings), [virtualSrc]);
      const token = `${PENDING_ASSET_DATA_URI}#od-blob=1`;
      const rewrittenWeb = rewriteMotionWebApiUrls(web, { [virtualSrc]: "data:image/png;base64,QUJD" });
      assert.equal(rewrittenWeb.html, '<div data-clip-id="v1"><img src="data:image/png;base64,QUJD" /></div>');
      const rewrittenBindings = rewriteMotionBindingsApiUrls(bindings, { [virtualSrc]: token });
      assert.equal(rewrittenBindings[0].src, token);
    }
  });

  test("blobToSandboxSafeEntry encodes inlineable images as data URIs and keeps videos and oversized images as raw Blobs", async () => {
    assert.equal(MAX_INLINE_IMAGE_DATA_URI_BYTES, 4 * 1024 * 1024);
    assert.equal(await blobToSandboxSafeEntry(new Blob([], { type: "image/png" })), null);

    const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const imgEntry = await blobToSandboxSafeEntry(new Blob([imgBytes], { type: "image/png" }));
    assert.ok(imgEntry);
    assert.equal(imgEntry.blob, undefined);
    assert.equal(imgEntry.url, `data:image/png;base64,${Buffer.from(imgBytes).toString("base64")}`);

    const largeImgBlob = new Blob([new Uint8Array(64)], { type: "image/png" });
    const largeImgEntry = await blobToSandboxSafeEntry(largeImgBlob, 16);
    assert.ok(largeImgEntry);
    assert.equal(largeImgEntry.blob, largeImgBlob);
    assert.ok(largeImgEntry.url.startsWith(`${PENDING_ASSET_DATA_URI}#od-blob=`));

    const videoBlob = new Blob([new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112])], {
      type: "video/mp4",
    });
    const videoEntry = await blobToSandboxSafeEntry(videoBlob);
    assert.ok(videoEntry);
    assert.equal(videoEntry.blob, videoBlob);
    assert.ok(videoEntry.url.startsWith(`${PENDING_ASSET_DATA_URI}#od-blob=`));
    assert.notEqual(videoEntry.url, largeImgEntry.url);
  });
}

// Motion Reference Media
{
  type CanvasEvent =
    | { kind: "fillRect"; fillStyle: string; x: number; y: number; w: number; h: number }
    | { kind: "drawImage"; dw: number; dh: number }
    | { kind: "toDataURL"; type: string; quality?: number };

  interface RecordedCanvas {
    width: number;
    height: number;
    ops: Array<
      | { kind: "fillRect"; fillStyle: string; x: number; y: number; w: number; h: number }
      | { kind: "drawImage"; dw: number; dh: number }
    >;
    encodedCalls: Array<{ type: string; quality?: number }>;
    events: CanvasEvent[];
  }

  function makeFakeCanvasFactory(options: {
    rgba: number[];
    throwOnGetImageData?: boolean;
    pngUrlLength?: number | ((width: number, height: number) => number);
  }) {
    const created: RecordedCanvas[] = [];

    const createCanvas = (): CanvasLike => {
      const rec: RecordedCanvas = { width: 0, height: 0, ops: [], encodedCalls: [], events: [] };
      created.push(rec);

      const ctx: CanvasLikeContext2D = {
        fillStyle: "#000000",
        fillRect(x, y, w, h) {
          const op = { kind: "fillRect" as const, fillStyle: this.fillStyle, x, y, w, h };
          rec.ops.push(op);
          rec.events.push(op);
        },
        drawImage(_image, _dx, _dy, dw, dh) {
          const op = { kind: "drawImage" as const, dw, dh };
          rec.ops.push(op);
          rec.events.push(op);
        },
        getImageData() {
          if (options.throwOnGetImageData) {
            throw new Error("SecurityError: tainted canvas");
          }
          return { data: new Uint8ClampedArray(options.rgba) };
        },
      };

      return {
        get width() {
          return rec.width;
        },
        set width(v: number) {
          rec.width = v;
        },
        get height() {
          return rec.height;
        },
        set height(v: number) {
          rec.height = v;
        },
        getContext() {
          return ctx;
        },
        toDataURL(type = "image/png", quality?: number) {
          rec.encodedCalls.push({ type, quality });
          rec.events.push({ kind: "toDataURL", type, quality });
          if (type === "image/png") {
            const prefix = "data:image/png;base64,";
            const targetLen =
              typeof options.pngUrlLength === "function"
                ? options.pngUrlLength(rec.width, rec.height)
                : (options.pngUrlLength ?? 64);
            const padLen = Math.max(8, targetLen - prefix.length);
            return prefix + "A".repeat(padLen);
          }
          return "data:image/jpeg;base64,JJJJJJJJ";
        },
      };
    };

    return { createCanvas, created };
  }

  test("Motion Reference Media — detects alpha transparency and foreground luminance accurately", () => {
    // detects alpha transparency and foreground luminance accurately
    {
      const darkLogoRgba = [
        0, 0, 0, 0,
        0, 0, 0, 0,
        17, 17, 17, 255,
        20, 20, 20, 255,
      ];
      const darkAnalysis = analyzeRgbaTransparency(darkLogoRgba);
      assert.equal(darkAnalysis.hasTransparency, true);
      assert.ok(darkAnalysis.avgForegroundLuminance !== null && darkAnalysis.avgForegroundLuminance < 30);
      assert.equal(pickTransparentBackdropColor(darkAnalysis.avgForegroundLuminance), LIGHT_NEUTRAL_BACKDROP);

      const whiteLogoRgba = [
        0, 0, 0, 0,
        0, 0, 0, 0,
        250, 250, 250, 255,
        245, 245, 245, 255,
      ];
      const whiteAnalysis = analyzeRgbaTransparency(whiteLogoRgba);
      assert.equal(whiteAnalysis.hasTransparency, true);
      assert.ok(whiteAnalysis.avgForegroundLuminance !== null && whiteAnalysis.avgForegroundLuminance > 240);
      assert.equal(pickTransparentBackdropColor(whiteAnalysis.avgForegroundLuminance), DARK_NEUTRAL_BACKDROP);

      const opaqueRgba = [
        12, 34, 56, 255,
        200, 180, 160, 255,
      ];
      const opaqueAnalysis = analyzeRgbaTransparency(opaqueRgba);
      assert.equal(opaqueAnalysis.hasTransparency, false);
    }
    // sourceMayHaveTransparency recognizes alpha-capable formats and ignores videos/JPEGs
    {
      assert.equal(sourceMayHaveTransparency({ type: "image/png", name: "logo.png" }, false), true);
      assert.equal(sourceMayHaveTransparency({ type: "image/webp", name: "mark.webp" }, false), true);
      assert.equal(sourceMayHaveTransparency("https://example.com/brand.png?v=1", false), true);
      assert.equal(sourceMayHaveTransparency("data:image/png;base64,AAAA", false), true);
      assert.equal(sourceMayHaveTransparency({ type: "image/jpeg", name: "photo.jpg" }, false), false);
      assert.equal(sourceMayHaveTransparency({ type: "image/png", name: "clip.png" }, true), false);
    }
    // dark logo on transparent PNG preserves true RGBA alpha on refImageDataUrl (1024px max edge) and composites thumbDataUrl onto light neutral backdrop
    {
      const { createCanvas, created } = makeFakeCanvasFactory({
        rgba: [
          0, 0, 0, 0,
          15, 18, 22, 255,
        ],
      });

      const bundle = renderDrawableToReferenceBundle({}, 1200, 640, {
        sourceHintHasAlpha: true,
        createCanvas,
      });

      assert.equal(REF_IMAGE_MAX_EDGE, 1024);
      assert.ok(bundle.refImageDataUrl.startsWith("data:image/png;base64,"));
      assert.ok(bundle.thumbDataUrl.startsWith("data:image/png;base64,"));

      assert.equal(created.length, 3);

      const refCanvas = created[1];
      assert.equal(refCanvas.width, 1024);
      assert.equal(refCanvas.height, 546);
      assert.equal(
        refCanvas.ops.some((op) => op.kind === "fillRect"),
        false,
        "refImageDataUrl must not paint a backdrop fill when transparent PNG fits within budget",
      );
      assert.deepEqual(refCanvas.ops, [{ kind: "drawImage", dw: 1024, dh: 546 }]);
      assert.deepEqual(refCanvas.encodedCalls, [{ type: "image/png", quality: undefined }]);

      const thumbCanvas = created[2];
      assert.equal(thumbCanvas.width, 96);
      assert.equal(thumbCanvas.height, 51);
      assert.deepEqual(thumbCanvas.ops, [
        { kind: "fillRect", fillStyle: LIGHT_NEUTRAL_BACKDROP, x: 0, y: 0, w: 96, h: 51 },
        { kind: "drawImage", dw: 96, dh: 51 },
      ]);
      assert.deepEqual(thumbCanvas.encodedCalls, [{ type: "image/png", quality: undefined }]);
    }
    // white logo on transparent PNG preserves true RGBA alpha at 1024px on refImageDataUrl while compositing thumbDataUrl onto dark neutral backdrop
    {
      const { createCanvas, created } = makeFakeCanvasFactory({
        rgba: [
          0, 0, 0, 0,
          250, 250, 250, 255,
        ],
      });

      const bundle = renderDrawableToReferenceBundle({}, 1024, 1024, {
        sourceHintHasAlpha: true,
        createCanvas,
      });

      assert.ok(bundle.refImageDataUrl.startsWith("data:image/png;base64,"));
      assert.ok(bundle.thumbDataUrl.startsWith("data:image/png;base64,"));
      assert.equal(created.length, 3);

      const refCanvas = created[1];
      assert.equal(refCanvas.width, 1024);
      assert.equal(refCanvas.height, 1024);
      assert.deepEqual(refCanvas.ops, [{ kind: "drawImage", dw: 1024, dh: 1024 }]);
      assert.deepEqual(refCanvas.encodedCalls, [{ type: "image/png", quality: undefined }]);

      const thumbCanvas = created[2];
      assert.equal(thumbCanvas.width, 96);
      assert.equal(thumbCanvas.height, 96);
      assert.deepEqual(thumbCanvas.ops, [
        { kind: "fillRect", fillStyle: DARK_NEUTRAL_BACKDROP, x: 0, y: 0, w: 96, h: 96 },
        { kind: "drawImage", dw: 96, dh: 96 },
      ]);
    }
  });

  test("Motion Reference Media — makeFakeCanvasFactory / renderDrawableToReferenceBundle", () => {
    // oversized transparent PNG falls back to JPEG composited onto contrasting neutral backdrop (never black)
    {
      const whiteFactory = makeFakeCanvasFactory({
        rgba: [
          0, 0, 0, 0,
          250, 250, 250, 255,
        ],
        pngUrlLength: 2_000_000,
      });

      const whiteBundle = renderDrawableToReferenceBundle({}, 800, 400, {
        sourceHintHasAlpha: true,
        createCanvas: whiteFactory.createCanvas,
        maxPngRefLen: 1_000_000,
        maxPngThumbLen: 100_000,
      });

      assert.ok(whiteBundle.refImageDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.ok(whiteBundle.thumbDataUrl.startsWith("data:image/jpeg;base64,"));

      const whiteRef = whiteFactory.created[1];
      assert.equal(whiteRef.width, 800);
      assert.equal(whiteRef.height, 400);
      assert.deepEqual(whiteRef.events, [
        { kind: "drawImage", dw: 800, dh: 400 },
        { kind: "toDataURL", type: "image/png", quality: undefined },
        { kind: "fillRect", fillStyle: DARK_NEUTRAL_BACKDROP, x: 0, y: 0, w: 800, h: 400 },
        { kind: "drawImage", dw: 800, dh: 400 },
        { kind: "toDataURL", type: "image/jpeg", quality: 0.9 },
      ]);

      const whiteThumb = whiteFactory.created[2];
      assert.deepEqual(whiteThumb.events, [
        { kind: "fillRect", fillStyle: DARK_NEUTRAL_BACKDROP, x: 0, y: 0, w: 96, h: 48 },
        { kind: "drawImage", dw: 96, dh: 48 },
        { kind: "toDataURL", type: "image/png", quality: undefined },
        { kind: "toDataURL", type: "image/jpeg", quality: 0.72 },
      ]);

      const darkFactory = makeFakeCanvasFactory({
        rgba: [
          0, 0, 0, 0,
          24, 28, 36, 255,
        ],
        pngUrlLength: (width) => (width > 96 ? 1_500_000 : 8_000),
      });

      const darkBundle = renderDrawableToReferenceBundle({}, 2048, 1024, {
        sourceHintHasAlpha: true,
        createCanvas: darkFactory.createCanvas,
      });

      assert.ok(darkBundle.refImageDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.ok(darkBundle.thumbDataUrl.startsWith("data:image/png;base64,"));

      const darkRef = darkFactory.created[1];
      assert.equal(darkRef.width, 1024);
      assert.equal(darkRef.height, 512);
      assert.deepEqual(darkRef.events, [
        { kind: "drawImage", dw: 1024, dh: 512 },
        { kind: "toDataURL", type: "image/png", quality: undefined },
        { kind: "fillRect", fillStyle: LIGHT_NEUTRAL_BACKDROP, x: 0, y: 0, w: 1024, h: 512 },
        { kind: "drawImage", dw: 1024, dh: 512 },
        { kind: "toDataURL", type: "image/jpeg", quality: 0.9 },
      ]);

      const darkThumb = darkFactory.created[2];
      assert.deepEqual(darkThumb.ops, [
        { kind: "fillRect", fillStyle: LIGHT_NEUTRAL_BACKDROP, x: 0, y: 0, w: 96, h: 48 },
        { kind: "drawImage", dw: 96, dh: 48 },
      ]);
    }
    // opaque JPEG/video frames encode directly as image/jpeg without extra backdrop fill at 1024px max edge
    {
      const { createCanvas, created } = makeFakeCanvasFactory({
        rgba: [
          24, 30, 40, 255,
          120, 140, 160, 255,
        ],
      });

      const bundle = renderDrawableToReferenceBundle({}, 1920, 1080, {
        sourceHintHasAlpha: false,
        createCanvas,
      });

      assert.ok(bundle.refImageDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.ok(bundle.thumbDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.equal(created.length, 3);

      const refCanvas = created[1];
      assert.equal(refCanvas.width, 1024);
      assert.equal(refCanvas.height, 576);
      assert.deepEqual(refCanvas.ops, [{ kind: "drawImage", dw: 1024, dh: 576 }]);
      assert.deepEqual(refCanvas.encodedCalls, [{ type: "image/jpeg", quality: 0.9 }]);

      const thumbCanvas = created[2];
      assert.equal(thumbCanvas.width, 96);
      assert.equal(thumbCanvas.height, 54);
      assert.deepEqual(thumbCanvas.ops, [{ kind: "drawImage", dw: 96, dh: 54 }]);
      assert.deepEqual(thumbCanvas.encodedCalls, [{ type: "image/jpeg", quality: 0.72 }]);
    }
    // tainted canvas readback error falls back to source alpha hint: transparent PNG ref and light neutral backdrop on thumb/JPEG fallback
    {
      const withinBudget = makeFakeCanvasFactory({
        rgba: [],
        throwOnGetImageData: true,
      });

      const bundle = renderDrawableToReferenceBundle({}, 640, 360, {
        sourceHintHasAlpha: true,
        createCanvas: withinBudget.createCanvas,
      });

      assert.ok(bundle.refImageDataUrl.startsWith("data:image/png;base64,"));
      assert.ok(bundle.thumbDataUrl.startsWith("data:image/png;base64,"));
      assert.deepEqual(withinBudget.created[1].ops, [{ kind: "drawImage", dw: 640, dh: 360 }]);
      assert.deepEqual(withinBudget.created[2].ops, [
        { kind: "fillRect", fillStyle: LIGHT_NEUTRAL_BACKDROP, x: 0, y: 0, w: 96, h: 54 },
        { kind: "drawImage", dw: 96, dh: 54 },
      ]);

      const oversized = makeFakeCanvasFactory({
        rgba: [],
        throwOnGetImageData: true,
        pngUrlLength: 1_500_000,
      });

      const fallbackBundle = renderDrawableToReferenceBundle({}, 640, 360, {
        sourceHintHasAlpha: true,
        createCanvas: oversized.createCanvas,
      });

      assert.ok(fallbackBundle.refImageDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.deepEqual(oversized.created[1].events, [
        { kind: "drawImage", dw: 640, dh: 360 },
        { kind: "toDataURL", type: "image/png", quality: undefined },
        { kind: "fillRect", fillStyle: LIGHT_NEUTRAL_BACKDROP, x: 0, y: 0, w: 640, h: 360 },
        { kind: "drawImage", dw: 640, dh: 360 },
        { kind: "toDataURL", type: "image/jpeg", quality: 0.9 },
      ]);
    }
  });

  test("Motion Reference Media — opaque PNG logo uploads preserve lossless PNG on refImageDataUrl within budget (avoiding JPEG ringing)", async () => {
    // opaque PNG logo uploads preserve lossless PNG on refImageDataUrl within budget (avoiding JPEG ringing)
    {
      const { createCanvas, created } = makeFakeCanvasFactory({
        rgba: [
          11, 19, 48, 255,
          75, 124, 244, 255,
        ],
      });

      const bundle = renderDrawableToReferenceBundle({}, 559, 313, {
        sourceHintHasAlpha: true,
        createCanvas,
      });

      assert.ok(bundle.refImageDataUrl.startsWith("data:image/png;base64,"));
      assert.ok(bundle.thumbDataUrl.startsWith("data:image/jpeg;base64,"));
      assert.deepEqual(created[1].ops, [{ kind: "drawImage", dw: 559, dh: 313 }]);
    }
    // native SVG uploads extract lossless SVG source and intrinsic viewBox size cleanly
    {
      const rawSvg = '<svg viewBox="0 0 559 313" xmlns="http://www.w3.org/2000/svg"><circle cx="160" cy="120" r="42" fill="#165DFF"/></svg>';

      assert.equal(isSvgReferenceSource({ type: "image/svg+xml", name: "brand.svg" }, false), true);
      assert.equal(isSvgReferenceSource({ type: "", name: "BRAND.SVG" }, false), true);
      assert.equal(isSvgReferenceSource({ type: "image/png", name: "brand.png" }, false), false);
      assert.equal(isSvgReferenceSource({ type: "image/svg+xml", name: "brand.svg" }, true), false);

      assert.deepEqual(parseSvgIntrinsicSize(rawSvg), { width: 559, height: 313 });
      assert.deepEqual(
        parseSvgIntrinsicSize('<svg width="320px" height="180px"><rect width="320" height="180"/></svg>'),
        { width: 320, height: 180 },
      );

      const svgBlob = new Blob([rawSvg], { type: "image/svg+xml" });
      const extractedBlob = await extractSvgSourceIfApplicable(svgBlob, false);
      assert.equal(extractedBlob, rawSvg);

      const b64Url = `data:image/svg+xml;base64,${Buffer.from(rawSvg, "utf8").toString("base64")}`;
      assert.equal(await extractSvgSourceIfApplicable(b64Url, false), rawSvg);

      const uriUrl = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(rawSvg)}`;
      assert.equal(await extractSvgSourceIfApplicable(uriUrl, false), rawSvg);

      const pngBlob = new Blob([new Uint8Array([137, 80, 78, 71])], { type: "image/png" });
      assert.equal(await extractSvgSourceIfApplicable(pngBlob, false), undefined);

      const hugeSvg = `<svg viewBox="0 0 100 100">${"a".repeat(MAX_SVG_SOURCE_CHARS + 50)}</svg>`;
      assert.equal(await extractSvgSourceIfApplicable(new Blob([hugeSvg], { type: "image/svg+xml" }), false), undefined);
    }
    // reference media URL guard rejects unsafe schemes and HTML metacharacters while permitting blob, http(s), and image data URLs
    {
      assert.equal(isAllowedReferenceUrl("blob:http://127.0.0.1:5179/a1b2c3", false), true);
      assert.equal(isAllowedReferenceUrl("blob:http://127.0.0.1:5179/a1b2c3", true), true);
      assert.equal(isAllowedReferenceUrl("https://example.com/poster.png", false), true);
      assert.equal(isAllowedReferenceUrl("data:image/png;base64,iVBORw0KGgo=", true), true);
      assert.equal(isAllowedReferenceUrl("data:image/png;base64,iVBORw0KGgo=", false), false);

      assert.equal(isAllowedReferenceUrl("javascript:alert(1)", true), false);
      assert.equal(isAllowedReferenceUrl("data:text/html,<script>alert(1)</script>", true), false);
      assert.equal(isAllowedReferenceUrl('https://example.com/x"onerror=1', true), false);
      assert.equal(isAllowedReferenceUrl("https://example.com/x<script>", false), false);
      assert.equal(isAllowedReferenceUrl("https://example.com/a?x=1&y=2", true), false);

      await assert.rejects(
        () => captureReferenceMediaAsJpeg("javascript:alert(1)", false),
        /Unsupported reference image URL|Invalid reference image URL/,
      );
      await assert.rejects(
        () => captureReferenceMediaAsJpeg("https://example.com/v<script>.mp4", true),
        /Invalid reference video URL/,
      );
    }
  });
}

// Motion Audio Mixer
{
  function makeClipElement(
    tagName: string,
    attrs: Record<string, string>,
    nestedMedia: ClipElementLike[] = [],
  ): ClipElementLike {
    return {
      tagName,
      textContent: "",
      children: nestedMedia.map((child) => ({
        tagName: child.tagName,
        classList: { contains: () => false },
      })),
      getAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null;
      },
      hasAttribute(name: string) {
        return Object.prototype.hasOwnProperty.call(attrs, name);
      },
      querySelector(selectors: string) {
        for (const child of nestedMedia) {
          const tag = child.tagName.toLowerCase();
          if (
            selectors.includes("video[data-media-slot]") &&
            tag === "video" &&
            (child.hasAttribute("data-media-slot") || child.hasAttribute("data-media-index"))
          ) {
            return child;
          }
          if (
            selectors.includes("img[data-media-slot]") &&
            tag === "img" &&
            (child.hasAttribute("data-media-slot") || child.hasAttribute("data-media-index"))
          ) {
            return child;
          }
          if (selectors === "video" && tag === "video") {
            return child;
          }
          if (selectors === "img" && tag === "img") {
            return child;
          }
        }
        return null;
      },
    };
  }

  function makeVideoInput(id: string, title: string, src: string): MotionInputData {
    return {
      id,
      resource: {
        id,
        kind: "video",
        title,
        src,
      },
    };
  }

  function makeAudioInput(id: string, title: string, src: string): MotionInputData {
    return {
      id,
      resource: {
        id,
        kind: "audio",
        title,
        src,
      },
    };
  }

  test("parseClipElementBase and compileMotionPreviewAudioPlan resolve data-media-slot, overrides, and inline videos accurately", () => {
    const slotClipBase = parseClipElementBase(
      makeClipElement(
        "div",
        {
          "data-clip-id": "slot-vid",
          "data-track": "video",
          "data-start": "0.5",
          "data-end": "3.0",
          "data-media-offset": "1.25",
        },
        [makeClipElement("video", { "data-media-slot": "motion-asset-2" })],
      ),
      0,
    );
    const inlineVideoBase = parseClipElementBase(
      makeClipElement("video", {
        "data-clip-id": "inline-vid",
        "data-start": "0",
        "data-end": "4.0",
        src: "data:video/mp4;base64,AAAA",
      }),
      1,
    );
    const missingSlotBase = parseClipElementBase(
      makeClipElement("video", {
        "data-clip-id": "missing-slot-vid",
        "data-media-slot": "motion-asset-missing",
        "data-start": "0",
        "data-end": "4.0",
      }),
      2,
    );
    const indexedVideoBase = parseClipElementBase(
      makeClipElement("video", {
        "data-clip-id": "idx-vid",
        "data-media-index": "0",
        "data-start": "1.0",
        "data-end": "2.5",
      }),
      3,
    );

    assert.ok(slotClipBase);
    assert.ok(inlineVideoBase);
    assert.ok(missingSlotBase);
    assert.ok(indexedVideoBase);

    assert.equal(slotClipBase.rawMediaSlot, "motion-asset-2");
    assert.equal(slotClipBase.rawMediaIndex, undefined);
    assert.equal(inlineVideoBase.rawMediaSlot, undefined);
    assert.equal(inlineVideoBase.rawMediaIndex, undefined);
    assert.equal(indexedVideoBase.rawMediaIndex, 0);

    const connectedVideos = [
      makeVideoInput("motion-asset-1", "Intro A", "/assets/vid-a.mp4"),
      makeVideoInput("motion-asset-2", "Intro B", "/assets/vid-b.mp4"),
    ];
    const connectedAudios = [makeAudioInput("bgm-1", "Warm Pad", "/assets/bgm.wav")];

    const baseMerged = mergeWebDocOverrides(
      [slotClipBase, inlineVideoBase, missingSlotBase, indexedVideoBase],
      {},
      4.0,
    );
    assert.equal(resolveClipMediaChoiceIndex(baseMerged[0], connectedVideos), 1);
    assert.equal(resolveClipMediaChoiceIndex(baseMerged[1], connectedVideos), undefined);
    assert.equal(resolveClipMediaChoiceIndex(baseMerged[2], connectedVideos), undefined);
    assert.equal(resolveClipMediaChoiceIndex(baseMerged[3], connectedVideos), 0);

    const basePlan = compileMotionPreviewAudioPlan({
      clips: baseMerged,
      connectedVideos,
      connectedAudios,
      duration: 4.0,
      audioVolume: 0.65,
      videoAudioVolume: 0.45,
    });

    assert.deepEqual(basePlan, [
      {
        key: "bgm:bgm-1",
        kind: "audio",
        src: "/assets/bgm.wav",
        start: 0,
        end: 4.0,
        sourceIn: 0,
        volume: 0.65,
        loop: true,
      },
      {
        key: "vid:slot-vid",
        kind: "video",
        src: "/assets/vid-b.mp4",
        start: 0.5,
        end: 3.0,
        sourceIn: 1.25,
        volume: 0.45,
        loop: false,
      },
      {
        key: "vid:idx-vid",
        kind: "video",
        src: "/assets/vid-a.mp4",
        start: 1.0,
        end: 2.5,
        sourceIn: 0,
        volume: 0.45,
        loop: false,
      },
    ]);

    const overrides: Record<string, MotionWebClipOverride> = {
      "slot-vid": { mediaIndex: 0 },
      "inline-vid": { mediaIndex: 1 },
      "idx-vid": { hidden: true },
    };
    const overriddenClips = mergeWebDocOverrides(
      [slotClipBase, inlineVideoBase, missingSlotBase, indexedVideoBase],
      overrides,
      4.0,
    );
    assert.equal(overriddenClips[0].mediaSlot, undefined);
    assert.equal(overriddenClips[0].mediaIndex, 0);
    assert.equal(resolveClipMediaChoiceIndex(overriddenClips[0], connectedVideos), 0);
    assert.equal(resolveClipMediaChoiceIndex(overriddenClips[1], connectedVideos), 1);

    const overriddenPlan = compileMotionPreviewAudioPlan({
      clips: overriddenClips,
      connectedVideos,
      connectedAudios,
      duration: 4.0,
      audioVolume: 0,
      videoAudioVolume: 0.8,
    });
    assert.deepEqual(overriddenPlan, [
      {
        key: "vid:slot-vid",
        kind: "video",
        src: "/assets/vid-a.mp4",
        start: 0.5,
        end: 3.0,
        sourceIn: 1.25,
        volume: 0.8,
        loop: false,
      },
      {
        key: "vid:inline-vid",
        kind: "video",
        src: "/assets/vid-b.mp4",
        start: 0,
        end: 4.0,
        sourceIn: 0,
        volume: 0.8,
        loop: false,
      },
    ]);
  });
}

// Motion Editability
{
  function makeChild(tagName: string, classes: string[] = []): TextEditableElementChildLike {
    const set = new Set(classes);
    return {
      tagName,
      classList: {
        contains: (token: string) => set.has(token),
      },
    };
  }

  function makeTextEl(opts: {
    editable?: string | null;
    hasRichVisual?: boolean;
    hasNestedClips?: boolean;
    children?: TextEditableElementChildLike[];
    textContent?: string | null;
  }): TextEditableElementLike {
    return {
      getAttribute(name: string) {
        if (name === "data-editable") return opts.editable ?? null;
        return null;
      },
      querySelector(selector: string) {
        if (selector.includes("svg") && opts.hasRichVisual) return {};
        if (selector.includes("data-clip-id") && opts.hasNestedClips) return {};
        return null;
      },
      children: opts.children ?? [],
      textContent: opts.textContent ?? "",
    };
  }

  function makeClip(
    id: string,
    start: number,
    end: number,
    overrides: Partial<MotionWebClipInfo> = {},
  ): MotionWebClipInfo {
    return {
      id,
      name: overrides.name ?? id,
      track: overrides.track ?? "motion",
      tag: "div",
      start,
      end,
      hasExplicitEnd: true,
      enterEffect: "fade",
      enterDuration: 0.3,
      exitEffect: "fade",
      exitDuration: 0.2,
      loopEffect: "none",
      text: "",
      isTextEditable: false,
      isMedia: false,
      mediaStartOffset: 0,
      sourceOffset: 0,
      fit: "cover",
      dx: 0,
      dy: 0,
      scale: 1,
      rotation: 0,
      opacity: 1,
      hidden: false,
      locked: false,
      zIndex: 1,
      orderIndex: overrides.orderIndex ?? 0,
      ...overrides,
    };
  }

  test("Motion Editability — canEditElementText allows leaf text, <br>, and .od-word-token spans while rejecting compound structural wrappers", () => {
    // canEditElementText allows leaf text, <br>, and .od-word-token spans while rejecting compound structural wrappers
    {
      assert.equal(
        canEditElementText(makeTextEl({ editable: "text", textContent: "OpenDirector" }), "text"),
        true,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({
            editable: "text",
            children: [makeChild("BR"), makeChild("br")],
            textContent: "Line 1 Line 2",
          }),
          "text",
        ),
        true,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({
            children: [
              makeChild("SPAN", ["od-word-token"]),
              makeChild("SPAN", ["od-word-token", "is-accent"]),
            ],
            textContent: "Fast Motion",
          }),
          "text",
        ),
        true,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({
            editable: "text",
            children: [makeChild("DIV", ["rail"])],
            textContent: "Headline Subtitle",
          }),
          "text",
        ),
        false,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({
            children: [makeChild("H2"), makeChild("P")],
            textContent: "Title Body",
          }),
          "text",
        ),
        false,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({
            editable: "text",
            children: [makeChild("SPAN", ["badge"])],
            textContent: "Badge",
          }),
          "text",
        ),
        false,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({ editable: "text", hasRichVisual: true, textContent: "Logo" }),
          "text",
        ),
        false,
      );
      assert.equal(
        canEditElementText(
          makeTextEl({ editable: "text", hasNestedClips: true, textContent: "Group" }),
          "text",
        ),
        false,
      );
      assert.equal(
        canEditElementText(makeTextEl({ editable: "none", textContent: "Fixed" }), "text"),
        false,
      );
      assert.equal(
        canEditElementText(makeTextEl({ editable: "false", textContent: "Fixed" }), "text"),
        false,
      );
      assert.equal(
        canEditElementText(makeTextEl({ textContent: "Pill Label" }), "motion"),
        true,
      );
      assert.equal(
        canEditElementText(makeTextEl({ textContent: "   " }), "motion"),
        false,
      );
      assert.equal(
        canEditElementText(makeTextEl({ editable: "text", textContent: "Clip" }), "video"),
        false,
      );
    }
    // pickPrimaryUnlockedClipForSegment selects single/unambiguous unlocked clips while preserving multi-clip segment selection
    {
      const singleBeatClips = [
        makeClip("s-build", 0.0, 2.55, { orderIndex: 0 }),
        makeClip("s-palette", 2.45, 3.8, { orderIndex: 1 }),
        makeClip("s-phone", 3.7, 4.62, { orderIndex: 2 }),
      ];
      const singleSegments = buildMotionSummarySegments(
        singleBeatClips.map(toPackedClip),
        singleBeatClips,
        6.0,
        "Motion Scene",
      );
      assert.equal(singleSegments.length, 3);
      assert.equal(pickPrimaryUnlockedClipForSegment(singleSegments[0], 6.0)?.id, "s-build");
      assert.equal(pickPrimaryUnlockedClipForSegment(singleSegments[1], 6.0)?.id, "s-palette");
      assert.equal(pickPrimaryUnlockedClipForSegment(singleSegments[2], 6.0)?.id, "s-phone");

      const lockedPlusUnlocked = {
        clips: [
          toPackedClip(makeClip("bg-ground", 0, 4.0, { locked: true })),
          toPackedClip(makeClip("hero-card", 0.2, 3.8, { locked: false })),
        ],
      };
      assert.equal(pickPrimaryUnlockedClipForSegment(lockedPlusUnlocked, 8.0)?.id, "hero-card");

      const beatPlusPersistent = {
        clips: [
          toPackedClip(makeClip("hero-beat", 0.4, 3.6)),
          toPackedClip(makeClip("ambient-bg", 0, 10.0)),
        ],
      };
      assert.equal(pickPrimaryUnlockedClipForSegment(beatPlusPersistent, 10.0)?.id, "hero-beat");

      const multiClipBeat = {
        clips: [
          toPackedClip(makeClip("card-left", 0.2, 3.0)),
          toPackedClip(makeClip("card-right", 0.4, 3.2)),
        ],
      };
      assert.equal(pickPrimaryUnlockedClipForSegment(multiClipBeat, 10.0), null);

      const allLocked = {
        clips: [toPackedClip(makeClip("bg-only", 0, 6.0, { locked: true }))],
      };
      assert.equal(pickPrimaryUnlockedClipForSegment(allLocked, 6.0), null);
    }
  });

  test("Motion Editability — motion-runtime-core enforces data-user-edited and overrides.text precedence over unguarded frame script counters", async () => {
    // motion-runtime-core enforces data-user-edited and overrides.text precedence over unguarded frame script counters
    {
      const fs = await import("node:fs");
      const path = await import("node:path");
      const vm = await import("node:vm");
      const runtimeSrc = fs.readFileSync(
        path.resolve("packages/core/src/opendirector/application/motion/motion_runtime/motion-runtime-core.js"),
        "utf8",
      );

      const makeEl = (tag: string, attrs: Record<string, string>, text: string, children: any[] = []) => {
        const styleObj: Record<string, any> = { setProperty() {} };
        const el: any = {
          tagName: tag.toUpperCase(),
          textContent: text,
          style: styleObj,
          children,
          classList: { contains: () => false },
          getAttribute(k: string) {
            return k in attrs ? attrs[k] : null;
          },
          hasAttribute(k: string) {
            return k in attrs;
          },
          setAttribute(k: string, v: string) {
            attrs[k] = String(v);
          },
          querySelector(sel: string) {
            if (sel === ".b2-num") return children.find((c) => c.getAttribute("class") === "b2-num") || null;
            return null;
          },
          querySelectorAll() {
            return [];
          },
          closest() {
            return null;
          },
          getBoundingClientRect() {
            return { left: 0, top: 0, width: 100, height: 50, right: 100, bottom: 50 };
          },
        };
        return el;
      };

      const editedNumSpan = makeEl("span", { class: "b2-num", "data-user-edited": "true" }, "12.5");
      const metricClip = makeEl(
        "div",
        { "data-clip-id": "b2-metric", "data-track": "motion", "data-start": "3.1", "data-end": "7.0", "data-enter": "none", "data-exit": "none" },
        "¥12.5亿",
        [editedNumSpan],
      );
      const titleClip = makeEl(
        "h1",
        { "data-clip-id": "b2-title", "data-track": "text", "data-editable": "text", "data-start": "3.0", "data-end": "7.0", "data-enter": "none", "data-exit": "none" },
        "Original",
      );
      const stageEl: any = {
        style: { setProperty() {} },
        querySelector(sel: string) {
          if (sel === ".b2-num") return editedNumSpan;
          if (sel === '[data-clip-id="b2-title"]') return titleClip;
          return null;
        },
        querySelectorAll(sel: string) {
          if (sel === "[data-clip-id]") return [metricClip, titleClip];
          if (sel === '[data-user-edited="true"]') return [editedNumSpan];
          return [];
        },
        getAnimations() {
          return [];
        },
      };

      const sandbox: any = {
        window: null,
        document: {
          documentElement: { style: { setProperty() {} }, setAttribute() {} },
          getElementById(id: string) {
            return id === "stage" ? stageEl : null;
          },
          querySelectorAll() {
            return [];
          },
          fonts: { ready: Promise.resolve() },
        },
        getComputedStyle() {
          return { transform: "none" };
        },
        addEventListener() {},
        console,
        Math,
        Number,
        String,
        Array,
        Map,
        Set,
        Promise,
        setTimeout,
        clearTimeout,
        requestAnimationFrame() {
          return 0;
        },
        cancelAnimationFrame() {},
      };
      sandbox.window = sandbox;
      sandbox.__OD_BOOT__ = {
        baseWidth: 1920,
        baseHeight: 1080,
        duration: 16,
        fps: 30,
        initialTime: 5.56,
        interactive: false,
        exportMode: false,
        theme: {},
        overrides: { "b2-title": { text: "Custom Patched Title" } },
        mediaBindings: [],
        script: `
      const m = ctx.clip('b2-metric');
      if (m) {
        const n = m.querySelector('.b2-num');
        if (n) n.textContent = (8.6 * ctx.clamp(ctx.clipT('b2-metric'), 0, 1)).toFixed(1);
      }
      const t = ctx.clip('b2-title');
      if (t) t.textContent = 'Stomped By Script';
    `,
      };

      vm.runInNewContext(runtimeSrc, sandbox);
      sandbox.__OD_MOTION__.seek(5.56, false);
      assert.equal(editedNumSpan.textContent, "12.5");
      assert.equal(titleClip.textContent, "Custom Patched Title");
    }
    // stripScriptElements removes spaced end tags, nested reassembly, and unclosed script tags while preserving SVG
    {
      let deepNested = "alert(deep)";
      for (let i = 0; i < 20; i += 1) {
        deepNested = `<scr<script></script>ipt>${deepNested}</script>`;
      }
      const input = [
        '<svg viewBox="0 0 100 100"><defs><linearGradient id="g"></linearGradient></defs></svg>',
        "<script>alert(1)</script >",
        '<SCRIPT type="text/javascript">alert(2)</script\tfoo>',
        "<<script></script>script>alert(3)<</script>/script>",
        "<scr<script></script>ipt>alert(4)</scr<script></script>ipt>",
        deepNested,
        "<script>unclosed()",
      ].join("");
      const out = stripScriptElements(input);
      assert.ok(out.includes("<linearGradient"));
      assert.ok(!out.toLowerCase().includes("<script"));
      assert.ok(!out.toLowerCase().includes("</script"));
      assert.ok(!out.includes("alert(1)"));
      assert.ok(!out.includes("alert(2)"));
      assert.ok(!out.includes("alert(3)"));
      assert.ok(!out.includes("alert(4)"));
      assert.ok(!out.includes("alert(deep)"));
      assert.ok(!out.includes("unclosed()"));
      assert.equal(stripScriptElements("\u0130<script>alert(1)</script>"), "\u0130");
      assert.equal(
        stripScriptElements('<script>var s = "\u0130";</script><div id="a">Hello</div>'),
        '<div id="a">Hello</div>',
      );
    }
  });

  test("motion runtime stores base media src in WeakMap without writing data-base-media-src DOM attributes", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const vm = await import("node:vm");
    const runtimeSrc = fs.readFileSync(
      path.resolve("packages/core/src/opendirector/application/motion/motion_runtime/motion-runtime-core.js"),
      "utf8",
    );
    assert.ok(!runtimeSrc.includes("data-base-media-src"));

    const makeEl = (tag: string, attrs: Record<string, string>, children: any[] = []) => {
      const attrMap = new Map<string, string>(Object.entries(attrs));
      const el: any = {
        tagName: tag.toUpperCase(),
        src: "",
        style: { setProperty() {}, removeProperty() {} },
        classList: { contains: () => false, add() {}, remove() {} },
        children,
        childElementCount: children.length,
        getAttribute(k: string) { return attrMap.get(k) ?? null; },
        hasAttribute(k: string) { return attrMap.has(k); },
        setAttribute(k: string, v: string) { attrMap.set(k, String(v)); },
        removeAttribute(k: string) { attrMap.delete(k); },
        closest() { return null; },
        querySelector(sel: string) {
          if (sel.includes("img")) return children.find((c) => c.tagName === "IMG") ?? null;
          return null;
        },
        querySelectorAll() { return []; },
        getBoundingClientRect() { return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 }; },
      };
      return el;
    };

    const imgEl = makeEl("img", { "data-media-index": "0" });
    const clipEl = makeEl(
      "div",
      { "data-clip-id": "m1", "data-track": "video", "data-media-kind": "image", "data-start": "0", "data-end": "4" },
      [imgEl],
    );
    const stageEl: any = {
      style: { setProperty() {} },
      querySelectorAll(sel: string) {
        if (sel === "[data-clip-id]") return [clipEl];
        if (sel.includes("img[data-media-slot]")) return [imgEl];
        return [];
      },
      querySelector() { return null; },
    };
    const sandbox: any = {
      console,
      Math,
      Number,
      String,
      Array,
      Object,
      Map,
      Set,
      WeakMap,
      Promise,
      parseFloat,
      parseInt,
      isFinite,
      isNaN,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      addEventListener: () => {},
      getComputedStyle: () => ({ opacity: "1", transform: "none" }),
      document: {
        documentElement: { style: { setProperty() {} } },
        body: { style: {} },
        getElementById: (id: string) => (id === "stage" ? stageEl : null),
        querySelector: () => null,
        querySelectorAll: () => [],
      },
    };
    sandbox.window = sandbox;
    sandbox.__OD_BOOT__ = {
      baseWidth: 640,
      baseHeight: 360,
      duration: 4,
      fps: 30,
      initialTime: 0.5,
      interactive: false,
      exportMode: false,
      theme: {},
      overrides: {},
      mediaBindings: [
        { id: "img-0", kind: "image", src: "https://example.com/base.png" },
        { id: "img-1", kind: "image", src: "https://example.com/alt.png" },
      ],
      script: "",
    };
    vm.runInNewContext(runtimeSrc, sandbox);
    assert.equal(imgEl.src, "https://example.com/base.png");
    assert.equal(imgEl.getAttribute("data-base-media-src"), null);

    sandbox.__OD_MOTION__.setOverrides({ m1: { mediaIndex: 1 } });
    assert.equal(imgEl.src, "https://example.com/alt.png");
    assert.equal(imgEl.getAttribute("data-base-media-src"), null);

    sandbox.__OD_MOTION__.setOverrides({});
    assert.equal(imgEl.src, "https://example.com/base.png");
    assert.equal(imgEl.getAttribute("data-base-media-src"), null);
  });

  test("motion runtime mints iframe-local object URLs on od:blobs from parent and revokes them on pagehide", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const vm = await import("node:vm");
    const runtimeSrc = fs.readFileSync(
      path.resolve("packages/core/src/opendirector/application/motion/motion_runtime/motion-runtime-core.js"),
      "utf8",
    );

    const makeEl = (tag: string, attrs: Record<string, string>, children: any[] = []) => {
      const attrMap = new Map<string, string>(Object.entries(attrs));
      const el: any = {
        tagName: tag.toUpperCase(),
        style: { setProperty() {}, removeProperty() {} },
        classList: { contains: () => false, add() {}, remove() {} },
        children,
        childElementCount: children.length,
        readyState: 0,
        paused: true,
        loadCalls: 0,
        get src() {
          return attrMap.get("src") ?? "";
        },
        set src(v: string) {
          attrMap.set("src", String(v));
        },
        load() {
          el.loadCalls += 1;
        },
        pause() {
          el.paused = true;
        },
        getAttribute(k: string) {
          return attrMap.get(k) ?? null;
        },
        hasAttribute(k: string) {
          return attrMap.has(k);
        },
        setAttribute(k: string, v: string) {
          attrMap.set(k, String(v));
        },
        removeAttribute(k: string) {
          attrMap.delete(k);
        },
        closest() {
          return null;
        },
        querySelector(sel: string) {
          if (sel.includes("video")) return children.find((c) => c.tagName === "VIDEO") ?? null;
          if (sel.includes("img")) return children.find((c) => c.tagName === "IMG") ?? null;
          return null;
        },
        querySelectorAll() {
          return [];
        },
        getBoundingClientRect() {
          return { left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100 };
        },
      };
      return el;
    };

    const tokenVid = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7#od-blob=1";
    const tokenCss = "data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7#od-blob=2";
    const vidEl = makeEl("video", { "data-media-index": "0" });
    const directImgEl = makeEl("img", { src: tokenCss });
    const clipEl = makeEl(
      "div",
      { "data-clip-id": "v1", "data-track": "video", "data-start": "0", "data-end": "4" },
      [vidEl],
    );
    const userCssEl: any = {
      textContent: `.hero { background-image: url("${tokenCss}"); }`,
    };
    const stageEl: any = {
      style: { setProperty() {} },
      querySelectorAll(sel: string) {
        if (sel === "[data-clip-id]") return [clipEl];
        if (sel.includes("video[data-media-slot]")) return [vidEl];
        if (sel === "[src]") return [directImgEl];
        return [];
      },
      querySelector() {
        return null;
      },
    };

    const listeners = new Map<string, Array<(ev: any) => void>>();
    const createdUrls: string[] = [];
    const revokedUrls: string[] = [];
    const parentWin = {};

    const sandbox: any = {
      console,
      Math,
      Number,
      String,
      Array,
      Object,
      Map,
      Set,
      WeakMap,
      Promise,
      Blob,
      URL: {
        createObjectURL: () => {
          const u = `blob:null/mock-${createdUrls.length + 1}`;
          createdUrls.push(u);
          return u;
        },
        revokeObjectURL: (u: string) => {
          revokedUrls.push(u);
        },
      },
      parseFloat,
      parseInt,
      isFinite,
      isNaN,
      requestAnimationFrame: () => 0,
      cancelAnimationFrame: () => {},
      addEventListener: (name: string, fn: (ev: any) => void) => {
        const list = listeners.get(name) ?? [];
        list.push(fn);
        listeners.set(name, list);
      },
      getComputedStyle: () => ({ opacity: "1", transform: "none" }),
      parent: parentWin,
      document: {
        documentElement: { style: { setProperty() {} } },
        body: { style: {} },
        getElementById: (id: string) => {
          if (id === "stage") return stageEl;
          if (id === "od-user-css") return userCssEl;
          return null;
        },
        querySelector: () => null,
        querySelectorAll: () => [],
      },
    };
    sandbox.window = sandbox;
    sandbox.__OD_BOOT__ = {
      baseWidth: 640,
      baseHeight: 360,
      duration: 4,
      fps: 30,
      initialTime: 0.5,
      interactive: false,
      exportMode: false,
      theme: {},
      overrides: {},
      mediaBindings: [{ id: "vid-0", kind: "video", src: tokenVid }],
      script: "",
    };
    vm.runInNewContext(runtimeSrc, sandbox);

    assert.equal(vidEl.src, "");
    assert.equal(directImgEl.src, tokenCss);

    const msgHandlers = listeners.get("message") ?? [];
    assert.equal(msgHandlers.length, 1);

    const blob1 = new Blob([new Uint8Array([1, 2, 3])], { type: "video/mp4" });
    const blob2 = new Blob([new Uint8Array([4, 5, 6])], { type: "image/png" });

    msgHandlers[0]({
      source: {},
      data: { type: "od:blobs", blobs: { [tokenVid]: blob1 } },
    });
    assert.equal(createdUrls.length, 0);
    assert.equal(vidEl.src, "");

    msgHandlers[0]({
      source: parentWin,
      data: { type: "od:blobs", blobs: { [tokenVid]: blob1, [tokenCss]: blob2 } },
    });
    assert.deepEqual(createdUrls, ["blob:null/mock-1", "blob:null/mock-2"]);
    assert.equal(vidEl.src, "blob:null/mock-1");
    assert.equal(vidEl.loadCalls, 1);
    assert.equal(directImgEl.src, "blob:null/mock-2");
    assert.equal(userCssEl.textContent, '.hero { background-image: url("blob:null/mock-2"); }');

    msgHandlers[0]({
      source: parentWin,
      data: { type: "od:blobs", blobs: { [tokenVid]: blob1, [tokenCss]: blob2 } },
    });
    assert.equal(createdUrls.length, 2);

    for (const fn of listeners.get("pagehide") ?? []) fn({});
    assert.deepEqual(revokedUrls, ["blob:null/mock-1", "blob:null/mock-2"]);
  });
}

// Motion Run Store
{
  type MotionChatStreamParams = Parameters<typeof streamMotionDirectorChat>[0];

  interface DeferredStream {
    params: MotionChatStreamParams;
    signal?: AbortSignal;
    emit: (event: MotionChatStreamEvent) => void;
    resolve: () => void;
    reject: (err: unknown) => void;
  }

  function createControlledStreamFn() {
    const streams: DeferredStream[] = [];
    const fn = (
      params: MotionChatStreamParams,
      onEvent: (event: MotionChatStreamEvent) => void,
      signal?: AbortSignal,
    ): Promise<void> =>
      new Promise<void>((resolve, reject) => {
        const handleAbort = () => reject(new DOMException("Aborted", "AbortError"));
        if (signal?.aborted) {
          handleAbort();
          return;
        }
        signal?.addEventListener("abort", handleAbort, { once: true });
        streams.push({
          params,
          signal,
          emit: onEvent,
          resolve: () => {
            signal?.removeEventListener("abort", handleAbort);
            resolve();
          },
          reject: (err) => {
            signal?.removeEventListener("abort", handleAbort);
            reject(err);
          },
        });
      });
    return { fn, streams };
  }

  function makeTurn(id: string, prompt: string): QueuedMotionTurn {
    return {
      id,
      prompt,
      refs: [],
      styleKey: null,
      selectedIds: [],
      modelId: "test-model",
      thinking: "auto",
    };
  }

  function makeAiEnv(
    projectId: string,
    streamChatFn: ReturnType<typeof createControlledStreamFn>["fn"],
    persisted: MotionData[],
    persistResult: boolean | Error = true,
  ): MotionAiRunEnv {
    return {
      projectId,
      locale: "zh-CN",
      t: (key) => key,
      agentModels: [{ id: "test-model", modelId: "test-model" }],
      connectedInputs: [],
      connectedImages: [],
      connectedVideos: [],
      connectedAudios: [],
      stageScriptError: null,
      persistMotion: async (motion) => {
        if (persistResult instanceof Error) throw persistResult;
        persisted.push(motion);
        return persistResult;
      },
      streamChatFn,
    };
  }

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 6; i++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }

  test("3 Motion nodes stream AI concurrently, survive closing, stop independently, and auto-dequeue", async () => {
    const projectId = "proj-parallel-1";
    const keyA = motionRunKey(projectId, "node-a");
    const keyB = motionRunKey(projectId, "node-b");
    const keyC = motionRunKey(projectId, "node-c");

    const streamA = createControlledStreamFn();
    const streamB = createControlledStreamFn();
    const streamC = createControlledStreamFn();
    const persistedA: MotionData[] = [];
    const persistedB: MotionData[] = [];
    const persistedC: MotionData[] = [];

    attachMotionRun({ projectId, nodeId: "node-a", persistedMotion: defaultMotionData() });
    attachMotionRun({ projectId, nodeId: "node-b", persistedMotion: defaultMotionData() });
    attachMotionRun({ projectId, nodeId: "node-c", persistedMotion: defaultMotionData() });

    const envA = makeAiEnv(projectId, streamA.fn, persistedA);
    const envB = makeAiEnv(projectId, streamB.fn, persistedB);
    const envC = makeAiEnv(projectId, streamC.fn, persistedC);

    const runA = startMotionAiTurn(keyA, makeTurn("t-a1", "Build hero A"), envA);
    const runB = startMotionAiTurn(keyB, makeTurn("t-b1", "Build hero B"), envB);
    const runC = startMotionAiTurn(keyC, makeTurn("t-c1", "Build hero C"), envC);

    await flushMicrotasks();
    assert.equal(streamA.streams.length, 1);
    assert.equal(streamB.streams.length, 1);
    assert.equal(streamC.streams.length, 1);

    enqueueMotionAiTurn(keyA, makeTurn("t-a2", "Make title larger on A"));
    assert.equal(getMotionRunSnapshot(projectId, "node-a")?.queuedTurns.length, 1);

    detachMotionRunIfIdle(keyA);
    detachMotionRunIfIdle(keyB);
    detachMotionRunIfIdle(keyC);

    assert.equal(getMotionRunSnapshot(projectId, "node-a")?.generating, true);
    assert.equal(getMotionRunSnapshot(projectId, "node-b")?.generating, true);
    assert.equal(getMotionRunSnapshot(projectId, "node-c")?.generating, true);

    streamA.streams[0].emit({ type: "delta", text: "Designing A..." });
    streamB.streams[0].emit({ type: "delta", text: "Designing B..." });
    streamC.streams[0].emit({ type: "delta", text: "Designing C..." });
    streamC.streams[0].emit({
      type: "tool_start",
      id: "tool-c1",
      name: "replace_composition",
      arguments: { duration: 8 },
    });

    stopMotionAiTurn(keyB);
    await runB;
    await flushMicrotasks();

    assert.equal(getMotionRunSnapshot(projectId, "node-a")?.generating, true);
    assert.equal(getMotionRunSnapshot(projectId, "node-c")?.generating, true);
    assert.equal(streamB.streams[0].signal?.aborted, true);
    assert.equal(streamA.streams[0].signal?.aborted, false);
    assert.equal(streamC.streams[0].signal?.aborted, false);

    const reattachedC = attachMotionRun({
      projectId,
      nodeId: "node-c",
      persistedMotion: defaultMotionData(),
    });
    assert.equal(reattachedC.generating, true);
    assert.equal(reattachedC.chatMessages.at(-1)?.text, "Designing C...");
    assert.equal(reattachedC.chatMessages.at(-1)?.tools?.[0]?.name, "replace_composition");

    streamA.streams[0].emit({
      type: "web_update",
      duration: 9,
      web: {
        ...createEmptyMotionWebDoc(1920, 1080),
        html: '<div data-clip-id="a1" data-clip-name="Hero A">Hello A</div>',
      },
    });
    streamA.streams[0].emit({
      type: "done",
      webUpdated: true,
      modelId: "test-model",
      modelName: "test-model",
      toolCount: 1,
    });
    streamA.streams[0].resolve();
    await runA;
    await flushMicrotasks();

    assert.equal(persistedA.length, 1);
    assert.equal(persistedA[0].duration, 9);
    assert.match(persistedA[0].web?.html ?? "", /Hero A/);
    assert.equal(streamA.streams.length, 2);
    assert.equal(getMotionRunSnapshot(projectId, "node-a")?.generating, true);
    assert.equal(getMotionRunSnapshot(projectId, "node-a")?.queuedTurns.length, 0);

    streamA.streams[1].emit({ type: "delta", text: "Enlarged title A" });
    streamA.streams[1].emit({
      type: "done",
      webUpdated: false,
      modelId: "test-model",
      modelName: "test-model",
      toolCount: 0,
    });
    streamA.streams[1].resolve();

    streamC.streams[0].emit({
      type: "tool_end",
      id: "tool-c1",
      name: "replace_composition",
      status: "complete",
      summary: "Built C",
    });
    streamC.streams[0].emit({
      type: "done",
      webUpdated: false,
      modelId: "test-model",
      modelName: "test-model",
      toolCount: 1,
    });
    streamC.streams[0].resolve();
    await runC;
    await flushMicrotasks();

    assert.equal(persistedA.length, 2);
    assert.equal(persistedC.length, 1);
    abortMotionRun(projectId, "node-a");
    abortMotionRun(projectId, "node-b");
    abortMotionRun(projectId, "node-c");
  });

  test("Motion Run Store — motionRunKey / attachMotionRun", async () => {
    // parallel MP4 exports track independent progress and isolate cancellation
    {
      const projectId = "proj-parallel-export";
      const keyX = motionRunKey(projectId, "node-x");
      const keyY = motionRunKey(projectId, "node-y");

      attachMotionRun({ projectId, nodeId: "node-x", persistedMotion: defaultMotionData() });
      attachMotionRun({ projectId, nodeId: "node-y", persistedMotion: defaultMotionData() });

      const unsubX = subscribeMotionRun(keyX, () => {});
      const unsubY = subscribeMotionRun(keyY, () => {});

      const jobs: Array<{
        jobId: string;
        onProgress?: (f: number) => void;
        resolve: (v: { jobId: string }) => void;
        reject: (err: unknown) => void;
      }> = [];

      const publishedX: LinkedMediaResult[] = [];
      const publishedY: LinkedMediaResult[] = [];

      const makeExportEnv = (title: string, published: LinkedMediaResult[], jobId: string): MotionExportRunEnv => ({
        projectId,
        nodeTitle: title,
        t: (key) => key,
        persistMotion: async () => true,
        prepareRender: async () => async (result) => {
          published.push(result);
          return true;
        },
        runRenderJobFn: (_motion, opts) =>
          new Promise((resolve, reject) => {
            const onAbort = () => reject(new DOMException("Aborted", "AbortError"));
            opts?.signal?.addEventListener("abort", onAbort, { once: true });
            jobs.push({
              jobId,
              onProgress: opts?.onProgress,
              resolve: (val) => {
                opts?.signal?.removeEventListener("abort", onAbort);
                resolve(val);
              },
              reject: (err) => {
                opts?.signal?.removeEventListener("abort", onAbort);
                reject(err);
              },
            });
          }),
      });

      const expX = startMotionExport(keyX, "canvas", defaultMotionData(), makeExportEnv("X", publishedX, "job-x"));
      const expY = startMotionExport(keyY, "canvas", defaultMotionData(), makeExportEnv("Y", publishedY, "job-y"));
      await flushMicrotasks();

      assert.equal(jobs.length, 2);
      jobs[0].onProgress?.(0.35);
      jobs[1].onProgress?.(0.8);

      assert.equal(getMotionRunSnapshot(projectId, "node-x")?.renderProgress, 35);
      assert.equal(getMotionRunSnapshot(projectId, "node-y")?.renderProgress, 80);

      cancelMotionExport(keyX);
      await expX;
      assert.equal(getMotionRunSnapshot(projectId, "node-x")?.renderProgress, null);
      assert.equal(getMotionRunSnapshot(projectId, "node-y")?.renderProgress, 80);
      assert.equal(publishedX.length, 0);

      jobs[1].resolve({ jobId: "job-y" });
      await expY;
      assert.equal(publishedY.length, 1);
      assert.equal(publishedY[0].motionRenderJobId, "job-y");
      assert.equal(
        publishedY[0].src,
        `/api/creation/motion/render-jobs/job-y/video?projectId=${encodeURIComponent(projectId)}`,
      );
      assert.equal(getMotionRunSnapshot(projectId, "node-y")?.status, "motion.editor.renderDone");

      unsubX();
      unsubY();
      abortMotionRun(projectId, "node-x");
      abortMotionRun(projectId, "node-y");
    }
    // unpersisted background web_update is preserved on reopen and cleanup helpers abort removed nodes/projects
    {
      const projectId = "proj-cleanup";
      const keyKeep = motionRunKey(projectId, "node-keep");
      const keyDrop = motionRunKey(projectId, "node-drop");
      const keyFailSave = motionRunKey(projectId, "node-failsave");

      const streamKeep = createControlledStreamFn();
      const streamDrop = createControlledStreamFn();
      const streamFail = createControlledStreamFn();

      attachMotionRun({ projectId, nodeId: "node-keep", persistedMotion: defaultMotionData() });
      attachMotionRun({ projectId, nodeId: "node-drop", persistedMotion: defaultMotionData() });
      attachMotionRun({ projectId, nodeId: "node-failsave", persistedMotion: defaultMotionData() });

      const runKeep = startMotionAiTurn(keyKeep, makeTurn("k1", "Keep"), makeAiEnv(projectId, streamKeep.fn, []));
      const runDrop = startMotionAiTurn(keyDrop, makeTurn("d1", "Drop"), makeAiEnv(projectId, streamDrop.fn, []));
      const runFail = startMotionAiTurn(
        keyFailSave,
        makeTurn("f1", "FailSave"),
        makeAiEnv(projectId, streamFail.fn, [], new Error("disk full")),
      );
      await flushMicrotasks();

      streamFail.streams[0].emit({
        type: "web_update",
        duration: 11,
        web: {
          ...createEmptyMotionWebDoc(1920, 1080),
          html: '<div data-clip-id="f1">Unsaved Gem</div>',
        },
      });
      streamFail.streams[0].emit({
        type: "done",
        webUpdated: true,
        modelId: "test-model",
        modelName: "test-model",
        toolCount: 1,
      });
      streamFail.streams[0].resolve();
      await runFail;
      await flushMicrotasks();

      const reopenedFail = attachMotionRun({
        projectId,
        nodeId: "node-failsave",
        persistedMotion: defaultMotionData(),
      });
      assert.match(reopenedFail.draft.web?.html ?? "", /Unsaved Gem/);
      assert.equal(reopenedFail.actionError, "disk full");

      abortMotionRunsMissingNodes(projectId, new Set(["node-keep", "node-failsave"]));
      await runDrop;
      assert.equal(streamDrop.streams[0].signal?.aborted, true);
      assert.equal(streamKeep.streams[0].signal?.aborted, false);
      assert.equal(getMotionRunSnapshot(projectId, "node-drop"), null);
      assert.equal(getMotionRunSnapshot(projectId, "node-keep")?.generating, true);

      abortMotionRunsNotInProject("proj-other");
      await runKeep;
      assert.equal(streamKeep.streams[0].signal?.aborted, true);
      assert.equal(getMotionRunSnapshot(projectId, "node-keep"), null);
      assert.equal(getMotionRunSnapshot(projectId, "node-failsave"), null);
    }
  });

  test("Motion Run Store — auto-dequeue never flickers generating=false or drops queued turn on boundary detach, and discard clears unpersisted draft", async () => {
    // auto-dequeue never flickers generating=false or drops queued turn on boundary detach, and discard clears unpersisted draft
    {
      const projectId = "proj-edge-cases";
      const keyChain = motionRunKey(projectId, "node-chain");
      const keyErr = motionRunKey(projectId, "node-err");

      const streamChain = createControlledStreamFn();
      const streamErr = createControlledStreamFn();
      const persistedChain: MotionData[] = [];

      attachMotionRun({ projectId, nodeId: "node-chain", persistedMotion: defaultMotionData() });

      const observedGenerating: boolean[] = [];
      const unsub = subscribeMotionRun(keyChain, () => {
        const snap = getMotionRunSnapshot(projectId, "node-chain");
        observedGenerating.push(Boolean(snap?.generating));
        if (snap && snap.queuedTurns.length === 0) {
          detachMotionRunIfIdle(keyChain);
        }
      });

      const run1 = startMotionAiTurn(
        keyChain,
        makeTurn("c1", "Turn 1"),
        makeAiEnv(projectId, streamChain.fn, persistedChain),
      );
      await flushMicrotasks();
      enqueueMotionAiTurn(keyChain, makeTurn("c2", "Turn 2"));

      streamChain.streams[0].emit({ type: "delta", text: "Turn 1 ok" });
      streamChain.streams[0].emit({
        type: "done",
        webUpdated: false,
        modelId: "test-model",
        modelName: "test-model",
        toolCount: 0,
      });
      streamChain.streams[0].resolve();
      await run1;
      await flushMicrotasks();

      assert.equal(streamChain.streams.length, 2, "Queued turn 2 must NOT be dropped at handoff boundary");
      assert.equal(
        observedGenerating.every((g) => g === true),
        true,
        `Expected continuous generating=true during auto-dequeue, saw: ${JSON.stringify(observedGenerating)}`,
      );

      streamChain.streams[1].emit({ type: "delta", text: "Turn 2 ok" });
      streamChain.streams[1].emit({
        type: "done",
        webUpdated: false,
        modelId: "test-model",
        modelName: "test-model",
        toolCount: 0,
      });
      streamChain.streams[1].resolve();
      await flushMicrotasks();
      unsub();
      assert.equal(persistedChain.length, 2);
      assert.equal(getMotionRunSnapshot(projectId, "node-chain"), null);
      abortMotionRun(projectId, "node-chain");

      attachMotionRun({ projectId, nodeId: "node-err", persistedMotion: defaultMotionData() });
      let persistStarted = false;
      let persistFinished = false;
      const errEnv: MotionAiRunEnv = {
        ...makeAiEnv(projectId, streamErr.fn, []),
        persistMotion: async () => {
          persistStarted = true;
          await new Promise((r) => setTimeout(r, 15));
          persistFinished = true;
          return false;
        },
      };
      const runErr = startMotionAiTurn(keyErr, makeTurn("e1", "Boom"), errEnv);
      await flushMicrotasks();
      streamErr.streams[0].reject(new Error("upstream 503"));
      await runErr;
      assert.equal(persistStarted, true);
      assert.equal(persistFinished, true, "catch block must await persistMotion before finishing");

      const reopened = attachMotionRun({
        projectId,
        nodeId: "node-err",
        persistedMotion: defaultMotionData(),
      });
      assert.equal(reopened.actionError, "upstream 503");

      discardMotionRunIfIdle(keyErr);
      assert.equal(getMotionRunSnapshot(projectId, "node-err"), null);
      const fresh = attachMotionRun({
        projectId,
        nodeId: "node-err",
        persistedMotion: defaultMotionData(),
      });
      assert.equal(fresh.actionError, null);
      abortMotionRun(projectId, "node-err");
    }
    // reattaching after idle detach notifies subscribers and accepts subsequent draft updates
    {
      const projectId = "proj-strict-remount";
      const nodeId = "node-strict";
      const key = motionRunKey(projectId, nodeId);

      attachMotionRun({ projectId, nodeId, persistedMotion: defaultMotionData() });
      detachMotionRunIfIdle(key);
      assert.equal(getMotionRunSnapshot(projectId, nodeId), null);

      let notifications = 0;
      const unsub = subscribeMotionRun(key, () => {
        notifications += 1;
      });
      try {
        attachMotionRun({
          projectId,
          nodeId,
          persistedMotion: defaultMotionData(),
          notify: true,
        });
        assert.equal(notifications, 1);
        const updated = updateMotionRun(key, (prev) => ({
          ...prev,
          draft: { ...prev.draft, duration: 10 },
        }));
        assert.equal(updated?.draft.duration, 10);
        assert.equal(getMotionRunSnapshot(projectId, nodeId)?.draft.duration, 10);
        assert.equal(notifications, 2);
      } finally {
        unsub();
        abortMotionRun(projectId, nodeId);
      }
    }
  });

  test("resetMotionConversation preserves chatMessages and queuedTurns through reopen on save failure and clears on retry", async () => {
    const projectId = "proj-new-chat-fail";
    const nodeId = "node-new-chat";
    const key = motionRunKey(projectId, nodeId);
    const initialPersisted: MotionData = {
      ...defaultMotionData(),
      chatHistory: [
        { id: "m1", role: "user", text: "Keep this conversation", status: "complete" },
        { id: "m2", role: "assistant", text: "Created intro motion", status: "complete" },
      ],
    };

    try {
      attachMotionRun({ projectId, nodeId, persistedMotion: initialPersisted });
      enqueueMotionAiTurn(key, makeTurn("q-keep", "Queued follow-up"));

      const failedFalse = await resetMotionConversation(key, {
        nextPrompt: "",
        persistMotion: async () => false,
        failureMessage: "Could not save the new conversation. Please retry.",
      });
      assert.equal(failedFalse, false);
      const snapAfterFalse = getMotionRunSnapshot(projectId, nodeId);
      assert.equal(snapAfterFalse?.chatMessages.length, 2);
      assert.equal(snapAfterFalse?.chatMessages[0]?.text, "Keep this conversation");
      assert.equal(snapAfterFalse?.queuedTurns.length, 1);
      assert.equal(snapAfterFalse?.draft.chatHistory?.length, 2);
      assert.equal(snapAfterFalse?.actionError, "Could not save the new conversation. Please retry.");

      const failedThrow = await resetMotionConversation(key, {
        nextPrompt: "",
        persistMotion: async () => {
          throw new Error("storage write rejected");
        },
        failureMessage: "Could not save the new conversation. Please retry.",
      });
      assert.equal(failedThrow, false);
      const snapAfterThrow = getMotionRunSnapshot(projectId, nodeId);
      assert.equal(snapAfterThrow?.chatMessages.length, 2);
      assert.equal(snapAfterThrow?.queuedTurns.length, 1);
      assert.equal(snapAfterThrow?.actionError, "storage write rejected");

      detachMotionRunIfIdle(key);
      const reopenedWithQueue = attachMotionRun({
        projectId,
        nodeId,
        persistedMotion: initialPersisted,
      });
      assert.equal(reopenedWithQueue.chatMessages.length, 2);
      assert.equal(reopenedWithQueue.queuedTurns.length, 1);

      updateMotionRun(key, (prev) => ({ ...prev, queuedTurns: [] }));
      detachMotionRunIfIdle(key);
      assert.equal(getMotionRunSnapshot(projectId, nodeId), null);
      const reopenedFromDisk = attachMotionRun({
        projectId,
        nodeId,
        persistedMotion: initialPersisted,
      });
      assert.equal(reopenedFromDisk.chatMessages.length, 2);
      assert.equal(reopenedFromDisk.chatMessages[0]?.text, "Keep this conversation");

      let persistedOnRetry: MotionData | null = null;
      const retryOk = await resetMotionConversation(key, {
        nextPrompt: "default prompt",
        persistMotion: async (motion) => {
          persistedOnRetry = motion;
          return true;
        },
        failureMessage: "Could not save the new conversation. Please retry.",
      });
      assert.equal(retryOk, true);
      assert.ok(persistedOnRetry);
      assert.equal((persistedOnRetry as MotionData).chatHistory, undefined);
      const snapAfterRetry = getMotionRunSnapshot(projectId, nodeId);
      assert.equal(snapAfterRetry?.chatMessages.length, 0);
      assert.equal(snapAfterRetry?.queuedTurns.length, 0);
      assert.equal(snapAfterRetry?.aiPrompt, "default prompt");
      assert.equal(snapAfterRetry?.actionError, null);

      detachMotionRunIfIdle(key);
      const reopenedCleared = attachMotionRun({
        projectId,
        nodeId,
        persistedMotion: persistedOnRetry as MotionData,
      });
      assert.equal(reopenedCleared.chatMessages.length, 0);
    } finally {
      abortMotionRun(projectId, nodeId);
    }
  });

  test("motion canvas boundary, archive/clipboard URL rewriting, uncommitted edits on new-chat, export failure, and localized tool summaries", async () => {
    const { sameNodeData, nodeResources, motionError } = await import("../../../apps/web/src/features/canvas/dataBoundary.ts");
    const { applyCommand } = await import("../../../apps/web/src/features/providers/model.ts");
    const { captureClipboardMedia, transferClipboardMedia } = await import("../../../apps/web/src/features/canvas/clipboardMedia.ts");
    const { buildCanvasArchive, readCanvasArchive } = await import("../../../apps/web/src/features/library/canvasArchive.ts");
    const { localizeToolSummary } = await import("../../../apps/web/src/features/motion/motionPresets.ts");
    const { translate } = await import("../../../apps/web/src/i18n/messages.ts");

    const baseMotion: MotionData = {
      ...defaultMotionData(),
      duration: 6,
      inputs: [
        {
          id: "slot-1",
          resource: {
            id: "node:img-1",
            nodeId: "img-1",
            assetId: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee",
            kind: "image",
            title: "Hero",
            src: "/api/creation/projects/11111111-2222-3333-4444-555555555555/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/content",
            mimeType: "image/png",
          },
        },
      ],
      web: {
        version: 1,
        baseWidth: 1920,
        baseHeight: 1080,
        theme: { background: "#0B1120", accentColor: "#D6A85A", textColor: "#F2F5FA" },
        html: '<div data-clip-id="c1"><img data-media-slot="slot-1" src="/api/creation/projects/11111111-2222-3333-4444-555555555555/assets/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee/content" /></div>',
        css: "",
      },
    };

    assert.equal(
      sameNodeData(
        { kind: "motion", title: "M1", prompt: "", motion: baseMotion },
        { kind: "motion", title: "M1", prompt: "", motion: { ...baseMotion, duration: 10 } },
      ),
      false,
    );
    assert.equal(nodeResources({ kind: "motion", title: "M1", prompt: "", motion: baseMotion }).length, 1);
    assert.notEqual(
      motionError({
        ...baseMotion,
        web: { ...baseMotion.web!, script: "x".repeat(65537) },
      }),
      null,
    );

    const prunedDoc = applyCommand(
      {
        version: 1,
        id: "doc-1",
        title: "T",
        viewport: { x: 0, y: 0, zoom: 1 },
        settings: {} as never,
        nodes: [
          {
            id: "img-1",
            type: "image",
            position: { x: 0, y: 0 },
            width: 320,
            height: 180,
            data: { kind: "image", title: "Img", prompt: "", src: "data:image/png;base64,iVBORw0KGgo=" },
          },
          {
            id: "mot-1",
            type: "motion",
            position: { x: 200, y: 0 },
            width: 320,
            height: 180,
            data: { kind: "motion", title: "M1", prompt: "", motion: baseMotion },
          },
        ],
        edges: [
          { id: "e-1", source: "img-1", target: "mot-1", intent: "assembly_input", assemblySlotId: "slot-1" },
        ],
      },
      {
        type: "update-node",
        id: "mot-1",
        patch: { data: { motion: { ...baseMotion, inputs: [] } } },
      },
    );
    assert.equal(prunedDoc.edges.length, 0);

    const tinyPng = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const fragment = {
      nodes: [
        {
          id: "mot-1",
          type: "motion" as const,
          position: { x: 0, y: 0 },
          width: 320,
          height: 180,
          data: { kind: "motion" as const, title: "M1", prompt: "", motion: baseMotion },
        },
      ],
      edges: [],
    };
    const captured = captureClipboardMedia("proj-old", fragment, {
      read: async () => new Blob([tinyPng], { type: "image/png" }),
    });
    const transferred = await transferClipboardMedia(fragment, captured, "proj-new", async () => ({
      assetId: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff",
      src: "/api/creation/projects/22222222-3333-4444-5555-666666666666/assets/bbbbbbbb-cccc-dddd-eeee-ffffffffffff/content",
    }));
    assert.equal(
      transferred.nodes[0]?.data.motion?.web?.html.includes("22222222-3333-4444-5555-666666666666"),
      true,
    );
    assert.equal(
      transferred.nodes[0]?.data.motion?.web?.html.includes("11111111-2222-3333-4444-555555555555"),
      false,
    );

    const archived = await buildCanvasArchive(
      {
        version: 1,
        id: "doc-arch",
        title: "Arch",
        viewport: { x: 0, y: 0, zoom: 1 },
        settings: {
          mode: "image",
          model: "",
          prompt: "",
          aspectRatio: "16:9",
          resolution: "1K",
          durationSeconds: 5,
          audioEnabled: false,
          videoMode: "first-last",
          count: 1,
        },
        nodes: fragment.nodes,
        edges: [],
      },
      { read: async () => new Blob([tinyPng], { type: "image/png" }) },
    );
    const restored = await readCanvasArchive(archived.blob);
    assert.equal(
      restored.document.nodes[0]?.data.motion?.web?.html.includes("data:image/png;base64,"),
      true,
    );

    const pid = "proj-uncommitted";
    const nid = "node-uncommitted";
    const rKey = motionRunKey(pid, nid);
    try {
      attachMotionRun({
        projectId: pid,
        nodeId: nid,
        persistedMotion: {
          ...defaultMotionData(),
          duration: 8,
          chatHistory: [{ id: "m1", role: "user", text: "Old msg", status: "complete" }],
        },
      });
      updateMotionRun(rKey, (prev) => ({ ...prev, draft: { ...prev.draft, duration: 14 } }));
      let savedByNewChat: MotionData | null = null;
      const okReset = await resetMotionConversation(rKey, {
        nextPrompt: "",
        persistMotion: async (m) => {
          savedByNewChat = m;
          return true;
        },
        failureMessage: "fail",
      });
      assert.equal(okReset, true);
      assert.equal((savedByNewChat as MotionData | null)?.duration, 8);
      assert.equal(getMotionRunSnapshot(pid, nid)?.draft.duration, 14);

      enqueueMotionAiTurn(rKey, makeTurn("q-idle", "Paused queue"));
      assert.equal(getMotionRunSnapshot(pid, nid)?.generating, false);
      discardMotionRunIfIdle(rKey);
      assert.equal(getMotionRunSnapshot(pid, nid), null);

      attachMotionRun({ projectId: pid, nodeId: nid, persistedMotion: defaultMotionData() });
      await startMotionExport(rKey, "canvas", defaultMotionData(), {
        projectId: pid,
        nodeTitle: "M1",
        t: (k) => translate("en-US", k),
        persistMotion: async () => true,
        prepareRender: async () => async () => false,
        runRenderJobFn: async () => ({ jobId: "j-pub-fail" }),
      });
      assert.equal(
        getMotionRunSnapshot(pid, nid)?.actionError,
        translate("en-US", "motion.editor.saveFailed"),
      );
    } finally {
      abortMotionRun(pid, nid);
    }

    assert.equal(
      localizeToolSummary("hero-1 (replaced)", (k, p) => translate("zh-CN", k, p)),
      "hero-1（已替换）",
    );
    assert.equal(
      localizeToolSummary("no changes", (k, p) => translate("zh-CN", k, p)),
      "无变更",
    );
    assert.equal(
      localizeToolSummary("5789 chars · github", (k, p) => translate("zh-CN", k, p)),
      "5789 字符 · github",
    );
    assert.equal(
      localizeToolSummary("5789 chars · github", (k, p) => translate("en-US", k, p)),
      "5789 chars · github",
    );
    assert.equal(
      localizeToolSummary("fetch failed", (k, p) => translate("zh-CN", k, p)),
      "读取网页失败",
    );
    assert.equal(
      localizeToolSummary("fetch failed", (k, p) => translate("en-US", k, p)),
      "fetch failed",
    );
    assert.equal(translate("zh-CN", "motion.chat.tool.web_fetch"), "读取网页内容");
    assert.equal(translate("en-US", "motion.chat.tool.web_fetch"), "Fetch web page");
  });
}

// Motion Timeline Layout
{
  function makeClip(
    id: string,
    start: number,
    end: number,
    overrides: Partial<MotionWebClipInfo> = {},
  ): MotionWebClipInfo {
    return {
      id,
      name: overrides.name ?? id,
      track: overrides.track ?? "motion",
      tag: "div",
      start,
      end,
      hasExplicitEnd: true,
      enterEffect: "fade",
      enterDuration: 0.3,
      exitEffect: "fade",
      exitDuration: 0.2,
      loopEffect: "none",
      text: "",
      isTextEditable: false,
      isMedia: false,
      mediaStartOffset: 0,
      sourceOffset: 0,
      fit: "cover",
      dx: 0,
      dy: 0,
      scale: 1,
      rotation: 0,
      opacity: 1,
      hidden: false,
      locked: false,
      zIndex: 1,
      orderIndex: overrides.orderIndex ?? 0,
      ...overrides,
    };
  }

  function makeCrossfadeDoc13Clips(): MotionWebClipInfo[] {
    return [
      makeClip("build", 0.0, 2.55, { orderIndex: 0 }),
      makeClip("palette", 2.45, 3.8, { orderIndex: 1 }),
      makeClip("phone", 3.7, 4.62, { orderIndex: 2 }),
      makeClip("card", 4.54, 5.44, { orderIndex: 3 }),
      makeClip("tag", 5.38, 6.26, { orderIndex: 4 }),
      makeClip("finale", 6.22, 8.0, { orderIndex: 5 }),
    ];
  }

  test("Motion Timeline Layout — computeTimelineVisualBounds", () => {
    // Bug 1: crossfade motion-summary segments split at midpoints with >= 2px gutter and zero overlap
    {
      const clips = makeCrossfadeDoc13Clips();
      const segments = buildMotionSummarySegments(clips.map(toPackedClip), clips, 8.0, "Motion Scene");
      assert.equal(segments.length, 6);

      assert.equal(segments[0].start, 0.0);
      assert.equal(segments[0].end, 2.55);
      assert.equal(segments[1].start, 2.45);
      assert.equal(segments[1].end, 3.8);

      for (const pxPerSec of [36, 84, 140]) {
        const bounds = computeTimelineVisualBounds(segments, pxPerSec, 28, 2);
        assert.equal(bounds.length, 6);

        assert.ok(Math.abs(bounds[0].visEnd - 2.5) < 1e-6);
        assert.ok(Math.abs(bounds[1].visStart - 2.5) < 1e-6);
        assert.ok(Math.abs(bounds[1].visEnd - 3.75) < 1e-6);
        assert.ok(Math.abs(bounds[2].visStart - 3.75) < 1e-6);
        assert.ok(Math.abs(bounds[2].visEnd - 4.58) < 1e-6);
        assert.ok(Math.abs(bounds[3].visStart - 4.58) < 1e-6);
        assert.ok(Math.abs(bounds[3].visEnd - 5.41) < 1e-6);
        assert.ok(Math.abs(bounds[4].visStart - 5.41) < 1e-6);
        assert.ok(Math.abs(bounds[4].visEnd - 6.24) < 1e-6);
        assert.ok(Math.abs(bounds[5].visStart - 6.24) < 1e-6);

        for (let i = 0; i < bounds.length - 1; i++) {
          const rightEdge = bounds[i].leftPx + bounds[i].widthPx;
          const nextLeft = bounds[i + 1].leftPx;
          assert.ok(
            nextLeft - rightEdge >= 2 - 1e-6,
            `pxPerSec=${pxPerSec} seg ${i} -> ${i + 1}: expected >= 2px gutter, got ${nextLeft - rightEdge}`,
          );
        }
      }
    }
    // Bug 1: clips visual bounds enforce 2px gutter on butt-jointed & short clips without shrinking gapped clips
    {
      const items = [
        { start: 0, end: 0.15 },
        { start: 0.15, end: 2.0 },
        { start: 2.0, end: 3.0 },
        { start: 4.5, end: 6.0 },
      ];
      const bounds = computeTimelineVisualBounds(items, 36, 18, 2);

      assert.ok(Math.abs(bounds[0].leftPx + bounds[0].widthPx - (bounds[1].leftPx - 2)) < 1e-6);
      assert.ok(Math.abs(bounds[1].leftPx + bounds[1].widthPx - (bounds[2].leftPx - 2)) < 1e-6);
      assert.ok(Math.abs(bounds[2].widthPx - 36) < 1e-6);
      assert.ok(bounds[3].leftPx - (bounds[2].leftPx + bounds[2].widthPx) >= 54 - 1e-6);
    }
    // Bug 1: selecting a crossfading clip hides only its own segment and aligns inline clip cleanly between neighbors
    {
      const clips = makeCrossfadeDoc13Clips();
      const segments = buildMotionSummarySegments(clips.map(toPackedClip), clips, 8.0, "Motion Scene");
      const segBounds = computeTimelineVisualBounds(segments, 84, 28, 2);

      assert.equal(shouldSuppressSummarySegment(segments[0], "palette"), false);
      assert.equal(shouldSuppressSummarySegment(segments[1], "palette"), true);
      assert.equal(shouldSuppressSummarySegment(segments[2], "palette"), false);

      const selectedPalette = toPackedClip(clips[1]);
      const selectedBounds = computeSelectedMotionClipVisualBounds(
        selectedPalette,
        segments,
        segBounds,
        84,
        18,
        2,
      );

      const buildRight = segBounds[0].leftPx + segBounds[0].widthPx;
      const phoneLeft = segBounds[2].leftPx;
      assert.ok(selectedBounds.leftPx - buildRight >= 2 - 1e-6);
      assert.ok(phoneLeft - (selectedBounds.leftPx + selectedBounds.widthPx) >= 2 - 1e-6);

      for (const seg of segments) {
        assert.equal(shouldSuppressSummarySegment(seg, "bg-persistent"), false);
      }
    }
  });

  test("Motion Timeline Layout — toPackedClip / makeClip", () => {
    // Bug 2a & 2b: probeY uses visual center, tightens edge shortcuts, widens merge band, and falls back no-op edge insert to merge
    {
      const measured: MeasuredRowRect[] = [
        { rowIndex: 0, top: 100, bottom: 120, height: 20 },
        { rowIndex: 1, top: 123, bottom: 143, height: 20 },
      ];
      const rowsData: VerticalDropRowInfo[] = [
        {
          mode: "motion-summary",
          kind: "visual",
          clips: [toPackedClip(makeClip("build", 0, 2.55))],
        },
        {
          mode: "clips",
          kind: "visual",
          clips: [toPackedClip(makeClip("palette", 2.45, 3.8))],
        },
      ];
      const drag: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["palette"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 1,
        lastStart: 2.45,
        lastEnd: 3.8,
      };

      const grabOffsetY = 125 - 133;
      const probeY = computeVerticalProbeY(102, grabOffsetY);
      assert.equal(probeY, 110);

      const centerTarget = computeVerticalDropTargetFromGeometry({
        probeY,
        tracksTop: 100,
        measured,
        rowsData,
        drag,
        layersExpanded: false,
      });
      assert.deepEqual(centerTarget, { kind: "merge", targetRowIndex: 0 });

      const upperBandTarget = computeVerticalDropTargetFromGeometry({
        probeY: 104,
        tracksTop: 100,
        measured,
        rowsData,
        drag,
        layersExpanded: false,
      });
      assert.deepEqual(upperBandTarget, { kind: "merge", targetRowIndex: 0 });

      const bottomEdgeFallback = computeVerticalDropTargetFromGeometry({
        probeY: 119,
        tracksTop: 100,
        measured,
        rowsData,
        drag,
        layersExpanded: false,
      });
      assert.deepEqual(bottomEdgeFallback, { kind: "merge", targetRowIndex: 0 });

      const aboveFirst = computeVerticalDropTargetFromGeometry({
        probeY: 98,
        tracksTop: 100,
        measured,
        rowsData,
        drag,
        layersExpanded: false,
      });
      assert.equal(aboveFirst?.kind, "insert");
      if (aboveFirst?.kind === "insert") {
        assert.equal(aboveFirst.insertIndex, 0);
      }

      const dragRow0Down: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["build"],
        clipKind: "visual",
        origRowIndex: 0,
        origRowClipCount: 1,
        lastStart: 0,
        lastEnd: 2.55,
      };
      const topEdgeFallback = computeVerticalDropTargetFromGeometry({
        probeY: 124,
        tracksTop: 100,
        measured,
        rowsData,
        drag: dragRow0Down,
        layersExpanded: false,
      });
      assert.deepEqual(topEdgeFallback, { kind: "merge", targetRowIndex: 1 });
    }
    // Bug 2c: compact mode allows visual-to-visual merge-back onto demoted clips rows for both move and move-segment
    {
      const demotedVisualRow: VerticalDropRowInfo = {
        mode: "clips",
        kind: "visual",
        clips: [
          toPackedClip(makeClip("build", 0, 2.55)),
          toPackedClip(makeClip("phone", 3.7, 4.62)),
        ],
      };

      const dragMove: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["palette"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 1,
        lastStart: 2.45,
        lastEnd: 3.8,
      };
      assert.equal(canMergeIntoRow(demotedVisualRow, 0, dragMove, new Set(["palette"]), false), true);

      const dragBg: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["bg"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 1,
        lastStart: 0,
        lastEnd: 8.0,
      };
      assert.equal(canMergeIntoRow(demotedVisualRow, 0, dragBg, new Set(["bg"]), false), true);

      const dragSegment: VerticalDropDragInfo = {
        mode: "move-segment",
        clipIds: ["palette", "phone"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 2,
        lastStart: 2.45,
        lastEnd: 4.62,
      };
      assert.equal(
        canMergeIntoRow(demotedVisualRow, 0, dragSegment, new Set(["palette", "phone"]), false),
        true,
      );

      const textRow: VerticalDropRowInfo = {
        mode: "clips",
        kind: "text",
        clips: [toPackedClip(makeClip("t1", 0, 2.0, { track: "text" }))],
      };
      assert.equal(canMergeIntoRow(textRow, 0, dragMove, new Set(["palette"]), false), false);
    }
  });

  test("Motion Timeline Layout — Bug 2c: expanded mode merges crossfading visual clips (<= 0.15s) cleanly without bouncing out into a separate lane", () => {
    // Bug 2c: expanded mode merges crossfading visual clips (<= 0.15s) cleanly without bouncing out into a separate lane
    {
      const clips = makeCrossfadeDoc13Clips();

      assert.equal(clipsCrossfadeSafeCollide({ start: 0, end: 2.55 }, { start: 2.45, end: 3.8 }), false);
      assert.equal(clipsCrossfadeSafeCollide({ start: 0, end: 2.55 }, { start: 2.4, end: 3.8 }), false);
      assert.equal(clipsCrossfadeSafeCollide({ start: 0, end: 2.55 }, { start: 2.2, end: 3.8 }), true);
      assert.equal(clipsCrossfadeSafeCollide({ start: 0, end: 8.0 }, { start: 2.45, end: 3.8 }), true);

      const initialLanes = packClipsIntoLanes(clips);
      assert.equal(initialLanes.length, 1);
      assert.equal(initialLanes[0].clips.length, 6);

      const textClip = makeClip("headline", 0.2, 2.0, { track: "text", orderIndex: 6, lane: 2 });
      const splitClips = [
        ...clips.map((c) => ({ ...c, lane: c.id === "palette" ? 1 : 0 })),
        textClip,
      ];
      const splitLanes = packClipsIntoLanes(splitClips);
      assert.equal(splitLanes.length, 3);
      assert.equal(splitLanes[0].key, "lane-0-0");
      assert.equal(splitLanes[1].key, "lane-1-0");

      const expandedRows: VerticalDropRowInfo[] = splitLanes.map((l) => ({
        mode: "clips",
        kind: l.kind,
        clips: l.clips,
      }));
      const dragBack: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["palette"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 1,
        lastStart: 2.45,
        lastEnd: 3.8,
      };
      assert.equal(canMergeIntoRow(expandedRows[0], 0, dragBack, new Set(["palette"]), true), true);

      const patches = buildVerticalDropLanePatches(
        splitLanes,
        [0, 1, 2],
        ["palette"],
        { kind: "merge", targetRowIndex: 0 },
      );
      const patchMap = new Map(patches.map((p) => [p.id, p.patch.lane]));
      const mergedClips = splitClips.map((c) => ({ ...c, lane: patchMap.get(c.id) }));
      const mergedLanes = packClipsIntoLanes(mergedClips);
      assert.equal(mergedLanes.length, 2);
      assert.equal(mergedLanes[0].kind, "visual");
      assert.equal(mergedLanes[0].clips.length, 6);
      assert.equal(mergedLanes[1].kind, "text");

      const overlayDrag: VerticalDropDragInfo = {
        mode: "move",
        clipIds: ["bg"],
        clipKind: "visual",
        origRowIndex: 1,
        origRowClipCount: 1,
        lastStart: 0,
        lastEnd: 8.0,
      };
      assert.equal(canMergeIntoRow(expandedRows[0], 0, overlayDrag, new Set(["bg"]), true), false);
    }
    // Bug 2d: vertical lane drag axis-locks horizontal shifting and explicit lane keys stay stable
    {
      const step1 = resolveMoveDragAxes({
        mode: "move",
        verticalActive: false,
        horizontalUnlocked: false,
        dxPx: 2,
        dyPx: -8,
      });
      assert.equal(step1.verticalActive, true);
      assert.equal(step1.verticalJustActivated, true);
      assert.equal(step1.horizontalUnlocked, false);

      const step2 = resolveMoveDragAxes({
        mode: "move",
        verticalActive: step1.verticalActive,
        horizontalUnlocked: step1.horizontalUnlocked,
        dxPx: 28,
        dyPx: -34,
      });
      assert.equal(step2.verticalActive, true);
      assert.equal(step2.horizontalUnlocked, false);

      const horiz = resolveMoveDragAxes({
        mode: "move",
        verticalActive: false,
        horizontalUnlocked: false,
        dxPx: 10,
        dyPx: 2,
      });
      assert.equal(horiz.horizontalUnlocked, true);
      assert.equal(horiz.verticalActive, false);

      const laneBefore = buildCompactTimelineRows(
        [
          makeClip("a", 0, 1.5, { lane: 0, orderIndex: 0 }),
          makeClip("b", 2.0, 3.5, { lane: 0, orderIndex: 1 }),
          makeClip("c", 0, 2.0, { lane: 1, orderIndex: 2 }),
        ],
        [],
        6,
        "Motion",
      );
      const laneAfterSwap = buildCompactTimelineRows(
        [
          makeClip("a", 4.0, 5.5, { lane: 0, orderIndex: 0 }),
          makeClip("b", 0.5, 2.0, { lane: 0, orderIndex: 1 }),
          makeClip("c", 0, 2.0, { lane: 1, orderIndex: 2 }),
        ],
        [],
        6,
        "Motion",
      );
      assert.equal(laneBefore[0].id, "compact-lane-0-0");
      assert.equal(laneAfterSwap[0].id, "compact-lane-0-0");
    }
    // Bug 2e: collapsing all clips back into a single bucket clears explicit lane overrides (lane: undefined)
    {
      const clips = makeCrossfadeDoc13Clips();
      const splitRows = [
        { clips: clips.filter((c) => c.id !== "palette").map(toPackedClip) },
        { clips: [toPackedClip(clips[1])] },
      ];

      const collapsePatches = buildVerticalDropLanePatches(
        splitRows,
        [0, 1],
        ["palette"],
        { kind: "merge", targetRowIndex: 0 },
      );
      assert.equal(collapsePatches.length, 6);
      for (const entry of collapsePatches) {
        assert.equal("lane" in entry.patch, true);
        assert.equal(entry.patch.lane, undefined);
      }

      const splitPatches = buildVerticalDropLanePatches(
        [{ clips: clips.map(toPackedClip) }],
        [0],
        ["palette"],
        { kind: "insert", insertIndex: 1, beamTopPx: 34 },
      );
      assert.equal(splitPatches.length, 6);
      const byId = new Map(splitPatches.map((p) => [p.id, p.patch.lane]));
      assert.equal(byId.get("build"), 0);
      assert.equal(byId.get("palette"), 1);
    }
  });
}
