import assert from "node:assert/strict";
import test from "node:test";
import {
  createNode,
  createDocument,
  applyCommand,
  type TimelineData,
  type TimelineTextOverlayView,
} from "../../../apps/web/src/features/providers/model.ts";
import {
  addTimelineClip,
  exportTimeline,
  importTimeline,
  moveTimelineClip,
  placeTimelineClip,
  addAudioTrack,
  splitTimelineClip,
  timelineDuration,
  timelineSegments,
  trimTimelineClip,
  updateTimelineClip,
  removeTimelineClip,
  removeTimelineAsset,
  retainTimelineAsset,
  snapTimelineTime,
  timelineRulerStep,
  timelineLibraryResources,
} from "../../../apps/web/src/features/timeline/timeline.ts";
import { crc32 } from "node:zlib";
import { readFileSync } from "node:fs";
import {
  createTimelineZip,
  exportTimelineFcpxml,
  exportTimelinePackage,
  fcpxmlTime,
  timelineExportAssets,
} from "../../../apps/web/src/features/timeline/timelineExport.ts";
import {
  copyTimeline,
  timelineError,
  nodeResources,
  sameNodeData,
  parseNodeData,
} from "../../../apps/web/src/features/canvas/dataBoundary.ts";
import { serializeDocument, parseDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import { createHistory, recordChange, undo, redo } from "../../../apps/web/src/features/canvas/history.ts";
import { tNow } from "../../../apps/web/src/i18n/messages.ts";
import * as text from "../../../apps/web/src/features/timeline/timelineText.ts";
import { layoutTimelineText } from "../../../apps/web/src/features/timeline/timelineTextLayout.ts";

// Canvas Timeline
test("Canvas Timeline — sequence / placeTimelineClip", () => {
  // dragging visuals uses original midpoints, preserves trims, and ignores a drop in place
  {
    const original = sequence();
    const [first, second] = original.tracks[0]!.clips;
    assert.equal(placeTimelineClip(original, first!.id, "visual", 3), original);
    const moved = placeTimelineClip(original, first!.id, "visual", 10);
    assert.deepEqual(moved.tracks[0]!.clips, [second, first]);
    assert.deepEqual(
      timelineSegments(moved).map((s) => [s.start, s.end]),
      [
        [0, 5],
        [5, 10],
      ],
    );
    assert.deepEqual(placeTimelineClip(moved, first!.id, "visual", 0), original);
  }
  // audio drops move in time, snap to frames, cross empty tracks and survive serialization
  {
    const original = addAudioTrack(
      addTimelineClip(sequence(), {
        id: "sound",
        title: "sound",
        kind: "audio",
        durationSeconds: 3,
      }),
    );
    const audio = original.tracks[1]!.clips[0]!;
    const target = original.tracks[2]!.id;
    const placed = placeTimelineClip(original, audio.id, target, 2.017);
    assert.equal(placed.tracks[1]!.clips.length, 0);
    assert.deepEqual(placed.tracks[2]!.clips, [{ ...audio, start: 61 / 30 }]);
    assert.equal(original.tracks[1]!.clips[0]!.start, 0);
    assert.equal(placeTimelineClip(placed, audio.id, target, 61 / 30), placed);
    const clamped = placeTimelineClip(placed, audio.id, target, -10);
    assert.equal(clamped.tracks[2]!.clips[0]!.start, 0);
    assert.deepEqual(importTimeline(exportTimeline(placed, "drag")), placed);
  }
  // invalid audio drops cannot overlap, change media type, or damage the original
  {
    let original = addTimelineClip(sequence(), {
      id: "a",
      title: "a",
      kind: "audio",
      durationSeconds: 3,
    });
    original = addTimelineClip(original, {
      id: "b",
      title: "b",
      kind: "audio",
      durationSeconds: 2,
    });
    const track = original.tracks[1]!;
    const clip = track.clips[1]!;
    assert.throws(
      () => placeTimelineClip(original, clip.id, track.id, 1),
      /重叠/,
    );
    assert.throws(
      () => placeTimelineClip(original, clip.id, "visual", 1),
      /同类型/,
    );
    assert.throws(
      () => placeTimelineClip(original, clip.id, track.id, NaN),
      /有限/,
    );
    assert.throws(
      () => placeTimelineClip(original, "missing", track.id, 0),
      /找不到/,
    );
    assert.deepEqual(
      track.clips.map((c) => c.start),
      [0, 3],
    );
    const touching = placeTimelineClip(original, track.clips[0]!.id, track.id, 5);
    assert.deepEqual(
      touching.tracks[1]!.clips.map((c) => c.start),
      [3, 5],
    );
  }
});

function sequence() {
  let value = createNode("timeline").data.timeline!;
  value = addTimelineClip(value, {
    id: "i",
    title: "image",
    kind: "image",
    src: "data:image/png;base64,AA==",
  });
  value = addTimelineClip(value, {
    id: "v",
    title: "video",
    kind: "video",
    durationSeconds: 20,
  });
  return updateTimelineClip(value, value.tracks[0]!.clips[1]!.id, {
    inPoint: 4,
    outPoint: 14,
    speed: 2,
  });
}
test("Canvas Timeline — sequence", () => {
  // visual durations derive from source trims and speed, whereas audio placement stays explicit
  {
    let timeline = sequence();
    assert.deepEqual(
      timelineSegments(timeline).map((segment) => [segment.start, segment.end]),
      [
        [0, 5],
        [5, 10],
      ],
    );
    timeline = addTimelineClip(timeline, {
      id: "a",
      title: "audio",
      kind: "audio",
      durationSeconds: 8,
    });
    const audio = timeline.tracks[1]!.clips[0]!;
    timeline = updateTimelineClip(timeline, audio.id, {
      start: 12,
      inPoint: 2,
      outPoint: 6,
      speed: 2,
    });
    assert.equal(timelineDuration(timeline), 14);
    const reordered = moveTimelineClip(
      timeline,
      timeline.tracks[0]!.clips[1]!.id,
      -1,
    );
    assert.equal(reordered.tracks[1]!.clips[0]!.start, 12);
  }
  // splitting a speed-adjusted video maps playhead to source frames without shifting later visuals
  {
    const before = sequence(),
      clip = before.tracks[0]!.clips[1]!,
      after = splitTimelineClip(before, clip.id, 7);
    const clips = after.tracks[0]!.clips;
    assert.deepEqual(
      clips.slice(1).map((clip) => [clip.inPoint, clip.outPoint, clip.speed]),
      [
        [4, 8, 2],
        [8, 14, 2],
      ],
    );
    assert.equal(timelineDuration(after), 10);
    assert.notEqual(clips[1]!.id, clips[2]!.id);
    assert.equal(before.tracks[0]!.clips.length, 2);
  }
  // image split uses two display durations; audio split and left trim retain explicit timeline offsets
  {
    const before = sequence(),
      split = splitTimelineClip(before, before.tracks[0]!.clips[0]!.id, 2);
    assert.deepEqual(
      split.tracks[0]!.clips.slice(0, 2).map((clip) => [
        clip.inPoint,
        clip.outPoint,
      ]),
      [
        [0, 2],
        [0, 3],
      ],
    );
    let audio = addTimelineClip(before, {
        id: "a",
        title: "audio",
        kind: "audio",
        durationSeconds: 10,
      }),
      clip = audio.tracks[1]!.clips[0]!;
    audio = updateTimelineClip(audio, clip.id, { start: 3, speed: 2 });
    const divided = splitTimelineClip(audio, clip.id, 5);
    assert.deepEqual(
      divided.tracks[1]!.clips.map((clip) => [
        clip.start,
        clip.inPoint,
        clip.outPoint,
      ]),
      [
        [3, 0, 4],
        [5, 4, 10],
      ],
    );
    const trimmed = trimTimelineClip(audio, clip.id, 5, "left");
    assert.equal(trimmed.tracks[1]!.clips[0]!.start, 5);
    assert.equal(trimmed.tracks[1]!.clips[0]!.inPoint, 4);
  }
  // playhead trims ripple visual tracks and reject boundaries; exported local seconds roundtrip
  {
    const timeline = sequence(),
      clip = timeline.tracks[0]!.clips[1]!;
    const trimmed = trimTimelineClip(timeline, clip.id, 7, "right");
    assert.equal(timelineDuration(trimmed), 7);
    assert.throws(() => splitTimelineClip(timeline, clip.id, 5), /内部/);
    assert.throws(
      () => trimTimelineClip(timeline, clip.id, Infinity, "left"),
      /内部/,
    );
    assert.deepEqual(importTimeline(exportTimeline(trimmed, "study")), trimmed);
    assert.throws(
      () => importTimeline('{"format":"original-ticks"}'),
      /本地编辑器/,
    );
  }
});

// Canvas Timeline Export
function timeline() {
  let data = createNode("timeline").data.timeline!;
  data = addTimelineClip(data, {
    id: "video",
    title: 'A & <B> "shot".mp4',
    kind: "video",
    src: "data:video/mp4;base64,AQID",
    mimeType: "video/mp4",
    durationSeconds: 12,
    width: 640,
    height: 360,
  });
  data = updateTimelineClip(data, data.tracks[0]!.clips[0]!.id, {
    inPoint: 2,
    outPoint: 10,
    speed: 2,
    volume: 0.5,
  });
  data = addTimelineClip(data, {
    id: "audio",
    title: "声音.wav",
    kind: "audio",
    src: "data:audio/wav;base64,BAUG",
    durationSeconds: 3,
  });
  data = updateTimelineClip(data, data.tracks[1]!.clips[0]!.id, {
    start: 2,
    muted: true,
  });
  return data;
}

test("HEIF timeline packages keep original bytes and matching file extensions", async () => {
  for (const suffix of ["heic", "heif"]) {
    const bytes = readFileSync(new URL(`../../fixtures/heif/oriented.${suffix}`, import.meta.url));
    const data = addTimelineClip(createNode("timeline").data.timeline!, {
      id: "photo", title: "Photo", kind: "image", width: 192, height: 320,
      mimeType: `image/${suffix}`, src: `data:image/${suffix};base64,${bytes.toString("base64")}`,
    });
    const [asset] = timelineExportAssets(data);
    assert.ok(asset!.path.endsWith(`.${suffix}`));
    const blob = await exportTimelinePackage(data, "Photo", new AbortController().signal);
    const files = unzipStored(new Uint8Array(await blob.arrayBuffer()));
    assert.deepEqual(Buffer.from(files.get(asset!.path)!), bytes);
  }
});
function unzipStored(bytes: Uint8Array) {
  const result = new Map<string, Uint8Array>();
  let cursor = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  while (view.getUint32(cursor, true) === 0x04034b50) {
    assert.equal(view.getUint16(cursor + 8, true), 0);
    assert.equal(view.getUint16(cursor + 6, true) & 0x800, 0x800);
    const size = view.getUint32(cursor + 18, true),
      nameLength = view.getUint16(cursor + 26, true),
      extra = view.getUint16(cursor + 28, true);
    const name = new TextDecoder().decode(
      bytes.subarray(cursor + 30, cursor + 30 + nameLength),
    );
    const start = cursor + 30 + nameLength + extra,
      content = bytes.subarray(start, start + size);
    assert.equal(crc32(content), view.getUint32(cursor + 14, true));
    result.set(name, content);
    cursor = start + size;
  }
  assert.equal(view.getUint32(cursor, true), 0x02014b50);
  assert.equal(view.getUint32(bytes.length - 22, true), 0x06054b50);
  assert.equal(view.getUint16(bytes.length - 12, true), result.size);
  assert.equal(view.getUint32(bytes.length - 6, true), cursor);
  return result;
}

test("Canvas Timeline Export — FCPXML describes source trim, retiming, explicit audio placement, mute and escaped names", async () => {
  // FCPXML describes source trim, retiming, explicit audio placement, mute and escaped names
  {
    const xml = exportTimelineFcpxml(timeline(), '项目 & "一"');
    assert.match(xml, /<fcpxml version="1.10">/);
    assert.match(xml, /name="项目 &amp; &quot;一&quot;"/);
    assert.match(xml, /start="1s" duration="4s"/);
    assert.match(xml, /<timept time="6s" value="12s" interp="linear"/);
    assert.match(xml, /adjust-volume amount="-6.020600dB"/);
    assert.match(
      xml,
      /lane="-1" offset="2s" start="0s" duration="3s" enabled="0"/,
    );
    assert.match(
      xml,
      /<gap name="Timeline" offset="0s" start="0s" duration="5s"/,
    );
    assert.doesNotMatch(xml, /data:video/);
    assert.equal(fcpxmlTime(1.25), "5/4s");
    assert.throws(() => fcpxmlTime(Infinity), /范围/);
  }
  // ZIP package contains matching relative XML paths and unchanged media bytes
  {
    const data = timeline(),
      assets = timelineExportAssets(data);
    const packageBlob = await exportTimelinePackage(
      data,
      "Portable",
      new AbortController().signal,
    );
    const files = unzipStored(new Uint8Array(await packageBlob.arrayBuffer()));
    assert.deepEqual(files.get(assets[0]!.path), new Uint8Array([1, 2, 3]));
    assert.deepEqual(files.get(assets[1]!.path), new Uint8Array([4, 5, 6]));
    const xml = new TextDecoder().decode(files.get("project.fcpxml"));
    for (const asset of assets)
      assert.ok(
        xml.includes(asset.path.split("/").map(encodeURIComponent).join("/")),
      );
    assert.ok(files.has("README.txt"));
  }
  // package failures and cancellation never yield a partially successful download
  {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(
      exportTimelinePackage(timeline(), "Cancelled", controller.signal),
      { name: "AbortError" },
    );
    const second = new AbortController();
    await assert.rejects(
      exportTimelinePackage(
        timeline(),
        "Late",
        second.signal,
        () => {},
        async () => {
          second.abort();
          return new Blob(["media"]);
        },
      ),
      { name: "AbortError" },
    );
    await assert.rejects(
      exportTimelinePackage(
        timeline(),
        "Empty",
        new AbortController().signal,
        () => {},
        async () => new Blob(),
      ),
      /空文件/,
    );
    const missing = timeline();
    delete missing.tracks[0]!.clips[0]!.resource.src;
    assert.throws(() => exportTimelineFcpxml(missing, "Missing"), /缺少媒体/);
    await assert.rejects(
      createTimelineZip(
        [{ path: "../escape", content: new Blob(["bad"]) }],
        new AbortController().signal,
      ),
      /文件名/,
    );
  }
  // package deduplicates shared sources and protects colliding Unicode filenames
  {
    const data = timeline();
    data.importedAssets!.push({ ...data.importedAssets![0]!, id: "duplicate" });
    data.importedAssets!.push({
      ...data.importedAssets![0]!,
      id: "distinct",
      src: "data:video/mp4;base64,Bw==",
    });
    const assets = timelineExportAssets(data);
    assert.equal(assets.length, 3);
    assert.equal(new Set(assets.map((asset) => asset.path)).size, 3);
  }
  // FCPXML sequence boundaries use exact project frames and reject sub-frame clips
  {
    let data = addTimelineClip(createNode("timeline").data.timeline!, {
      id: "i",
      kind: "image",
      title: "image.png",
      src: "data:image/png;base64,AA==",
    });
    data = updateTimelineClip(data, data.tracks[0]!.clips[0]!.id, {
      outPoint: 1 / 30,
    });
    assert.match(exportTimelineFcpxml(data, "One frame"), /duration="1\/30s"/);
    data = updateTimelineClip(data, data.tracks[0]!.clips[0]!.id, {
      outPoint: 0.001,
    });
    assert.throws(
      () => exportTimelineFcpxml(data, "Too short"),
      /短于项目的一帧/,
    );
  }
});

// Canvas Timeline Library
const picture = {
  id: "picture",
  kind: "image" as const,
  title: "Picture",
  src: "data:image/png;base64,AA==",
  width: 64,
  height: 64,
};

test("Canvas Timeline Library — createNode", () => {
  // project-only media uses the asset identity before its bytes load
  {
    const timeline = createNode("timeline").data.timeline!;
    const asset = { ...picture, assetId: "a1", src: undefined };
    const canvas = { ...picture, assetId: "a1", src: "blob:loaded" };
    assert.deepEqual(timelineLibraryResources(timeline, [], "all", "image", [asset]), [asset]);
    assert.deepEqual(timelineLibraryResources(timeline, [canvas], "all", "image", [asset]), [canvas]);
    assert.deepEqual(timelineLibraryResources(timeline, [], "canvas", "image", [asset]), []);
  }
  // same bytes on canvas and in imported library remain available after final clip deletion and restore
  {
    const canvasAsset = {
      ...picture,
      id: "canvas-picture",
      nodeId: "image-node",
    };
    const node = createNode("timeline");
    const populated = addTimelineClip(node.data.timeline!, picture);
    node.data.timeline = removeTimelineClip(
      populated,
      populated.tracks[0]!.clips[0]!.id,
    );
    const saved = serializeDocument({ ...createDocument(), nodes: [node] });
    assert.ok(saved.ok);
    const restored = parseDocument(saved.value);
    assert.ok(restored.ok);
    const timeline = restored.value.nodes[0]!.data.timeline!;
    assert.deepEqual(
      timelineLibraryResources(timeline, [canvasAsset], "imported"),
      [picture],
    );
    assert.deepEqual(
      timelineLibraryResources(timeline, [canvasAsset], "canvas"),
      [canvasAsset],
    );
    assert.deepEqual(timelineLibraryResources(timeline, [canvasAsset], "all"), [
      picture,
    ]);
    assert.deepEqual(
      timelineLibraryResources(timeline, [canvasAsset], "imported", "video"),
      [],
    );
    const removed = removeTimelineAsset(timeline, picture.id);
    assert.deepEqual(
      timelineLibraryResources(removed, [canvasAsset], "imported"),
      [],
    );
    assert.deepEqual(timelineLibraryResources(removed, [canvasAsset], "all"), [
      canvasAsset,
    ]);

    // A snapshot imported from the canvas still belongs to the retained library.
    const referenced = retainTimelineAsset(removed, canvasAsset);
    assert.deepEqual(
      timelineLibraryResources(referenced, [canvasAsset], "imported"),
      [canvasAsset],
    );
  }
  // timeline library survives deleting the final clip, serialization, undo and redo
  {
    const node = createNode("timeline");
    node.data.timeline = addTimelineClip(node.data.timeline!, picture);
    const before = { ...createDocument(), nodes: [node] };
    const timeline = removeTimelineClip(
      node.data.timeline,
      node.data.timeline.tracks[0]!.clips[0]!.id,
    );
    const after = applyCommand(before, {
      type: "update-node",
      id: node.id,
      patch: { data: { timeline } },
    });
    const history = recordChange(createHistory(before), after);
    assert.equal(after.nodes[0]!.data.timeline!.tracks[0]!.clips.length, 0);
    assert.deepEqual(after.nodes[0]!.data.timeline!.importedAssets, [picture]);
    assert.equal(nodeResources(after.nodes[0]!.data)[0]!.src, picture.src);
    assert.equal(
      undo(history).present.nodes[0]!.data.timeline!.tracks[0]!.clips.length,
      1,
    );
    assert.equal(
      redo(undo(history)).present.nodes[0]!.data.timeline!.tracks[0]!.clips
        .length,
      0,
    );
    const serialized = serializeDocument(after);
    assert.ok(serialized.ok);
    const parsed = parseDocument(serialized.value);
    assert.ok(parsed.ok);
    assert.deepEqual(parsed.value.nodes[0]!.data.timeline!.importedAssets, [
      picture,
    ]);
    parsed.value.nodes[0]!.data.timeline!.importedAssets![0]!.title = "Changed";
    assert.equal(
      after.nodes[0]!.data.timeline!.importedAssets![0]!.title,
      "Picture",
    );
  }
  // legacy clips migrate once, explicit empty library stays empty and removing asset preserves clip
  {
    const timeline = addTimelineClip(
      createNode("timeline").data.timeline!,
      picture,
    );
    const legacy = { ...timeline };
    delete legacy.importedAssets;
    const migrated = copyTimeline(legacy);
    assert.deepEqual(migrated.importedAssets, [picture]);
    assert.notEqual(migrated.importedAssets![0], picture);
    const removed = removeTimelineAsset(migrated, picture.id);
    assert.deepEqual(copyTimeline(removed).importedAssets, []);
    assert.equal(removed.tracks[0]!.clips.length, 1);
    assert.deepEqual(
      retainTimelineAsset(migrated, { ...picture, id: "same-bytes" })
        .importedAssets,
      [picture],
    );
    assert.match(
      timelineError({
        ...timeline,
        importedAssets: [{ ...picture, kind: "file" }],
      })!,
      /素材库/,
    );
    assert.match(
      timelineError({ ...timeline, importedAssets: "not-an-array" })!,
      /素材库/,
    );
  }
  // library-only edits are recorded by document history equality
  {
    const node = createNode("timeline"),
      before = { ...createDocument(), nodes: [node] };
    const timeline = retainTimelineAsset(node.data.timeline!, picture);
    const after = applyCommand(before, {
      type: "update-node",
      id: node.id,
      patch: { data: { timeline } },
    });
    assert.notEqual(after, before);
    const changed = recordChange(createHistory(before), after);
    assert.equal(changed.past.length, 1);
    assert.deepEqual(
      undo(changed).present.nodes[0]!.data.timeline!.importedAssets ?? [],
      [],
    );
  }
});

test("magnetic snapping handles clip edges, end alignment, disabled mode and zoom-sized tolerance", () => {
  const timeline = addTimelineClip(
    createNode("timeline").data.timeline!,
    picture,
  );
  const options = { enabled: true, pixelsPerSecond: 100, playhead: 2 };
  assert.equal(snapTimelineTime(timeline, 4.96, options), 5);
  assert.equal(
    snapTimelineTime(timeline, 1.96, { ...options, playhead: 10, duration: 3 }),
    2,
  );
  assert.equal(
    snapTimelineTime(timeline, 4.96, { ...options, enabled: false }),
    149 / 30,
  );
  assert.equal(
    snapTimelineTime(timeline, 4.96, { ...options, pixelsPerSecond: 800 }),
    149 / 30,
  );
  assert.equal(snapTimelineTime(timeline, -1, options), 0);
  assert.ok(timelineRulerStep(800, 30) < timelineRulerStep(5, 30));
  assert.ok(timelineRulerStep(0.01, 30) * 0.01 >= 70);
});

// Timeline Text
export function sample(): TimelineData {
  return {
    fps: 24,
    width: 640,
    height: 360,
    tracks: [
      { id: "visual", kind: "visual", title: "", muted: false, clips: [] },
    ],
    fonts: [
      { id: "font", title: "Fixture", src: "blob:font", mimeType: "font/otf" },
    ],
    overlays: [
      {
        id: "a",
        text: "第一行\n第二行",
        start: 1,
        end: 3,
        x: 0.1,
        y: 0.82,
        maxWidth: 0.8,
        fontId: "font",
        style: {
          fontSize: 18,
          color: "#FFFFFF",
          align: "center",
          lineHeight: 1.2,
          background: { color: "#000000", opacity: 0.5, padding: 4 },
          stroke: { color: "#000000", width: 1 },
        },
        source: { title: "Source", src: "blob:text", mimeType: "text/plain" },
      },
    ],
  };
}

test("Timeline Text — sample", async () => {
  // active text uses half-open sampled frames and keeps bottom-to-top order
  {
    const timeline = sample();
    timeline.overlays!.push({
      ...timeline.overlays![0]!,
      id: "b",
      start: 2,
      end: 4,
      text: "Mixed 中英",
    });
    assert.deepEqual(text.timelineTextFrameRange(1, 3, 24), [24, 72]);
    for (const [frame, ids] of [
      [23, []],
      [24, ["a"]],
      [47, ["a"]],
      [48, ["a", "b"]],
      [71, ["a", "b"]],
      [72, ["b"]],
      [95, ["b"]],
      [96, []],
    ] as const)
      assert.deepEqual(
        text.activeTimelineText(timeline, frame).map((o) => o.id),
        ids,
      );
    assert.equal(timelineDuration(timeline), 4);
    const changed = { ...timeline, fps: 30 };
    assert.equal(changed.overlays![0]!.start, 1);
    assert.equal(changed.overlays![0]!.end, 3);
  }
  // copy, JSON and node equality retain independent text, font and source values
  {
    const timeline = sample();
    const copy = copyTimeline(timeline);
    assert.deepEqual(copy.overlays, timeline.overlays);
    assert.deepEqual(copy.fonts, timeline.fonts);
    copy.overlays![0]!.style.background!.padding = 9;
    copy.fonts![0]!.title = "Changed";
    copy.overlays![0]!.source!.title = "Changed";
    assert.equal(timeline.overlays![0]!.style.background!.padding, 4);
    assert.equal(timeline.fonts![0]!.title, "Fixture");
    assert.equal(timeline.overlays![0]!.source!.title, "Source");
    const a = createNode("timeline", { x: 0, y: 0 });
    a.data.timeline = timeline;
    const b = structuredClone(a);
    b.data.timeline!.overlays![0]!.text = "Changed";
    assert.equal(sameNodeData(a.data, b.data), false);
    const c = structuredClone(a);
    c.data.timeline!.fonts![0]!.title = "Changed";
    assert.equal(sameNodeData(a.data, c.data), false);
    assert.deepEqual(
      importTimeline(exportTimeline(timeline, "Text")).overlays,
      timeline.overlays,
    );
    assert.deepEqual(
      nodeResources(a.data).map((r) => [r.kind, r.src]),
      [
        ["file", "blob:font"],
        ["text", "blob:text"],
      ],
    );
  }
  // client boundary rejects unknown fonts, non-sampled intervals and malformed styles
  {
    for (const patch of [
      { fontId: "missing" },
      { end: 1 },
      { start: 0.001, end: 0.002 },
      { x: 0.5, maxWidth: 0.8 },
      { text: "\u0000" },
      { text: " " },
      { text: "字".repeat(4097) },
      { style: { fontSize: 513, color: "red", align: "left", lineHeight: 1.2 } },
    ]) {
      const value = sample();
      Object.assign(value.overlays![0]!, patch);
      assert.ok(timelineError(value));
    }
    const unicode = sample();
    unicode.overlays![0]!.text = "😀".repeat(4096);
    assert.equal(timelineError(unicode), null);
  }
  // cross-project copying registers font and original text bytes and discards foreign immutable IDs
  {
    const { captureClipboardMedia, transferClipboardMedia } =
      await import("../../../apps/web/src/features/canvas/clipboardMedia.ts");
    const fontSrc = URL.createObjectURL(
      new Blob(["font bytes"], { type: "font/otf" }),
    );
    const textSrc = URL.createObjectURL(
      new Blob(["原始正文"], { type: "text/plain" }),
    );
    try {
      const timeline = sample();
      const font = {
        assetId: "00000000-0000-0000-0000-000000087101",
        revision: 1,
        fingerprint: "sha256:" + "a".repeat(64),
        kind: "file" as const,
      };
      timeline.fonts![0]!.src = fontSrc;
      timeline.fonts![0]!.asset = font;
      timeline.overlays![0]!.source = {
        title: "Original",
        src: textSrc,
        mimeType: "text/plain",
        asset: {
          ...font,
          assetId: "00000000-0000-0000-0000-000000087102",
          kind: "text",
        },
      };
      const node = createNode("timeline", { x: 0, y: 0 });
      node.data.timeline = timeline;
      const fragment = { nodes: [node], edges: [] };
      const media = captureClipboardMedia("source", fragment, {
        resolve: (_src, id) =>
          id ? { assetId: id, fingerprint: font.fingerprint } : undefined,
      });
      const calls: { kind: string; body: string; source: string | undefined }[] =
        [];
      const copied = await transferClipboardMedia(
        fragment,
        media,
        "target",
        async (blob, _title, kind, source) => {
          calls.push({ kind, body: await blob.text(), source: source?.assetId });
          return { assetId: `target-${kind}`, src: `blob:target-${kind}` };
        },
      );
      assert.deepEqual(
        calls.map((c) => [c.kind, c.body, c.source]),
        [
          ["file", "font bytes", font.assetId],
          ["text", "原始正文", "00000000-0000-0000-0000-000000087102"],
        ],
      );
      const result = copied.nodes[0]!.data.timeline!;
      assert.equal(result.fonts![0]!.asset, undefined);
      assert.equal(result.overlays![0]!.source!.asset, undefined);
      assert.equal(result.overlays![0]!.source!.src, "blob:target-text");
      assert.equal(result.overlays![0]!.text, timeline.overlays![0]!.text);
    } finally {
      URL.revokeObjectURL(fontSrc);
      URL.revokeObjectURL(textSrc);
    }
  }
});

test("node duplication retains text and detaches editable nested values", async () => {
  const { createDocument } = await import("../../../apps/web/src/features/providers/model.ts");
  const { copySelection, pasteFragment } =
    await import("../../../apps/web/src/features/canvas/operations.ts");
  const document = createDocument();
  const node = createNode("timeline", { x: 0, y: 0 });
  node.data.timeline = sample();
  document.nodes = [node];
  const pasted = pasteFragment(document, copySelection(document, [node.id]));
  const copy = pasted.document.nodes.find((n) => n.id !== node.id)!;
  assert.deepEqual(copy.data.timeline!.overlays, node.data.timeline!.overlays);
  copy.data.timeline!.overlays![0]!.style.fontSize = 40;
  assert.equal(node.data.timeline!.overlays![0]!.style.fontSize, 18);
});

for (const scenario of [
  "font array",
  "font object",
  "align array",
  "align object",
  "null fonts",
  "null overlays",
]) {
  test(`malformed JSON ${scenario} returns a localized validation result without coercing or throwing`, () => {
    const value = JSON.parse(JSON.stringify(sample()));
    const uncoercible = JSON.parse('{"toString":null,"valueOf":null}');
    if (scenario === "font array") value.overlays[0].fontId = ["font"];
    if (scenario === "font object") value.overlays[0].fontId = uncoercible;
    if (scenario === "align array") value.overlays[0].style.align = ["center"];
    if (scenario === "align object")
      value.overlays[0].style.align = uncoercible;
    if (scenario === "null fonts") {
      value.fonts = null;
      value.overlays = [];
    }
    if (scenario === "null overlays") value.overlays = null;
    let error: string | null = null;
    assert.doesNotThrow(() => {
      error = timelineError(value);
    });
    assert.equal(error, tNow("errors.data.timelineShape"));
    const node = createNode("timeline", { x: 0, y: 0 });
    node.data.timeline = value;
    let parsed: ReturnType<typeof parseNodeData> | undefined;
    assert.doesNotThrow(() => {
      parsed = parseNodeData("timeline", node.data);
    });
    assert.deepEqual(parsed, {
      ok: false,
      error: tNow("errors.data.timelineShape"),
    });
  });
}

test("Timeline Text — text CRUD is immutable, validates changes, preserves tracks and source identity", async () => {
  // text CRUD is immutable, validates changes, preserves tracks and source identity
  {
    const original = sample(),
      second = {
        ...structuredClone(original.overlays![0]!),
        id: "b",
        text: "标题",
      };
    const added = text.addTimelineText(original, second);
    assert.deepEqual(
      original.overlays!.map((o) => o.id),
      ["a"],
    );
    assert.deepEqual(
      added.overlays!.map((o) => o.id),
      ["a", "b"],
    );
    assert.deepEqual(added.tracks, original.tracks);
    const changed = text.updateTimelineText(added, "b", {
      text: "编辑",
      start: 2,
      end: 5,
      style: { ...second.style, color: "#FF0000" },
    });
    assert.equal(changed.overlays![1]!.text, "编辑");
    assert.deepEqual(changed.overlays![1]!.source, second.source);
    assert.equal(added.overlays![1]!.start, 1);
    assert.deepEqual(
      text.reorderTimelineText(changed, ["b", "a"]).overlays!.map((o) => o.id),
      ["b", "a"],
    );
    assert.deepEqual(
      text.removeTimelineText(changed, "b").overlays!.map((o) => o.id),
      ["a"],
    );
    for (const patch of [
      { text: " " },
      { fontId: "absent" },
      { end: 0 },
      { x: 0.9 },
    ])
      assert.throws(() => text.updateTimelineText(changed, "b", patch));
    assert.throws(() => text.addTimelineText(added, second));
    assert.throws(() => text.reorderTimelineText(changed, ["a", "a"]));
    assert.throws(() => text.reorderTimelineText(changed, ["b"]));
    assert.throws(() =>
      text.updateTimelineText(changed, "absent", { text: "x" }),
    );
    assert.throws(() =>
      text.updateTimelineText(changed, "b", { source: undefined } as never),
    );
  }
  // confirming unchanged text does not create an extra undo entry
  {
    const timeline = sample();
    assert.equal(
      text.updateTimelineText(timeline, "a", { text: "第一行\n第二行" }),
      timeline,
    );
    assert.equal(
      text.updateTimelineText(timeline, "a", {
        style: structuredClone(timeline.overlays![0]!.style),
      }),
      timeline,
    );
    assert.equal(text.reorderTimelineText(timeline, ["a"]), timeline);
  }
  // media trimming and playback speed do not move absolute text intervals
  {
    const { addTimelineClip, updateTimelineClip } =
      await import("../../../apps/web/src/features/timeline/timeline.ts");
    const initial = sample();
    const added = addTimelineClip(initial, {
      id: "video",
      kind: "video",
      title: "Video",
      src: "blob:video",
      durationSeconds: 10,
    });
    const clip = added.tracks[0]!.clips[0]!;
    const changed = updateTimelineClip(added, clip.id, {
      inPoint: 2,
      outPoint: 8,
      speed: 2,
    });
    assert.deepEqual(changed.overlays, initial.overlays);
    assert.equal(changed.overlays![0]!.start, 1);
    assert.equal(changed.overlays![0]!.end, 3);
  }
});

// Timeline Text Layout
const overlay = (
  patch: Partial<TimelineTextOverlayView> = {},
): TimelineTextOverlayView => ({
  id: "text",
  start: 1,
  end: 2,
  text: "Hello",
  x: 0.1,
  y: 0.2,
  maxWidth: 0.5,
  fontId: "font",
  style: {
    fontSize: 10,
    color: "#ffffff",
    align: "left",
    lineHeight: 1.2,
  },
  ...patch,
});
const size = { width: 200, height: 100 };
const measure = (text: string) =>
  [...new Intl.Segmenter("en", { granularity: "grapheme" }).segment(text)]
    .length * 10;

test("Timeline Text Layout — layoutTimelineText / overlay", () => {
  // keeps explicit blank lines and wraps Chinese at glyph boundaries
  {
    const result = layoutTimelineText(
      overlay({ text: "中文标题\n\n尾声", maxWidth: 0.15 }),
      size,
      measure,
    );
    assert.deepEqual(
      result.lines.map((l) => l.text),
      ["中文标", "题", "", "尾声"],
    );
    assert.deepEqual(
      result.lines.map((l) => l.baseline),
      [31, 43, 55, 67],
    );
  }
  // wraps whole English words before splitting an overwide word
  {
    const result = layoutTimelineText(
      overlay({ text: "Hello world abcdefgh", maxWidth: 0.3 }),
      size,
      measure,
    );
    assert.deepEqual(
      result.lines.map((l) => l.text),
      ["Hello", "world", "abcdef", "gh"],
    );
  }
  // mixed text never splits combining characters or emoji graphemes
  {
    const result = layoutTimelineText(
      overlay({ text: "中e\u0301👩‍👩‍👧‍👦文", maxWidth: 0.1 }),
      size,
      measure,
    );
    assert.deepEqual(
      result.lines.map((l) => l.text),
      ["中e\u0301", "👩‍👩‍👧‍👦文"],
    );
  }
  // aligns within output-coordinate width and pads backgrounds
  {
    const result = layoutTimelineText(
      overlay({
        text: "ab\nc",
        style: {
          fontSize: 10,
          color: "#ffffff",
          align: "right",
          lineHeight: 1.2,
          background: { color: "#123456", opacity: 0.5, padding: 4 },
          stroke: { color: "#000000", width: 2 },
        },
      }),
      size,
      measure,
    );
    assert.deepEqual(
      result.lines.map((l) => [l.x, l.width]),
      [
        [100, 20],
        [110, 10],
      ],
    );
    assert.deepEqual(result.background, {
      x: 16,
      y: 16,
      width: 108,
      height: 32,
      color: "#123456",
      opacity: 0.5,
    });
    assert.deepEqual(result.stroke, { color: "#000000", width: 2 });
    const centered = layoutTimelineText(
      overlay({ text: "ab", style: { ...overlay().style, align: "center" } }),
      size,
      measure,
    );
    assert.equal(centered.lines[0].x, 60);
  }
  // reports overflow without shrinking or dropping text
  {
    const result = layoutTimelineText(
      overlay({ text: "a\nb\nc", y: 0.9 }),
      size,
      measure,
    );
    assert.equal(result.overflow, true);
    assert.equal(result.lines.length, 3);
    assert.equal(result.lines[2].baseline, 125);
  }
});
