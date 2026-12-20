import assert from "node:assert/strict";
import test from "node:test";
import {
  toggleSelection,
  listItems,
  renameItem,
  withMediaSuffix,
} from "../../../apps/web/src/features/library/libraryClient.ts";
import { writeTextName } from "../../../apps/web/src/backend/creationClient.ts";
import { invalidateCached } from "../../../apps/web/src/backend/requestCache.ts";
import { canvasSources } from "../../../apps/web/src/backend/canvasSources.ts";
import { listWorkspaceProjects } from "../../../apps/web/src/backend/workspace.ts";
import { EXTENSIONS, fileName } from "../../../apps/web/src/backend/generation.ts";
import {
  createDocument,
  createNode,
  applyCommand,
  type SubjectData,
  type CanvasResource,
} from "../../../apps/web/src/features/providers/model.ts";
import {
  librarySubjectCommand,
  subjectImportSelection,
  subjectTargetIdentity,
  mergeLibrarySubjectImport,
} from "../../../apps/web/src/features/library/subjectLibraryImport.ts";
import { subjectWithResource } from "../../../apps/web/src/features/library/subjectMedia.ts";
import {
  subjectDescriptionLayout,
  SUBJECT_MAX_HEIGHT,
} from "../../../apps/web/src/features/library/subjectLayout.ts";
import { assistantReferences } from "../../../apps/web/src/features/assistant/assistantReferences.ts";
import { subjectReferenceNodes } from "../../../apps/web/src/features/library/subjectReferences.ts";
import { canSourceReference, referenceMaterial } from "../../../apps/web/src/features/canvas/connectionPolicy.ts";
import { nodeReferenceAsset } from "../../../apps/web/src/features/canvas/generationReferenceContent.ts";
import {
  pendingCanvasReferences,
  samePendingReferences,
} from "../../../apps/web/src/features/canvas/pendingCanvasReferences.ts";
import { parseDocument, serializeDocument } from "../../../apps/web/src/features/canvas/storage.ts";
import { projectAssets, resourceNodeData } from "../../../apps/web/src/features/library/projectAssets.ts";
import {
  parseNodeData,
  sameNodeData,
  copyGenerationSettings,
  isGenerationSettings,
} from "../../../apps/web/src/features/canvas/dataBoundary.ts";
import { dataUrlToBlob, downloadFilename } from "../../../apps/web/src/features/library/downloadAssets.ts";
import {
  backendBlocker,
  serviceGenerationSettings,
  type ModelConfig,
} from "../../../apps/web/src/backend/rules.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import {
  createVoice,
  voiceConnectionMatches,
  voiceIssue,
  voiceRowSelected,
} from "../../../apps/web/src/backend/voices.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";

// Library Selection
{
  test("Library Selection — toggleSelection", () => {
    // a second pick adds to the selection instead of replacing it
    {
      const first = toggleSelection(new Set<string>(), "asset-1");
      const second = toggleSelection(first, "asset-2");
      assert.deepEqual([...second].sort(), ["asset-1", "asset-2"]);
    }
    // clicking an already selected row removes only that row
    {
      const both = toggleSelection(
        toggleSelection(new Set<string>(), "asset-1"),
        "asset-2",
      );
      const cleared = toggleSelection(both, "asset-1");
      assert.deepEqual([...cleared], ["asset-2"]);
      assert.deepEqual([...toggleSelection(cleared, "asset-2")], []);
    }
    // cross-canvas rows keyed by node id accumulate together
    {
      // The canvases tab keys rows by node id, so picks made after browsing into
      // another canvas must survive alongside the previous ones.
      let selection = new Set<string>();
      for (const id of ["other-node-1", "other-node-2", "other-node-3"])
        selection = toggleSelection(selection, id);
      assert.equal(selection.size, 3);
      assert.deepEqual(
        [...selection].sort(),
        ["other-node-1", "other-node-2", "other-node-3"],
      );
    }
  });
}

