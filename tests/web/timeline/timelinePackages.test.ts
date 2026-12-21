import assert from "node:assert/strict";
import test from "node:test";
import {
  CreationClient,
  assetReference,
  CreationCommandError,
} from "../../../apps/web/src/backend/creationClient.ts";
import { TimelinePackageImport, exportTimelinePackage } from "../../../apps/web/src/backend/timelinePackages.ts";
import { createNode, type TimelineData } from "../../../apps/web/src/features/providers/model.ts";
import { exportTimeline, importTimeline } from "../../../apps/web/src/features/timeline/timeline.ts";
import {
  exportTimelineFcpxml,
  exportTimelinePackage as exportTimelineExchange,
} from "../../../apps/web/src/features/timeline/timelineExport.ts";
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { createHash } from "node:crypto";
import { prepareTimelineFonts } from "../../../apps/web/src/features/timeline/timelineTextRenderer.ts";
import { RULE_FACTS } from "../../../apps/web/src/contracts/ruleFacts.generated.ts";
import {
  ALL_FORMATS,
  AudioSample,
  AudioSampleSource,
  BufferSource,
  BufferTarget,
  Input,
  Mp4OutputFormat,
  Output,
  canEncodeAudio,
} from "mediabunny";
import { prepareSoftwareAac } from "../../../apps/web/src/features/timeline/softwareAac.ts";
import { readFileSync } from "node:fs";
import { timelineOutputItem, timelinePublication } from "../../../apps/web/src/backend/timelinePublication.ts";
import type { CommandReceipt, ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";

// Timeline Packages
test("Timeline Packages — native import retries fixed request and upload identity after unknown delivery", async () => {
  // native import retries fixed request and upload identity after unknown delivery
  {
    const original = globalThis.fetch;
    const writes: Record<string, unknown>[] = [];
    const uploads: string[] = [];
    let lost = true,
      refreshes = 0;
    const receipt = {
      operationId: "",
      status: "applied",
      editorId: "editor",
      registeredAssetIds: [],
      receipt: null,
      errorCode: null,
    };
    globalThis.fetch = async (input, options) => {
      const url = String(input);
      if (options?.method === "PUT") {
        uploads.push(url);
        return Response.json({ fingerprint: "sha256:" + "a".repeat(64) });
      }
      if (options?.method === "POST") {
        const body = JSON.parse(String(options.body));
        writes.push(body);
        receipt.operationId = body.operationId;
        if (lost) throw new TypeError("connection lost");
        return Response.json(receipt);
      }
      if (lost) return Response.json({ detail: "not found" }, { status: 404 });
      return Response.json(receipt);
    };
    try {
      const client = new CreationClient("project");
      client.refresh = async () => {
        refreshes++;
        return client.snapshot;
      };
      const operation = new TimelinePackageImport(
        client,
        new File(["archive"], "example.timeline.zip"),
        { editorId: "existing", revision: 3 },
      );
      await assert.rejects(operation.run());
      lost = false;
      assert.equal((await operation.run()).status, "applied");
      assert.equal(uploads.length, 1);
      assert.equal(writes.length, 1); // Recovery queries the original operation before submitting again.
      assert.equal(writes[0].replaceEditorId, "existing");
      assert.equal(writes[0].expectedRevision, 3);
      assert.equal(refreshes, 1);
    } finally {
      globalThis.fetch = original;
    }
  }
  // native export sends the exact saved document revision and returns archive bytes
  {
    const original = globalThis.fetch;
    let requested = "";
    globalThis.fetch = async (input) => {
      requested = String(input);
      return new Response("ZIP");
    };
    try {
      const blob = await exportTimelinePackage(
        new CreationClient("project"),
        "editor",
        7,
      );
      assert.equal(await blob.text(), "ZIP");
      assert.equal(
        requested,
        "/api/creation/projects/project/timelines/editor/package?revision=7",
      );
    } finally {
      globalThis.fetch = original;
    }
  }
  // native replacement rejection stays rejected and never refreshes as a successful import
  {
    const original = globalThis.fetch;
    const writes: Record<string, unknown>[] = [];
    let refreshes = 0;
    const rejected = {
      operationId: "",
      status: "rejected",
      editorId: "existing",
      registeredAssetIds: ["retained"],
      errorCode: null,
      receipt: {
        commandId: "apply",
        projectId: "project",
        inputFingerprint: "0".repeat(64),
        status: "rejected",
        changed: [],
        jobIds: [],
        eventCursor: 1,
        issues: [
          {
            code: "revision_conflict",
            message: "Changed",
            objectId: "existing",
            field: null,
          },
        ],
      },
    };
    globalThis.fetch = async (_input, options) => {
      if (options?.method === "PUT")
        return Response.json({ fingerprint: "sha256:" + "b".repeat(64) });
      if (options?.method === "POST")
        writes.push(JSON.parse(String(options.body)));
      return Response.json(rejected);
    };
    try {
      const client = new CreationClient("project");
      client.refresh = async () => {
        refreshes++;
        return client.snapshot;
      };
      const target = { editorId: "existing", revision: 2 };
      const operation = new TimelinePackageImport(
        client,
        new File(["zip"], "x.timeline.zip"),
        target,
      );
      target.revision = 99;
      await assert.rejects(operation.run(), /Changed/);
      await assert.rejects(operation.run(), /Changed/);
      assert.equal(refreshes, 0);
      assert.equal(writes.length, 1);
      assert.equal(writes[0].expectedRevision, 2);
    } finally {
      globalThis.fetch = original;
    }
  }
});

// Timeline Exchange
function textTimeline(): TimelineData {
  const data = createNode("timeline").data.timeline!;
  data.importedAssets = [];
  data.fonts = [
    { id: "font", title: "Font", src: "blob:font", mimeType: "font/otf" },
  ];
  data.overlays = [
    {
      id: "caption",
      text: "中 English",
      start: 0,
      end: 1,
      x: 0,
      y: 0,
      maxWidth: 1,
      fontId: "font",
      style: { fontSize: 24, color: "#FFFFFF", align: "left", lineHeight: 1 },
    },
  ];
  return data;
}

test("Timeline Exchange — textTimeline", async () => {
  // timeline JSON preserves v1 media and marks text/font structure as same-project v2
  {
    const legacy = createNode("timeline").data.timeline!;
    legacy.importedAssets = [];
    const oldJson = exportTimeline(legacy, "Legacy");
    assert.equal(JSON.parse(oldJson).version, 1);
    assert.deepEqual(importTimeline(oldJson), legacy);
    for (const data of [
      textTimeline(),
      { ...legacy, fonts: textTimeline().fonts },
    ]) {
      const json = exportTimeline(data, "Text");
      const envelope = JSON.parse(json);
      assert.equal(envelope.version, 2);
      assert.deepEqual(envelope.requiredCapabilities, ["timeline.text.v1"]);
      assert.equal(envelope.resourceScope, "same-project");
      assert.equal(envelope.resourcesEmbedded, false);
      assert.deepEqual(importTimeline(json), data);
    }
  }
  // timeline JSON rejects unknown versions/capabilities and downgraded text before losing fields
  {
    const envelope = JSON.parse(exportTimeline(textTimeline(), "Text"));
    for (const patch of [
      { version: 3 },
      { version: 0 },
      { requiredCapabilities: ["future.text.v9"] },
      { requiredCapabilities: "timeline.text.v1" },
      { requiredCapabilities: [] },
      { version: 1, requiredCapabilities: undefined },
    ])
      assert.throws(() =>
        importTimeline(JSON.stringify({ ...envelope, ...patch })),
      );
    const old = JSON.parse(
      exportTimeline(createNode("timeline").data.timeline!, "Old"),
    );
    assert.throws(() =>
      importTimeline(
        JSON.stringify({ ...old, requiredCapabilities: ["future.v1"] }),
      ),
    );
  }
  // text cannot disappear through FCPXML or its ZIP and rejection follows selected language
  {
    try {
      for (const [locale, pattern] of [
        ["zh-CN", /原生可编辑包.*MP4/],
        ["en-US", /native editable package.*MP4/],
      ] as const) {
        setActiveLocale(locale);
        assert.throws(
          () => exportTimelineFcpxml(textTimeline(), "Text"),
          pattern,
        );
        await assert.rejects(
          exportTimelineExchange(
            textTimeline(),
            "Text",
            new AbortController().signal,
          ),
          pattern,
        );
      }
    } finally {
      setActiveLocale("zh-CN");
    }
  }
  // untrusted View registration identities are bounded text before import
  {
    for (const importIdentity of [null, {}, "", "x".repeat(513)]) {
      const envelope = JSON.parse(exportTimeline(textTimeline(), "Text"));
      envelope.timeline.fonts[0].importIdentity = importIdentity;
      assert.throws(() => importTimeline(JSON.stringify(envelope)));
    }
  }
  // legacy ZIP reports its text limitation before inspecting unrelated missing media
  {
    const data = textTimeline();
    data.importedAssets = [
      { id: "missing", title: "Unavailable", kind: "image" },
    ];
    await assert.rejects(
      exportTimelineExchange(data, "Text", new AbortController().signal),
      /原生可编辑包.*MP4/,
    );
  }
});

// Timeline Font Budget
for (const [name, sizes, identical, rejected] of [
  ["exactly at the aggregate limit", [32, 32], false, false],
  ["distinct bytes over the aggregate limit", [23, 23, 23], false, true],
  ["identical bytes in different font slots", [32, 32, 32], true, false],
] as const) {
  test(`font preparation counts actual distinct bytes: ${name}`, async (t) => {
    const oldDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
    const oldFontFace = Object.getOwnPropertyDescriptor(globalThis, "FontFace");
    const faces = new Set();
    let loads = 0;
    Object.defineProperty(globalThis, "document", { configurable: true, value: { fonts: faces } });
    Object.defineProperty(globalThis, "FontFace", { configurable: true, value: class {
      async load() { loads++; return this; }
    } });
    t.after(() => {
      if (oldDocument) Object.defineProperty(globalThis, "document", oldDocument);
      else Reflect.deleteProperty(globalThis, "document");
      if (oldFontFace) Object.defineProperty(globalThis, "FontFace", oldFontFace);
      else Reflect.deleteProperty(globalThis, "FontFace");
    });
    t.mock.method(globalThis, "fetch", async (url: string, options?: RequestInit) => {
      if (url === "/api/creation/fonts/inspect") {
        return Response.json({ fingerprint: "sha256:" + createHash("sha256")
          .update(new Uint8Array(options!.body as ArrayBuffer)).digest("hex"),
          coverage: Buffer.alloc(0x110000 / 8, 255).toString("base64") });
      }
      const index = Number(url.split(":")[1]);
      return new Response(new Uint8Array(sizes[index]! * 1024 ** 2).fill(identical ? 1 : index + 1));
    });
    const timeline = createNode("timeline").data.timeline!;
    timeline.fonts = sizes.map((_, index) => ({ id: `font-${index}`, title: "Fixture", src: `fixture:${index}`, mimeType: "font/ttf" }));
    timeline.overlays = sizes.map((_, index) => ({ id: `text-${index}`, fontId: `font-${index}`, text: "A", start: 0, end: 1, x: 0, y: 0, maxWidth: 1, style: { fontSize: 18, color: "#FFFFFF", align: "left", lineHeight: 1 } }));
    assert.equal(RULE_FACTS.timelineFontTotalBytes, 64 * 1024 ** 2);
    if (rejected) {
      await assert.rejects(prepareTimelineFonts(timeline, new AbortController().signal));
      assert.equal(loads, 2, "reject before loading the over-budget face");
      assert.equal(faces.size, 0, "failed preparation disposes its earlier faces");
    } else {
      const session = await prepareTimelineFonts(timeline, new AbortController().signal);
      assert.equal(loads, sizes.length);
      if (identical) assert.equal(session.family("font-0"), session.family("font-2"));
      session.dispose();
      assert.equal(faces.size, 0);
    }
  });
}

// Software Aac
test("software AAC encodes consecutive stereo chunks without a browser AudioEncoder", async () => {
  await Promise.all([prepareSoftwareAac(), prepareSoftwareAac()]);
  assert.equal(
    await canEncodeAudio("aac", { sampleRate: 48000, numberOfChannels: 2 }),
    true,
  );
  const target = new BufferTarget();
  const output = new Output({ format: new Mp4OutputFormat(), target });
  const audio = new AudioSampleSource({ codec: "aac", bitrate: 128000 });
  output.addAudioTrack(audio);
  await output.start();
  for (let second = 0; second < 2; second++) {
    const data = new Float32Array(48000 * 2);
    for (let frame = 0; frame < 48000; frame++) {
      data[frame] = 0.2 * Math.sin((2 * Math.PI * 440 * frame) / 48000);
      data[48000 + frame] = 0.1 * Math.sin((2 * Math.PI * 660 * frame) / 48000);
    }
    const sample = new AudioSample({
      data,
      format: "f32-planar",
      sampleRate: 48000,
      numberOfChannels: 2,
      timestamp: second,
    });
    try {
      await audio.add(sample);
    } finally {
      sample.close();
    }
  }
  audio.close();
  await output.finalize();
  assert.ok(target.buffer && target.buffer.byteLength > 1000);
  const input = new Input({
    source: new BufferSource(target.buffer),
    formats: ALL_FORMATS,
  });
  try {
    const track = await input.getPrimaryAudioTrack();
    assert.ok(track);
    assert.equal(await track.getSampleRate(), 48000);
    assert.equal(await track.getNumberOfChannels(), 2);
    assert.ok(Math.abs((await input.computeDuration()) - 2) < 0.05);
  } finally {
    input.dispose();
  }
});

// Timeline Publication
test("timeline output selects the last visible render belonging to its source", () => {
  const snapshot = JSON.parse(
    readFileSync(new URL("../../fixtures/creation-project.json", import.meta.url), "utf8"),
  ) as ProjectSnapshot;
  const source = snapshot.canvasItems.find((item) => item.kind === "timeline")!;
  const video = snapshot.canvasItems.find((item) => item.kind === "video")!;
  const uploaded = snapshot.assets.find((asset) => asset.kind === "video")!;
  assert.ok(source.binding.role === "editor" && video.binding.role === "material");
  const editorId = source.binding.objectRef.id;
  const cases = [
    { name: "same source", matches: true },
    { name: "legacy without source item", sourceItemId: null, matches: true },
    { name: "another source item", sourceItemId: video.id, matches: false },
    { name: "another editor", editorDocumentId: video.id, matches: false },
    { name: "hidden", visible: false, matches: false },
    { name: "uploaded", provenanceSource: "upload" as const, matches: false },
    { name: "missing asset", missing: true, matches: false },
  ];
  for (const first of cases) {
    for (const last of cases) {
      const candidates = [first, last].map((entry) => {
        const asset = {
          ...uploaded,
          id: crypto.randomUUID(),
          provenance: {
            ...uploaded.provenance,
            source: entry.provenanceSource ?? "rendered" as const,
            editorDocumentId: entry.editorDocumentId ?? editorId,
            sourceItemId: entry.sourceItemId === undefined ? source.id : entry.sourceItemId,
          },
        };
        const item = {
          ...video,
          id: crypto.randomUUID(),
          visible: entry.visible ?? true,
          binding: { role: "material" as const, objectRef: assetReference(asset) },
        };
        return { item, asset: entry.missing ? [] : [asset] };
      });
      const expected = last.matches ? candidates[1]!.item : first.matches ? candidates[0]!.item : undefined;
      assert.equal(timelineOutputItem({
        ...snapshot,
        canvasItems: [source, ...candidates.map(({ item }) => item)],
        assets: candidates.flatMap(({ asset }) => asset),
      }, source.id), expected, `${first.name} then ${last.name}`);
    }
  }
});

for (const { outcome, explicitOutput } of [
  { outcome: "unknown", explicitOutput: false },
  { outcome: "conflict", explicitOutput: false },
  { outcome: "unknown", explicitOutput: true },
  { outcome: "conflict", explicitOutput: true },
] as const) {
  test(`timeline publication preserves its render basis after ${outcome} with ${explicitOutput ? "an explicit" : "an automatic"} output`, async () => {
    const snapshot = JSON.parse(
      readFileSync(
        new URL("../../fixtures/creation-project.json", import.meta.url),
        "utf8",
      ),
    ) as ProjectSnapshot;
    const item = snapshot.canvasItems.find(
      (entry) => entry.kind === "timeline",
    )!;
    assert.equal(item.binding.role, "editor");
    if (item.binding.role !== "editor")
      throw new Error("Expected fixture editor");
    const editorId = item.binding.objectRef.id;
    const editor = snapshot.editorDocuments.find(
      (entry) => entry.id === editorId,
    )!;
    const output = snapshot.assets.find((entry) => entry.kind === "video")!;
    const client = new CreationClient(snapshot.project.id);
    client.install(snapshot);
    client.assetForSource = () => output;
    const imported = { ...output, id: crypto.randomUUID() };
    const rendered = new Blob(["rendered video"], { type: "video/mp4" });
    let imports = 0;
    client.blob = async (assetId) => {
      assert.equal(assetId, output.id);
      return rendered;
    };
    client.importBlob = async (blob) => {
      assert.equal(blob, rendered);
      imports++;
      return assetReference(imported);
    };
    const target = explicitOutput ? snapshot.canvasItems.find((entry) => entry.kind === "video")! : undefined;
    const publish = timelinePublication(client, snapshot, item.id, undefined, target?.id);
    const commands: Parameters<CreationClient["command"]>[] = [];
    client.command = async (...args) => {
      commands.push(structuredClone(args));
      if (commands.length === 1 || outcome === "conflict") {
        if (outcome === "unknown") throw new TypeError("offline");
        throw new CreationCommandError({
          commandId: args[4]!,
          projectId: snapshot.project.id,
          inputFingerprint: "sha256:" + "0".repeat(64),
          status: "rejected",
          changed: [],
          jobIds: [],
          eventCursor: snapshot.eventCursor,
          issues: [
            {
              code: "revision_conflict",
              message: "Source changed",
              objectId: editor.id,
              field: null,
            },
          ],
        });
      }
      return { status: "applied" } as CommandReceipt;
    };
    const result = {
      kind: "video" as const,
      src: "blob:render",
      mimeType: "video/mp4",
      title: "Rendered text",
    };
    await assert.rejects(
      publish(result),
      outcome === "unknown" ? /offline/ : /Source changed/,
    );
    client.install({
      ...snapshot,
      eventCursor: snapshot.eventCursor + 1,
      editorDocuments: snapshot.editorDocuments.map((entry) =>
        entry.id === editor.id
          ? { ...entry, revision: entry.revision + 1 }
          : entry,
      ),
      canvasItems: snapshot.canvasItems.map((entry) =>
        entry.id === item.id
          ? { ...entry, locked: true, revision: entry.revision + 1 }
          : entry,
      ),
    });
    if (outcome === "conflict")
      await assert.rejects(publish(result), /Source changed/);
    else assert.equal(await publish(result), true);
    assert.deepEqual(commands[1], commands[0]);
    assert.equal(imports, 1, "publication retries reuse the fresh render import");
    const [type, payload, versions, , commandId] = commands[0]!;
    assert.equal(type, "timeline.publishRender");
    assert.ok("asset" in payload && payload.asset.assetId === imported.id);
    assert.equal(
      versions!.find((entry) => entry.objectType === "editor_document")!
        .revision,
      editor.revision,
    );
    assert.equal(
      versions!.find((entry) => entry.objectType === "canvas_item")!.revision,
      item.revision,
    );
    if (target) {
      assert.ok("outputId" in payload && payload.outputId === target.id);
      assert.ok("expectedOutputRevision" in payload && payload.expectedOutputRevision === target.revision);
      assert.ok(versions!.some((entry) =>
        entry.objectType === "canvas_item" && entry.id === target.id && entry.revision === target.revision));
    }
    assert.equal(typeof commandId, "string");
  });
}