// Library Cache
{
  /** The cache wraps these clients; every test starts from an empty page cache. */
  function stub(t: test.TestContext, body: unknown = []) {
    invalidateCached();
    const old = globalThis.fetch;
    const calls: { path: string; method: string }[] = [];
    globalThis.fetch = (async (url: string, options?: RequestInit) => {
      calls.push({ path: String(url), method: options?.method ?? "GET" });
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }) as typeof fetch;
    t.after(() => {
      globalThis.fetch = old;
      invalidateCached();
    });
    return calls;
  }

  test("the asset list is read once for a repeated filter", async (t) => {
    const calls = stub(t);
    await listItems({ kind: "asset", state: "active" });
    await listItems({ kind: "asset", state: "active" });
    assert.equal(calls.length, 1);
    assert.match(calls[0]!.path, /\/api\/library\/items\?kind=asset&state=active$/);

    await listItems({ kind: "asset", state: "active", mediaKind: "image" });
    assert.equal(calls.length, 2);
  });

  test("fresh asks the server again", async (t) => {
    const calls = stub(t);
    await listItems({ kind: "asset" });
    await listItems({ kind: "asset" }, { fresh: true });
    assert.equal(calls.length, 2);
  });

  test("a library write drops the cached lists", async (t) => {
    const calls = stub(t);
    await listItems({ kind: "asset", state: "active" });
    await renameItem("item-a", "新名字");
    await listItems({ kind: "asset", state: "active" });
    assert.deepEqual(
      calls.map((call) => call.method),
      ["GET", "PATCH", "GET"],
    );
  });

  test("the project list is read once while it stays fresh", async (t) => {
    const calls = stub(t, { projects: [], warnings: [] });
    await listWorkspaceProjects();
    await listWorkspaceProjects();
    assert.equal(calls.length, 1);
    assert.equal(calls[0]!.path, "/api/creation/projects");
  });

  test("canvas sources are cached per project", async (t) => {
    const calls = stub(t);
    await canvasSources("project-a");
    await canvasSources("project-a");
    assert.equal(calls.length, 1);
    await canvasSources("project-b");
    assert.equal(calls.length, 2);
  });
}

// Library Naming
{
  /*
   * Regression: canvas node titles ("图片 1") have no extension, and the backend
   * identifies uploads by suffix. Re-inserting such a library item onto a canvas
   * failed with 文件格式不受支持 even though the bytes were a valid PNG.
   */
  test("Library Naming — withMediaSuffix", () => {
    // a bare canvas title gains the suffix implied by its media type
    {
      assert.equal(withMediaSuffix("图片 1", "image/png"), "图片 1.png");
      assert.equal(withMediaSuffix("视频 2", "video/mp4"), "视频 2.mp4");
      assert.equal(withMediaSuffix("旁白", "audio/mpeg"), "旁白.mp3");
      for (const suffix of ["heic", "heif"]) {
        assert.equal(withMediaSuffix("Photo", `image/${suffix}`), `Photo.${suffix}`);
        assert.equal(fileName("Photo", EXTENSIONS[`image/${suffix}`]!), `Photo.${suffix}`);
      }
    }
    // an existing suffix is never duplicated
    {
      assert.equal(withMediaSuffix("图片 1.png", "image/png"), "图片 1.png");
      assert.equal(withMediaSuffix("clip.mp4", "video/mp4"), "clip.mp4");
      assert.equal(withMediaSuffix("note.md", "text/markdown"), "note.md");
    }
    // an unknown media type leaves the name untouched
    {
      assert.equal(withMediaSuffix("素材", undefined), "素材");
      assert.equal(withMediaSuffix("素材", "application/octet-stream"), "素材");
    }
  });

  test("written text preserves shared text extensions and normalizes other names", () => {
    for (const name of [
      "notes.txt",
      "notes.md",
      "notes.markdown",
      "lines.srt",
      "LINES.SRT",
    ])
      assert.equal(writeTextName(name), name);
    assert.equal(writeTextName("notes"), "notes.md");
  });
}

// Subject Library Import
{
  const media: SubjectData = {
    category: "character",
    description: "Library annotation",
    auxiliaries: [],
    main: {
      id: "new",
      kind: "image",
      title: "New",
      src: "https://example.test/new.png",
    },
  };

  test("Subject Library Import — createNode", () => {
    // replacement needs exactly one editable subject and preserves identity and annotations
    {
      const target = createNode(
        "subject",
        { x: 53, y: 79 },
        {
          title: "User title",
          subject: { ...media, description: "User annotation" },
        },
      );
      const other = createNode("image");
      const document = { ...createDocument(), nodes: [target, other] };
      for (const selected of [[], [target.id, other.id], [other.id]])
        assert.ok(subjectImportSelection(document, selected).issue);
      assert.equal(subjectImportSelection(document, [target.id]).issue, null);
      assert.ok(
        subjectImportSelection(
          { ...document, nodes: [{ ...target, locked: true }] },
          [target.id],
        ).issue,
      );
      const next = applyCommand(
        document,
        librarySubjectCommand(
          document,
          [{ title: "Library title", subject: media }],
          { x: 0, y: 0 },
          target.id,
        ),
      );
      assert.equal(next.nodes.length, 2);
      assert.equal(next.nodes[0]!.id, target.id);
      assert.deepEqual(next.nodes[0]!.position, target.position);
      assert.equal(next.nodes[0]!.data.title, "User title");
      assert.equal(next.nodes[0]!.data.subject!.description, "User annotation");
      assert.equal(next.nodes[0]!.data.subject!.main!.id, "new");
    }
    // new imports create independent nodes and replacements reject incompatible outgoing connections
    {
      const source = createNode("subject", undefined, { subject: media });
      const target = createNode("audio");
      const document = {
        ...createDocument(),
        nodes: [source, target],
        edges: [
          {
            id: "out",
            source: source.id,
            target: target.id,
            intent: "generation_input" as const,
          },
        ],
      };
      const added = applyCommand(
        document,
        librarySubjectCommand(
          document,
          [
            { title: "One", subject: media },
            { title: "Two", subject: media },
          ],
          { x: 100, y: 100 },
        ),
      );
      assert.equal(added.nodes.length, 4);
      assert.equal(new Set(added.nodes.map((node) => node.id)).size, 4);
      assert.deepEqual(
        added.nodes.slice(2).map((node) => node.data.title),
        ["One", "Two"],
      );
      assert.throws(
        () =>
          librarySubjectCommand(
            document,
            [
              {
                title: "Video",
                subject: {
                  ...media,
                  main: {
                    id: "video",
                    kind: "video",
                    title: "Video",
                    src: "https://example.test/video.mp4",
                    durationSeconds: 1,
                  },
                },
              },
            ],
            { x: 0, y: 0 },
            source.id,
          ),
        /不兼容/,
      );
      assert.equal(document.nodes[0]!.data.subject!.main!.kind, "image");
    }
    // replacement clears all old incoming assembly provenance in one command
    {
      const upstream = createNode("image", undefined, {
        src: "https://example.test/old.png",
      });
      const target = createNode("subject", undefined, { subject: media });
      const document = {
        ...createDocument(),
        nodes: [upstream, target],
        edges: [
          {
            id: "old",
            source: upstream.id,
            target: target.id,
            intent: "assembly_input" as const,
            assemblySlotId: "main",
          },
        ],
      };
      const next = applyCommand(
        document,
        librarySubjectCommand(
          document,
          [{ title: "New", subject: media }],
          { x: 0, y: 0 },
          target.id,
        ),
      );
      assert.equal(next.edges.length, 0);
      assert.equal(document.edges.length, 1);
    }
    // target comparison follows asset identity while still detecting user edits
    {
      const node = createNode("subject", undefined, {
        subject: {
          ...media,
          main: { ...media.main!, assetId: "owned", src: "blob:first" },
        },
      });
      const canonical = {
        ...node,
        data: {
          ...node.data,
          subject: {
            ...node.data.subject!,
            main: {
              ...node.data.subject!.main!,
              id: "canonical",
              src: "blob:second",
            },
          },
        },
      };
      assert.equal(subjectTargetIdentity(node), subjectTargetIdentity(canonical));
      assert.notEqual(
        subjectTargetIdentity(node),
        subjectTargetIdentity({
          ...canonical,
          data: { ...canonical.data, title: "User changed title" },
        }),
      );
      assert.notEqual(
        subjectTargetIdentity(node),
        subjectTargetIdentity({
          ...canonical,
          data: {
            ...canonical.data,
            subject: {
              ...canonical.data.subject!,
              description: "User changed annotation",
            },
          },
        }),
      );
    }
  });

  test("a completed import preserves unrelated results, viewport and newer target edits", () => {
    const target = createNode("subject", undefined, { subject: media });
    const background = createNode("text", undefined, { text: "Before" });
    const before = { ...createDocument(), nodes: [target, background] };
    const replacement = {
      ...media,
      main: {
        ...media.main!,
        id: "replacement",
        src: "https://example.test/changed.png",
      },
    };
    const committed = applyCommand(
      before,
      librarySubjectCommand(
        before,
        [{ title: "Replace", subject: replacement }],
        { x: 0, y: 0 },
        target.id,
      ),
    );
    const current = {
      ...before,
      viewport: { x: 10, y: 20, zoom: 0.5 },
      nodes: [
        target,
        {
          ...background,
          data: { ...background.data, text: "Background result arrived" },
        },
      ],
    };
    const merged = mergeLibrarySubjectImport(
      current,
      before,
      committed,
      target.id,
    );
    assert.equal(merged.nodes[0]!.data.subject!.main!.id, "replacement");
    assert.equal(merged.nodes[1]!.data.text, "Background result arrived");
    assert.deepEqual(merged.viewport, current.viewport);
    const edited = {
      ...current,
      nodes: [
        { ...target, data: { ...target.data, title: "Newer user title" } },
        current.nodes[1]!,
      ],
    };
    assert.equal(
      mergeLibrarySubjectImport(edited, before, committed, target.id),
      edited,
    );
    const created = applyCommand(
      before,
      librarySubjectCommand(before, [{ title: "New", subject: media }], {
        x: 0,
        y: 0,
      }),
    );
    assert.equal(
      mergeLibrarySubjectImport(created, before, created).nodes.length,
      3,
    );
  });
}

// Subject Media
{
  const image = (id: string): CanvasResource => ({
    id,
    kind: "image",
    title: id,
    src: `https://example.test/${id}.png`,
  });
  const subject: SubjectData = {
    description: "User annotation",
    category: "character",
    auxiliaries: [],
    main: image("main"),
  };

  test("Subject Media — video subjects fit landscape frames while retaining the description cap", async () => {
    // video subjects fit landscape frames while retaining the description cap
    {
      const main = { kind: "video", width: 1280, height: 720 };
      const short = subjectDescriptionLayout(20, main);
      const long = subjectDescriptionLayout(2000, main);
      assert.ok(Math.abs((short.nodeHeight - 52) / 296 - 720 / 1280) < 0.01);
      assert.equal(long.descriptionHeight, 112);
      assert.equal(long.nodeHeight - short.nodeHeight, 92);
      const portrait = subjectDescriptionLayout(2000, {
        ...main,
        width: 720,
        height: 1280,
      });
      assert.ok(portrait.nodeHeight <= SUBJECT_MAX_HEIGHT);
    }
    // auxiliary uploads preserve the main image and fill at most three slots
    {
      let next = subject;
      for (const id of ["one", "two", "three"])
        next = subjectWithResource(next, image(id), "auxiliary");
      assert.equal(next.main, subject.main);
      assert.equal(next.description, subject.description);
      assert.deepEqual(
        next.auxiliaries.map((item) => item.id),
        ["one", "two", "three"],
      );
      assert.equal(subject.auxiliaries.length, 0);
      assert.throws(
        () => subjectWithResource(next, image("four"), "auxiliary"),
        /最多 3/,
      );
      assert.equal(next.auxiliaries.length, 3);
    }
    // auxiliary uploads reject videos, missing primary images and duplicate slots
    {
      const video: CanvasResource = {
        id: "video",
        title: "Video",
        kind: "video",
        src: "https://example.test/video.mp4",
        durationSeconds: 1,
      };
      assert.throws(() => subjectWithResource(subject, video, "auxiliary"), /类型/);
      assert.throws(
        () => subjectWithResource(undefined, image("one"), "auxiliary"),
        /主图片/,
      );
      assert.throws(
        () =>
          subjectWithResource(
            { ...subject, main: video },
            image("one"),
            "auxiliary",
          ),
        /主图片/,
      );
      assert.throws(
        () => subjectWithResource(subject, image("main"), "auxiliary"),
        /重复/,
      );
    }
    // voice selection keeps image slots and the user annotation intact
    {
      const voice: CanvasResource = {
        id: "voice",
        title: "Voice",
        kind: "audio",
        src: "https://example.test/voice.wav",
        durationSeconds: 3,
      };
      const next = subjectWithResource(subject, voice, "voice");
      assert.equal(next.voice, voice);
      assert.equal(next.main, subject.main);
      assert.deepEqual(next.auxiliaries, subject.auxiliaries);
      assert.equal(next.description, subject.description);
    }
    // subject source choices keep slot roles and the 15 second ceiling
    {
      const { subjectChoiceIssue } = await import("../../../apps/web/src/features/library/subjectMedia.ts");
      assert.equal(subjectChoiceIssue("video", 15, "main"), null);
      assert.equal(subjectChoiceIssue("audio", 15, "voice"), null);
      for (const seconds of [0, 16, Infinity]) {
        assert.ok(subjectChoiceIssue("video", seconds, "main"));
        assert.ok(subjectChoiceIssue("audio", seconds, "voice"));
      }
      assert.ok(subjectChoiceIssue("audio", 1, "main"));
      assert.ok(subjectChoiceIssue("video", 1, "auxiliary"));
      assert.ok(subjectChoiceIssue("text", undefined, "main"));
      assert.equal(subjectChoiceIssue("subject", undefined, "main"), null);
      assert.ok(subjectChoiceIssue("subject", undefined, "voice"));
    }
  });
}

// Subject References
{
  function subject() {
    return createNode("subject", undefined, {
      title: "Actor",
      subject: {
        description: "Private user note: never send this to a model",
        category: "character",
        main: {
          id: "main",
          assetId: "main-asset",
          kind: "image",
          title: "Portrait",
          src: "main image",
        },
        auxiliaries: [
          { id: "aux", kind: "image", title: "Side", src: "side image" },
        ],
        voice: {
          id: "voice",
          kind: "audio",
          title: "Voice",
          src: "voice",
          durationSeconds: 3,
        },
      },
    });
  }

  test("Subject References — subject / assistantReferences", () => {
    // subject references contain only media and never carry the user annotation
    {
      const node = subject();
      const references = assistantReferences([node]);
      assert.deepEqual(
        references.map((r) => [r.kind, r.sourceRole]),
        [
          ["image", "main"],
          ["image", "auxiliary:0"],
          ["audio", "voice"],
        ],
      );
      assert.ok(references.every((ref) => ref.text === undefined));
      const inputs = subjectReferenceNodes(node);
      assert.deepEqual(
        inputs.map((n) => n.type),
        ["image", "image", "audio"],
      );
      assert.equal(inputs[0]!.data.backendAssetId, "main-asset");
      assert.ok(
        inputs.every(
          (input) =>
            input.data.subject === undefined && input.data.text === undefined,
        ),
      );
      assert.ok(
        !JSON.stringify([references, inputs]).includes(
          node.data.subject!.description,
        ),
      );
    }
    // description-only and unavailable subjects cannot provide chat or generation references
    {
      const node = subject();
      node.data.subject!.main = undefined;
      assert.equal(canSourceReference(node), false);
      assert.equal(referenceMaterial(node), null);
      assert.deepEqual(assistantReferences([node]), []);
      assert.deepEqual(subjectReferenceNodes(node), []);
      assert.ok(pendingCanvasReferences([node])[0]!.error);
      const missing = subject();
      missing.data.assetState = "missing";
      assert.deepEqual(assistantReferences([missing]), []);
      assert.deepEqual(subjectReferenceNodes(missing), []);
    }
    // editing a user annotation preserves reference identity while persisting the note
    {
      const node = subject();
      const original = assistantReferences([node]);
      const fingerprint = nodeReferenceAsset(node).fingerprint;
      const material = referenceMaterial(node);
      const staged = pendingCanvasReferences([node]);
      const changed = {
        ...node,
        data: {
          ...node.data,
          subject: {
            ...node.data.subject!,
            description: "Updated user note",
          },
        },
      };
      assert.deepEqual(assistantReferences([changed]), original);
      assert.equal(nodeReferenceAsset(changed).fingerprint, fingerprint);
      assert.equal(referenceMaterial(changed), material);
      assert.equal(
        samePendingReferences(staged, pendingCanvasReferences([changed])),
        true,
      );
      const saved = serializeDocument({ ...createDocument(), nodes: [changed] });
      assert.ok(saved.ok);
      const restored = parseDocument(saved.value);
      assert.ok(restored.ok);
      assert.equal(
        restored.value.nodes[0]!.data.subject!.description,
        "Updated user note",
      );
      assert.deepEqual(assistantReferences(restored.value.nodes), original);
    }
  });
}

// Project Assets
{
  test("Project Assets — createNode", () => {
    // cross-project copies include nested media, deduplicate sources and detach foreign node IDs
    {
      const document = createDocument("source");
      const image = {
        id: "image-resource",
        nodeId: "foreign-node",
        kind: "image" as const,
        title: "image",
        src: "data:image/png;base64,aGVsbG8=",
        width: 200,
        height: 100,
        mimeType: "image/png",
      };
      const audio = {
        id: "audio-resource",
        kind: "audio" as const,
        title: "voice",
        src: "data:audio/wav;base64,aGVsbG8=",
        durationSeconds: 3,
        mimeType: "audio/wav",
      };
      document.nodes = [
        createNode("image", { x: 0, y: 0 }, resourceNodeData(image)),
        createNode(
          "subject",
          { x: 400, y: 0 },
          {
            subject: {
              description: "",
              category: "",
              main: image,
              auxiliaries: [],
              voice: audio,
            },
          },
        ),
      ];
      image.nodeId = document.nodes[0]!.id;
      const before = structuredClone(document);
      const saved = serializeDocument(document);
      assert.ok(saved.ok, saved.ok ? "" : saved.error.message);
      const loaded = parseDocument(saved.value);
      assert.ok(loaded.ok);
      assert.equal(loaded.value.nodes[0]!.data.mediaRole, "asset");
      const assets = projectAssets(loaded.value);
      assert.equal(assets.length, 2);
      assert.ok(assets.every((asset) => asset.nodeId === undefined));
      const destination = createDocument("destination");
      destination.nodes = assets.map((asset, i) =>
        createNode(asset.kind, { x: i * 400, y: 0 }, resourceNodeData(asset)),
      );
      const copy = serializeDocument(destination);
      assert.ok(copy.ok);
      assert.equal(destination.nodes[1]!.data.media!.durationSeconds, 3);
      assert.equal(destination.nodes[0]!.data.media!.width, 200);
      assert.deepEqual(document, before);
    }
    // media purpose survives storage and undo comparisons without guessing legacy provenance
    {
      const node = createNode("video");
      assert.equal(node.data.mediaRole, "generation");
      const parsed = parseNodeData(node.type, node.data);
      assert.ok(parsed.ok);
      assert.equal(parsed.value.mediaRole, "generation");
      assert.equal(
        sameNodeData(node.data, { ...node.data, mediaRole: "asset" }),
        false,
      );
      const { mediaRole: _oldRole, ...legacy } = node.data;
      const old = parseNodeData(node.type, legacy);
      assert.ok(old.ok);
      assert.equal(old.value.mediaRole, undefined);
      assert.equal(
        parseNodeData(node.type, { ...node.data, mediaRole: "unknown" }).ok,
        false,
      );
    }
  });
}

// Download Assets
{
  test("Download Assets — inline base64 media preserves all bytes and codec MIME parameters", async () => {
    // inline base64 media preserves all bytes and codec MIME parameters
    {
      const bytes = Uint8Array.from([0, 1, 127, 128, 255]);
      const blob = dataUrlToBlob(`data:video/webm;codecs=vp8;base64,${Buffer.from(bytes).toString("base64")}`);
      assert.equal(blob.type, "video/webm;codecs=vp8");
      assert.deepEqual(new Uint8Array(await blob.arrayBuffer()), bytes);
      assert.deepEqual(new Uint8Array(await dataUrlToBlob("data:audio/wav;base64,AAE%3D").arrayBuffer()), new Uint8Array([0, 1]));
    }
    // percent encoded SVG and binary data preserve source bytes without network access
    {
      const svg = '<svg xmlns="http://www.w3.org/2000/svg"><text>清晨 + 远山</text></svg>';
      const blob = dataUrlToBlob(`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`);
      assert.equal(await blob.text(), svg);
      assert.deepEqual(new Uint8Array(await dataUrlToBlob("data:application/octet-stream,%00%FF%80+").arrayBuffer()), new Uint8Array([0, 255, 128, 43]));
      assert.equal(await dataUrlToBlob("data:,清晨+湖水").text(), "清晨+湖水");
      assert.throws(() => dataUrlToBlob("data:video/webm;base64,not valid!"), /数据损坏/);
      assert.throws(() => dataUrlToBlob("data:image/png;base64"), /格式无效/);
      assert.throws(() => dataUrlToBlob("https://example.test/movie.webm"), /格式无效/);
    }
    // download names use the actual MIME and do not duplicate matching suffixes
    {
      assert.equal(downloadFilename("镜头 · 裁剪", "video/webm;codecs=vp8,opus"), "镜头 · 裁剪.webm");
      assert.equal(downloadFilename("音轨.wav", "audio/wav"), "音轨.wav");
      assert.equal(downloadFilename("音轨.MP3", "audio/mpeg"), "音轨.MP3");
      assert.equal(downloadFilename("原图.jpeg", "image/jpeg"), "原图.jpeg");
      assert.equal(downloadFilename("原图.jpg", "image/png"), "原图.png");
      assert.equal(downloadFilename("录音.mp4", "audio/x-wav"), "录音.wav");
      assert.equal(downloadFilename("草稿.txt", "text/plain"), "草稿.txt");
      assert.equal(downloadFilename("未知.bin", "application/octet-stream"), "未知.bin");
    }
  });
}

// Voice Library
{
  test("voice registration keeps all upload data in the multipart body", async (test) => {
    const fields = {
      name: "Narrator",
      connectionId: "sample-connection",
      consent: "sample-consent-id",
      refText: "Sample transcript",
      speakerDescription: "Sample description",
    };
    const file = new File(["sample audio"], "sample.wav", { type: "audio/wav" });
    const send = test.mock.method(
      globalThis,
      "fetch",
      async (url: string, options: RequestInit) => {
        assert.equal(url, "/api/voices?modelConfigId=model-1");
        assert.equal(new Headers(options.headers).has("Content-Type"), false);
        assert.ok(options.body instanceof FormData);
        assert.equal(options.body.get("audio_sample"), file);
        for (const [name, value] of Object.entries(fields))
          assert.equal(options.body.get(name), value);
        return Response.json({ voiceId: "server-id" });
      },
    );
    assert.equal(
      (await createVoice("model-1", file, fields)).voiceId,
      "server-id",
    );
    assert.equal(send.mock.callCount(), 1);
  });

  const selection = {
    connectionId: "service-a",
    voiceId: "Alice",
    source: "uploaded" as const,
    name: "Alice",
    hasReferenceAudio: true,
    embeddingDim: null,
    refText: "Hello.",
  };
  const config: ModelConfig = {
    id: "model-a",
    kind: "audio",
    modelId: "MOSS-TTS",
    url: "http://localhost:8000/v1",
    connectionType: "self_hosted",
    protocol: "openai",
    authMode: "none",
    inputRules: {
      profile: "tts",
      allowedKinds: [],
      maxImages: 0,
      maxVideos: 0,
      maxAudios: 0,
      videoModes: [],
      voiceLibrary: {
        provider: "vllm_omni",
        connectionId: "service-a",
        requiresTranscript: false,
        acceptsTranscript: true,
        requiresReferenceAudio: false,
        canDelete: true,
        supportsUploadedVoices: true,
        referenceEmbeddingDimension: null,
        maxBytes: 1000000,
        formats: ["wav"],
        minSeconds: null,
        maxSeconds: null,
      },
    },
  };
  const settings = {
    ...generationDefaults("audio"),
    modelConfigId: config.id,
    audioCreationType: "audio" as const,
    audioMode: "tts" as const,
    prompt: "Hello world",
    voiceName: "Alice",
    voiceSelection: selection,
  };

  test("Voice Library — switching speech models retains only a compatible connection-scoped voice", () => {
    // switching speech models retains only a compatible connection-scoped voice
    {
      const next = serviceGenerationSettings(
        settings,
        { ...config, modelId: "Another-TTS" },
        [],
        true,
      );
      assert.deepEqual(next.voiceSelection, selection);
      assert.equal(next.voiceName, "Alice");
      const other = serviceGenerationSettings(
        settings,
        {
          ...config,
          inputRules: {
            ...config.inputRules,
            voiceLibrary: {
              ...config.inputRules.voiceLibrary!,
              connectionId: "service-b",
            },
          },
        },
        [],
        true,
      );
      assert.equal(other.voiceName, undefined);
      assert.equal(other.voiceSelection, undefined);
    }
    // a changed endpoint/account cannot silently use the previous voice without switching models
    {
      const changed = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: {
            ...config.inputRules.voiceLibrary!,
            connectionId: "changed-account",
          },
        },
      };
      assert.ok(backendBlocker(settings, [], [changed]));
      assert.equal(backendBlocker(settings, [], [config]), null);
    }
    // Drama3 requires stored transcript and Nano does not treat default as reference audio
    {
      const drama = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: {
            ...config.inputRules.voiceLibrary!,
            requiresTranscript: true,
          },
        },
      };
      assert.ok(
        backendBlocker(
          { ...settings, voiceSelection: { ...selection, refText: null } },
          [],
          [drama],
        ),
      );
      assert.equal(backendBlocker(settings, [], [drama]), null);
      const nano = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: {
            ...config.inputRules.voiceLibrary!,
            requiresReferenceAudio: true,
          },
        },
      };
      assert.ok(
        backendBlocker(
          {
            ...settings,
            voiceName: "default",
            voiceSelection: {
              ...selection,
              voiceId: "default",
              hasReferenceAudio: false,
            },
          },
          [],
          [nano],
        ),
      );
      assert.ok(
        backendBlocker(
          { ...settings, voiceName: "default", voiceSelection: undefined },
          [],
          [nano],
        ),
      );
    }
    // voice identity survives the canvas boundary with an independent copy
    {
      const copy = copyGenerationSettings(settings);
      assert.deepEqual(copy.voiceSelection, selection);
      assert.notEqual(copy.voiceSelection, selection);
      assert.equal(isGenerationSettings(settings), true);
      assert.equal(
        isGenerationSettings({ ...settings, voiceSelection: { voiceId: "Alice" } }),
        false,
      );
    }
    // an upload transcript requirement permits plain speech and the default voice
    {
      const capabilities = {
        ...config.inputRules.voiceLibrary!,
        requiresTranscript: true,
      };
      const plain = {
        ...selection,
        source: "builtin" as const,
        voiceId: "default",
        hasReferenceAudio: false,
        refText: null,
      };
      assert.equal(voiceIssue(undefined, capabilities), null);
      assert.equal(voiceIssue(plain, capabilities), null);
      assert.equal(
        voiceIssue({ ...selection, refText: null }, capabilities),
        "voiceLibrary.transcriptRequired",
      );
      assert.equal(voiceIssue(selection, capabilities), null);
    }
  });

  test("Voice Library — a keyless connection accepts the id released before the KDF change", () => {
    // a keyless connection accepts the id released before the KDF change
    {
      const legacy = "b".repeat(64);
      const capabilities = {
        ...config.inputRules.voiceLibrary!,
        legacyConnectionId: legacy,
      };
      assert.equal(voiceIssue(selection, capabilities), null);
      assert.equal(voiceIssue({ ...selection, connectionId: legacy }, capabilities), null);
      assert.equal(voiceConnectionMatches(legacy, capabilities), true);
      assert.equal(voiceConnectionMatches(capabilities.connectionId, capabilities), true);
      assert.equal(voiceConnectionMatches("c".repeat(64), capabilities), false);
      assert.equal(voiceConnectionMatches(undefined, capabilities), false);
      assert.equal(
        voiceIssue({ ...selection, connectionId: "c".repeat(64) }, capabilities),
        "voiceLibrary.connectionChanged",
      );
      assert.equal(
        voiceIssue({ ...selection, connectionId: legacy }, {
          ...capabilities,
          legacyConnectionId: null,
        }),
        "voiceLibrary.connectionChanged",
      );
      assert.equal(
        voiceConnectionMatches(legacy, { ...capabilities, legacyConnectionId: null }),
        false,
      );
    }
    // a legacy selection still highlights its row on the current connection
    {
      const legacy = "b".repeat(64);
      const capabilities = {
        ...config.inputRules.voiceLibrary!,
        legacyConnectionId: legacy,
      };
      const row = { connectionId: capabilities.connectionId, voiceId: selection.voiceId };
      assert.equal(
        voiceRowSelected(row, { ...selection, connectionId: legacy }, capabilities),
        true,
      );
      assert.equal(voiceRowSelected(row, selection, capabilities), true);
      assert.equal(voiceRowSelected({ ...row, voiceId: "Other" }, selection, capabilities), false);
      assert.equal(
        voiceRowSelected(row, { ...selection, connectionId: "c".repeat(64) }, capabilities),
        false,
      );
      assert.equal(voiceRowSelected(row, undefined, capabilities), false);
    }
    // scoped provider names are not coerced into legacy ASCII identifiers
    {
      const value = {
        ...settings,
        voiceName: "我的音色",
        voiceSelection: { ...selection, voiceId: "我的音色", name: "我的音色" },
      };
      assert.equal(backendBlocker(value, [], [config]), null);
      assert.equal(
        serviceGenerationSettings(value, config, [], true).voiceName,
        "我的音色",
      );
    }
    // uploaded voices cannot follow a switch to CustomVoice and direct embeddings must match Base dimensions
    {
      const custom = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: {
            ...config.inputRules.voiceLibrary!,
            supportsUploadedVoices: false,
          },
        },
      };
      assert.ok(backendBlocker(settings, [], [custom]));
      assert.equal(
        serviceGenerationSettings(settings, custom, [], true).voiceSelection,
        undefined,
      );
      const base = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: {
            ...config.inputRules.voiceLibrary!,
            requiresReferenceAudio: true,
            referenceEmbeddingDimension: 1024,
          },
        },
      };
      const direct = {
        ...settings,
        voiceSelection: {
          ...selection,
          hasReferenceAudio: false,
          embeddingDim: 1024,
        },
      };
      assert.equal(backendBlocker(direct, [], [base]), null);
      assert.ok(
        backendBlocker(
          direct,
          [],
          [
            {
              ...base,
              inputRules: {
                ...base.inputRules,
                voiceLibrary: {
                  ...base.inputRules.voiceLibrary!,
                  referenceEmbeddingDimension: 2048,
                },
              },
            },
          ],
        ),
      );
    }
    // direct embeddings report the same incompatibility as the voice registry
    {
      const capabilities = {
        ...config.inputRules.voiceLibrary!,
        requiresReferenceAudio: true,
        requiresTranscript: true,
        referenceEmbeddingDimension: 1024,
      };
      const direct = { ...selection, hasReferenceAudio: false, refText: null };
      assert.equal(
        voiceIssue({ ...direct, embeddingDim: 2048 }, capabilities),
        "voiceLibrary.modelUnsupported",
      );
      assert.equal(
        voiceIssue(direct, capabilities),
        "voiceLibrary.referenceRequired",
      );
      assert.equal(
        voiceIssue({ ...direct, embeddingDim: 1024 }, capabilities),
        "voiceLibrary.transcriptRequired",
      );
      assert.equal(
        voiceIssue({ ...selection, embeddingDim: 2048 }, capabilities),
        null,
      );
    }
  });

  test("Voice Library — backendBlocker / serviceGenerationSettings", () => {
    // a model that lost its voice library cannot strand a node on the old voice
    {
      // The operator edited this same model config into a plain OpenAI-compatible
      // TTS, so the node keeps its modelId but the capability is gone. The composer
      // only offers the library while that capability exists, so a stored selection
      // would block generation with no control left to replace it.
      const withoutLibrary = {
        ...config,
        inputRules: {
          ...config.inputRules,
          voiceLibrary: undefined,
        },
      };
      assert.ok(
        backendBlocker(settings, [], [withoutLibrary]),
        "the raw settings are blocked on a voice the model cannot use",
      );
      const serviced = serviceGenerationSettings(
        settings,
        withoutLibrary,
        [],
        false,
      );
      assert.equal(serviced.voiceSelection, undefined);
      assert.equal(serviced.voiceName, undefined);
      assert.equal(backendBlocker(serviced, [], [withoutLibrary]), null);
    }
    // a model that keeps its voice library still retains the stored selection
    {
      const serviced = serviceGenerationSettings(settings, config, [], false);
      assert.deepEqual(serviced.voiceSelection, selection);
      assert.equal(serviced.voiceName, "Alice");
      assert.equal(backendBlocker(serviced, [], [config]), null);
    }
  });

  /** The composer reads a node through here, so this is the boundary that decides
   * what the blocker and the run both see after a model configuration changes. */
  function readSettings(models: readonly ModelConfig[]) {
    const node = createNode("audio", { x: 0, y: 0 });
    return getNodeGenerationSettings(
      { ...node, data: { ...node.data, settings } },
      models,
    );
  }

  test("Voice Library — readSettings", () => {
    // reopening a node on a model without the voice library drops the stored voice
    {
      const withoutLibrary = {
        ...config,
        inputRules: { ...config.inputRules, voiceLibrary: undefined },
      };
      const read = readSettings([withoutLibrary]);
      assert.equal(read.voiceSelection, undefined);
      assert.equal(read.voiceName, undefined);
      assert.equal(voiceIssue(read.voiceSelection, undefined), null);
    }
    // reopening a node on a model that keeps the library still reads its voice
    {
      const read = readSettings([config]);
      assert.deepEqual(read.voiceSelection, selection);
      assert.equal(read.voiceName, "Alice");
    }
  });
}
