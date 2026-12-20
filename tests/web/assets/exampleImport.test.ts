import assert from "node:assert/strict";
import test from "node:test";
import {
  ExampleError,
  EXAMPLE_MAX_BYTES,
  fetchExampleBytes,
  fetchExampleCanvas,
  normalizeToCanvas,
} from "../../../apps/web/src/features/canvas/workspace/example/exampleDownload.ts";
import {
  type ExampleEntry,
  BUILTIN_EXAMPLE_CATALOG,
  EXAMPLE_CATALOG_SCHEMA_VERSION,
  availableExamples,
  compareAppVersions,
  exampleById,
  exampleUrlAllowed,
  loadExampleCatalog,
  parseExampleCatalog,
  parseExampleEntry,
} from "../../../apps/web/src/features/canvas/workspace/example/exampleCatalog.ts";
import {
  runExampleImport,
  type ExampleStatus,
} from "../../../apps/web/src/features/canvas/workspace/example/useExampleImport.ts";
import { exampleDocument } from "../../../apps/web/src/features/library/assets.ts";
import { createZip } from "../../../apps/web/src/features/library/zipArchive.ts";

// Example Import
{
  const entry: ExampleEntry = {
    id: "image-canvas",
    title: { "zh-CN": "图像创作示例画布", "en-US": "Image creation example canvas" },
    url: "https://lz.qaiu.top/parser?url=x",
    bytes: 2048,
  };

  const archive = new Uint8Array([0x50, 0x4b, 0x03, 0x04, 1, 2, 3]);

  function recorder(): { phases: string[]; statuses: ExampleStatus[] } {
    const statuses: ExampleStatus[] = [];
    return { statuses, phases: [] as string[] };
  }

  test("Example Import — runExampleImport", async () => {
    // a successful import reports every phase and hands over the archive
    {
      const statuses: ExampleStatus[] = [];
      let received: Blob | undefined;
      let released = false;
      const result = await runExampleImport(
        entry,
        {
          fetchCanvas: async () => ({
            bytes: archive,
            kind: "zip-wrapper",
            outerBytes: 9,
            release: () => {
              released = true;
            },
          }),
          importCanvas: async (blob) => {
            received = blob;
          },
        },
        new AbortController().signal,
        (status) => statuses.push(status),
      );
      assert.deepEqual(
        statuses.map((status) => status.phase),
        ["downloading", "importing", "done"],
      );
      assert.equal(statuses[2]?.title, entry.title["zh-CN"]);
      assert.equal(result.kind, "zip-wrapper");
      assert.equal(result.outerBytes, 9);
      assert.ok(received instanceof Blob);
      assert.deepEqual(new Uint8Array(await received!.arrayBuffer()), archive);
      // The download is released once the import settles.
      assert.equal(released, true);
    }
    // a download failure is classified and rethrown
    {
      const statuses: ExampleStatus[] = [];
      await assert.rejects(
        runExampleImport(
          entry,
          {
            fetchCanvas: async () => {
              throw new ExampleError("html");
            },
            importCanvas: async () => {},
          },
          new AbortController().signal,
          (status) => statuses.push(status),
        ),
        (error: unknown) => error instanceof ExampleError && error.code === "html",
      );
      assert.deepEqual(
        statuses.map((status) => status.phase),
        ["downloading", "failed"],
      );
      assert.deepEqual(statuses.at(-1), { phase: "failed", code: "html", httpStatus: undefined });
    }
    // an HTTP failure keeps its status for the message
    {
      const statuses: ExampleStatus[] = [];
      await assert.rejects(
        runExampleImport(
          entry,
          {
            fetchCanvas: async () => {
              throw new ExampleError("http", "status 403", 403);
            },
            importCanvas: async () => {},
          },
          new AbortController().signal,
          (status) => statuses.push(status),
        ),
      );
      assert.equal(statuses.at(-1)?.code, "http");
      assert.equal(statuses.at(-1)?.httpStatus, 403);
    }
    // an unexpected import failure is reported as unknown
    {
      const statuses: ExampleStatus[] = [];
      await assert.rejects(
        runExampleImport(
          entry,
          {
            fetchCanvas: async () => ({
              bytes: archive,
              kind: "canvas",
              outerBytes: 7,
              release: () => {},
            }),
            importCanvas: async () => {
              throw new Error("switch failed");
            },
          },
          new AbortController().signal,
          (status) => statuses.push(status),
        ),
        /switch failed/,
      );
      assert.deepEqual(
        statuses.map((status) => status.phase),
        ["downloading", "importing", "failed"],
      );
      assert.equal(statuses.at(-1)?.code, "unknown");
    }
    // download progress reaches the status before the import starts
    {
      const statuses: ExampleStatus[] = [];
      await runExampleImport(
        entry,
        {
          fetchCanvas: async (_entry, options) => {
            options?.onProgress?.(64, 256);
            options?.onProgress?.(256, 256);
            return {
              bytes: archive,
              kind: "canvas",
              outerBytes: 256,
              release: () => {},
            };
          },
          importCanvas: async () => {},
        },
        new AbortController().signal,
        (status) => statuses.push(status),
      );
      const downloading = statuses.filter((status) => status.phase === "downloading");
      assert.deepEqual(
        downloading.map((status) => [status.received, status.total]),
        [
          [undefined, undefined],
          [64, 256],
          [256, 256],
        ],
      );
    }
  });

  test("Example Import — a failed import still releases the download", async () => {
    // a failed import still releases the download
    {
      let released = false;
      await assert.rejects(
        runExampleImport(
          entry,
          {
            fetchCanvas: async () => ({
              bytes: archive,
              kind: "canvas",
              outerBytes: 7,
              release: () => {
                released = true;
              },
            }),
            importCanvas: async () => {
              throw new Error("boom");
            },
          },
          new AbortController().signal,
          () => {},
        ),
      );
      assert.equal(released, true);
    }
    // cancelling after the download skips the import entirely
    {
      const controller = new AbortController();
      const statuses: ExampleStatus[] = [];
      let imported = false;
      await assert.rejects(
        runExampleImport(
          entry,
          {
            fetchCanvas: async () => {
              controller.abort();
              return {
                bytes: archive,
                kind: "canvas",
                outerBytes: 7,
                release: () => {},
              };
            },
            importCanvas: async () => {
              imported = true;
            },
          },
          controller.signal,
          (status) => statuses.push(status),
        ),
        (error: unknown) => error instanceof ExampleError && error.code === "aborted",
      );
      assert.equal(imported, false);
      assert.equal(statuses.at(-1)?.code, "aborted");
    }
  });
}

// Example Catalog
{
  const validItem = {
    id: "image-canvas",
    title: { "zh-CN": "图像示例", "en-US": "Image example" },
    url: "https://lz.qaiu.top/parser?url=https://example.test/x&pwd=1",
    bytes: 1024,
    sha256: "a".repeat(64),
  };

  function catalogWith(items: unknown[]) {
    return { schemaVersion: EXAMPLE_CATALOG_SCHEMA_VERSION, items };
  }

  test("Example Catalog — the shipped catalog is valid and offers both samples", () => {
    // the shipped catalog is valid and offers both samples
    {
      const parsed = parseExampleCatalog(BUILTIN_EXAMPLE_CATALOG);
      assert.deepEqual(parsed.rejected, []);
      assert.equal(parsed.catalog.items.length, 2);
      assert.deepEqual(
        parsed.catalog.items.map((item) => item.id),
        ["image-canvas", "video-canvas"],
      );
      assert.equal(exampleById(parsed.catalog, "video-canvas")?.contentKind, "zip-wrapper");
    }
    // only https on an allowed host is downloadable
    {
      assert.equal(exampleUrlAllowed("https://lz.qaiu.top/parser?url=x"), true);
      assert.equal(exampleUrlAllowed("https://bucket.oss-cn-hangzhou.aliyuncs.com/a.canvas"), true);
      assert.equal(exampleUrlAllowed("http://lz.qaiu.top/parser?url=x"), false);
      assert.equal(exampleUrlAllowed("https://evil.test/a.canvas"), false);
      assert.equal(exampleUrlAllowed("not a url"), false);
    }
    // a bad row is dropped without hiding the good ones
    {
      const parsed = parseExampleCatalog(
        catalogWith([
          validItem,
          { ...validItem, id: "insecure", url: "http://lz.qaiu.top/x" },
          { ...validItem, id: "foreign", url: "https://evil.test/x" },
          { ...validItem, id: "image-canvas" },
          { ...validItem, id: "no-title", title: { "zh-CN": "" } },
          { ...validItem, id: "bad-digest", sha256: "xyz" },
          { ...validItem, id: "bad-version", minAppVersion: "v1" },
        ]),
      );
      assert.deepEqual(
        parsed.catalog.items.map((item) => item.id),
        ["image-canvas"],
      );
      const reasons = parsed.rejected.map((entry) => entry.reason);
      assert.ok(reasons.some((reason) => reason.includes("allowed host")));
      assert.ok(reasons.includes("duplicate id"));
      assert.ok(reasons.some((reason) => reason.includes("zh-CN")));
      assert.ok(reasons.some((reason) => reason.includes("sha256")));
      assert.ok(reasons.some((reason) => reason.includes("minAppVersion")));
    }
    // structural problems reject the document instead of half-parsing it
    {
      assert.throws(() => parseExampleCatalog(null), /not an object/);
      assert.throws(
        () => parseExampleCatalog({ schemaVersion: 2, items: [] }),
        /schemaVersion/,
      );
      assert.throws(
        () => parseExampleCatalog({ schemaVersion: 1, items: "nope" }),
        /items must be an array/,
      );
    }
    // an entry keeps its optional hints and defaults contentKind to auto
    {
      const parsed = parseExampleEntry({ ...validItem, sha256: undefined });
      assert.ok("entry" in parsed);
      assert.equal(parsed.entry.contentKind, "auto");
      assert.equal(parsed.entry.sha256, undefined);
      assert.equal(parsed.entry.inner, undefined);
    }
  });

  test("Example Catalog — versions compare numerically, not as strings", () => {
    // versions compare numerically, not as strings
    {
      assert.equal(compareAppVersions("0.1.4", "0.1.4"), 0);
      assert.equal(compareAppVersions("0.1.10", "0.1.9"), 1);
      assert.equal(compareAppVersions("0.2", "0.10"), -1);
      assert.equal(compareAppVersions("1", "1.0.0"), 0);
    }
    // newer samples stay out of older builds
    {
      const catalog = parseExampleCatalog(
        catalogWith([validItem, { ...validItem, id: "future", minAppVersion: "0.2.0" }]),
      ).catalog;
      assert.deepEqual(
        availableExamples(catalog, "0.1.4").map((item) => item.id),
        ["image-canvas"],
      );
      assert.deepEqual(
        availableExamples(catalog, "0.2.0").map((item) => item.id),
        ["image-canvas", "future"],
      );
    }
    // an unknown app version skips the gate instead of hiding every sample
    {
      const catalog = parseExampleCatalog(
        catalogWith([validItem, { ...validItem, id: "future", minAppVersion: "0.2.0" }]),
      ).catalog;
      assert.deepEqual(
        availableExamples(catalog).map((item) => item.id),
        ["image-canvas", "future"],
      );
    }
  });

  function stubFetch(
    responses: Record<string, () => Promise<Response> | Response>,
  ): typeof fetch {
    return (async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      const handler = responses[url];
      if (!handler) throw new Error(`unexpected url ${url}`);
      return handler();
    }) as typeof fetch;
  }

  function json(body: unknown): Response {
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }

  test("Example Catalog — loadExampleCatalog", async () => {
    // the remote catalog wins when it is usable
    {
      const result = await loadExampleCatalog({
        remoteUrl: "https://example.test/catalog.json",
        fetchImpl: stubFetch({
          "https://example.test/catalog.json": () =>
            json(catalogWith([{ ...validItem, id: "remote-only" }])),
        }),
      });
      assert.equal(result.source, "remote");
      assert.deepEqual(
        result.catalog.items.map((item) => item.id),
        ["remote-only"],
      );
    }
    // a malformed remote catalog falls back to the bundled copy
    {
      const result = await loadExampleCatalog({
        remoteUrl: "https://example.test/catalog.json",
        fetchImpl: stubFetch({
          "https://example.test/catalog.json": () => json({ schemaVersion: 99, items: [] }),
        }),
      });
      assert.equal(result.source, "code");
      assert.deepEqual(
        result.catalog.items.map((item) => item.id),
        ["image-canvas", "video-canvas"],
      );
    }
    // an unreachable remote still leaves the bundled samples
    {
      const result = await loadExampleCatalog({
        remoteUrl: "https://example.test/catalog.json",
        fetchImpl: stubFetch({
          "https://example.test/catalog.json": () => {
            throw new Error("offline");
          },
        }),
      });
      assert.equal(result.source, "code");
      assert.equal(result.catalog.items.length, 2);
    }
    // the bundled copy is the one the build ships
    {
      const result = await loadExampleCatalog();
      assert.equal(result.source, "code");
      assert.deepEqual(
        result.catalog.items.map((item) => item.id),
        ["image-canvas", "video-canvas"],
      );
      assert.deepEqual(result.rejected, []);
    }
  });
}

// Example Document
{
  test("example prepares raster images and distinguishes generation from assembly references", async () => {
    const previousImage = globalThis.Image;
    const previousDocument = globalThis.document;
    const sources: string[] = [];
    globalThis.Image = class {
      naturalWidth = 1200;
      naturalHeight = 1000;
      onload?: () => void;
      set src(value: string) {
        sources.push(value);
        this.onload?.();
      }
    } as unknown as typeof Image;
    globalThis.document = {
      createElement: () => ({
        getContext: () => ({ drawImage() {} }),
        toDataURL: (mime: string) => `data:${mime};base64,example`,
      }),
    } as unknown as Document;
    try {
      const document = await exampleDocument();
      assert.equal(sources.length, 2);
      const images = document.nodes.filter((node) => node.type === "image");
      assert.equal(images.length, 2);
      for (const image of images) {
        assert.equal(image.data.mimeType, "image/png");
        assert.match(image.data.src!, /^data:image\/png;/);
        assert.notEqual(image.data.mediaRole, "generation");
      }
      for (const edge of document.edges) {
        const target = document.nodes.find((node) => node.id === edge.target)!;
        if (["timeline", "subject"].includes(target.type))
          assert.equal(edge.intent, "assembly_input");
        else {
          const source = document.nodes.find((node) => node.id === edge.source)!;
          assert.ok(["text", "image", "video", "audio"].includes(source.type));
          assert.equal(target.data.mediaRole, "generation");
        }
      }
      const timeline = document.nodes.find((node) => node.type === "timeline")!;
      assert.deepEqual(
        timeline.data.timeline!.tracks[0]!.clips.map((clip) => clip.resource.src),
        images.map((node) => node.data.src),
      );
      const subject = document.nodes.find((node) => node.type === "subject")!;
      assert.equal(subject.data.subject!.main!.src, images[0]!.data.src);

      const english = await exampleDocument("en-US");
      assert.equal(english.title, "Light and Mountain · Shot Study");
      assert.equal(
        english.nodes.find((node) => node.type === "text")!.data.title,
        "Creative direction",
      );
      assert.equal(
        english.nodes.find((node) => node.type === "timeline")!.data.timeline!
          .tracks[0]!.title,
        "Video track",
      );
    } finally {
      globalThis.Image = previousImage;
      globalThis.document = previousDocument;
    }
  });
}

// Example Download
{
  const encoder = new TextEncoder();
  const decoder = new TextDecoder();

  /** A minimal but structurally valid `.canvas` archive. */
  async function canvasArchive(title = "示例"): Promise<Blob> {
    return createZip([
      {
        path: "manifest.json",
        data: encoder.encode(
          JSON.stringify({
            magic: "opendirector-canvas",
            formatVersion: 2,
            document: "canvas.json",
            assets: [],
          }),
        ),
        compress: true,
      },
      {
        path: "canvas.json",
        data: encoder.encode(JSON.stringify({ title, nodes: [] })),
        compress: true,
      },
    ]);
  }

  /** The shipped samples: an outer ZIP holding exactly one `.canvas`. */
  async function wrappedArchive(): Promise<Blob> {
    const inner = new Uint8Array(await (await canvasArchive("包裹")).arrayBuffer());
    return createZip([{ path: "图像创作示例画布.canvas", data: inner }]);
  }

  async function bytesOf(blob: Blob): Promise<Uint8Array> {
    return new Uint8Array(await blob.arrayBuffer());
  }

  function entry(overrides: Partial<ExampleEntry> = {}): ExampleEntry {
    return {
      id: "test",
      title: { "zh-CN": "测试", "en-US": "Test" },
      url: "https://lz.qaiu.top/parser?url=x",
      ...overrides,
    };
  }

  async function rejection(promise: Promise<unknown>): Promise<ExampleError> {
    try {
      await promise;
    } catch (error) {
      assert.ok(error instanceof ExampleError, `expected ExampleError, got ${error}`);
      return error;
    }
    throw new Error("expected the call to fail");
  }

  test("Example Download — normalizeToCanvas", async () => {
    // a plain archive passes through untouched
    {
      const archive = await bytesOf(await canvasArchive());
      const normalized = await normalizeToCanvas(archive);
      assert.equal(normalized.kind, "canvas");
      assert.equal(normalized.innerEntry, undefined);
      assert.deepEqual(normalized.bytes, archive);
    }
    // a ZIP wrapping one .canvas is unwrapped exactly one level
    {
      const outer = await bytesOf(await wrappedArchive());
      const normalized = await normalizeToCanvas(outer);
      assert.equal(normalized.kind, "zip-wrapper");
      assert.equal(normalized.innerEntry, "图像创作示例画布.canvas");
      assert.notDeepEqual(normalized.bytes, outer);
      // The unwrapped bytes are themselves a readable archive.
      const inner = await normalizeToCanvas(normalized.bytes);
      assert.equal(inner.kind, "canvas");
      assert.match(decoder.decode(normalized.bytes.subarray(0, 2)), /PK/);
    }
    // a ZIP with two .canvas entries is ambiguous, never guessed
    {
      const one = new Uint8Array(await (await canvasArchive("a")).arrayBuffer());
      const two = new Uint8Array(await (await canvasArchive("b")).arrayBuffer());
      const outer = await bytesOf(
        await createZip([
          { path: "a.canvas", data: one },
          { path: "b.canvas", data: two },
        ]),
      );
      assert.equal((await rejection(normalizeToCanvas(outer))).code, "ambiguous");
    }
    // a ZIP without any .canvas entry is ambiguous
    {
      const outer = await bytesOf(
        await createZip([{ path: "readme.txt", data: encoder.encode("nothing here") }]),
      );
      assert.equal((await rejection(normalizeToCanvas(outer))).code, "ambiguous");
    }
    // an HTML login page is reported as html, not as a damaged archive
    {
      const page = encoder.encode("<!doctype html><html><body>请登录</body></html>");
      assert.equal((await rejection(normalizeToCanvas(page))).code, "html");
    }
  });

  test("Example Download — rejection / normalizeToCanvas", async () => {
    // JSON error bodies and plain text are rejected as HTML-ish markup
    {
      const body = encoder.encode('{"errno":-62,"error":"need login"}');
      assert.equal((await rejection(normalizeToCanvas(body))).code, "html");
    }
    // non-ZIP bytes and truncated archives are notArchive
    {
      assert.equal(
        (await rejection(normalizeToCanvas(encoder.encode("plain text, no markup")))).code,
        "notArchive",
      );
      assert.equal((await rejection(normalizeToCanvas(new Uint8Array()))).code, "notArchive");
      const archive = await bytesOf(await canvasArchive());
      const truncated = archive.subarray(0, Math.floor(archive.length / 2));
      assert.equal((await rejection(normalizeToCanvas(truncated))).code, "notArchive");
    }
  });

  function respond(
    body: BodyInit | null,
    init: ResponseInit = {},
  ): () => Response {
    return () => new Response(body, { status: 200, ...init });
  }

  test("Example Download — entry", async () => {
    // the shipped shape downloads end to end
    {
      const outer = await wrappedArchive();
      const result = await fetchExampleCanvas(entry(), {
        fetchImpl: async (url, options) => {
          assert.equal(url, `/api/example-canvases/${entry().id}/download`);
          assert.equal(new Headers(options?.headers).get("X-OpenDirector-Request"), "1");
          return respond(outer)();
        },
      });
      assert.equal(result.kind, "zip-wrapper");
      assert.equal(result.innerEntry, "图像创作示例画布.canvas");
      assert.equal(result.outerBytes, (await outer.arrayBuffer()).byteLength);
      assert.equal((await normalizeToCanvas(result.bytes)).kind, "canvas");
    }
    // a disallowed URL never reaches the network
    {
      let called = false;
      const failure = await rejection(
        fetchExampleBytes(entry({ url: "http://lz.qaiu.top/x" }), {
          fetchImpl: (async () => {
            called = true;
            return respond(new Blob())();
          }) as typeof fetch,
        }),
      );
      assert.equal(failure.code, "invalidUrl");
      assert.equal(called, false);
    }
    // an HTTP error keeps its status
    {
      const failure = await rejection(
        fetchExampleBytes(entry(), {
          fetchImpl: (async () =>
            new Response("nope", { status: 403 })) as typeof fetch,
        }),
      );
      assert.equal(failure.code, "http");
      assert.equal(failure.status, 403);
    }
    // a body larger than the budget is stopped while streaming
    {
      const failure = await rejection(
        fetchExampleBytes(entry(), {
          maxBytes: 1024,
          fetchImpl: (async () => respond(new Blob([new Uint8Array(4096)]))()) as typeof fetch,
        }),
      );
      assert.equal(failure.code, "tooLarge");
    }
    // a declared content-length over the budget fails before reading
    {
      let read = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            read = true;
            controller.close();
          },
        },
        // Without this the stream prefetches one chunk on creation (default 1).
        { highWaterMark: 0 },
      );
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ "content-length": String(EXAMPLE_MAX_BYTES + 1) }),
        body,
      } as unknown as Response;
      const failure = await rejection(
        fetchExampleBytes(entry(), {
          fetchImpl: (async () => response) as typeof fetch,
        }),
      );
      assert.equal(failure.code, "tooLarge");
      assert.equal(read, false);
    }
  });

  test("Example Download — a direct archive is checked against its own digest", async () => {
    // a direct archive is checked against its own digest
    {
      const archive = await canvasArchive();
      const failure = await rejection(
        fetchExampleCanvas(entry({ sha256: "b".repeat(64) }), {
          fetchImpl: (async () => respond(archive)()) as typeof fetch,
        }),
      );
      assert.equal(failure.code, "integrity");
    }
    // a wrapper's outer digest is advisory, since a host may repack it
    {
      const outer = await wrappedArchive();
      const result = await fetchExampleCanvas(entry({ sha256: "b".repeat(64) }), {
        fetchImpl: (async () => respond(outer)()) as typeof fetch,
      });
      assert.equal(result.kind, "zip-wrapper");
    }
    // the inner digest is checked after unwrapping
    {
      const outer = await wrappedArchive();
      const failure = await rejection(
        fetchExampleCanvas(
          entry({ inner: { entry: "x.canvas", sha256: "c".repeat(64) } }),
          { fetchImpl: (async () => respond(outer)()) as typeof fetch },
        ),
      );
      assert.equal(failure.code, "integrity");
    }
    // progress reports received bytes against the declared total
    {
      const outer = await wrappedArchive();
      const bytes = new Uint8Array(await outer.arrayBuffer());
      const response = {
        ok: true,
        status: 200,
        headers: new Headers({ "X-OpenDirector-Archive-Bytes": String(bytes.byteLength) }),
        body: new Blob([bytes]).stream(),
      } as unknown as Response;
      const events: [number, number | null][] = [];
      const received = await fetchExampleBytes(entry(), {
        fetchImpl: (async () => response) as typeof fetch,
        onProgress: (progress, total) => events.push([progress, total]),
      });
      assert.equal(received.byteLength, bytes.byteLength);
      assert.equal(events[0]?.[0], 0);
      assert.equal(events[0]?.[1], bytes.byteLength);
      assert.equal(events.at(-1)?.[0], bytes.byteLength);
      assert.equal(events.at(-1)?.[1], bytes.byteLength);
    }
    // progress falls back to an unknown total without content-length
    {
      const outer = await wrappedArchive();
      const events: (number | null)[] = [];
      await fetchExampleBytes(entry(), {
        fetchImpl: (async () => respond(outer)()) as typeof fetch,
        onProgress: (_received, total) => events.push(total),
      });
      assert.ok(events.length > 0);
      assert.equal(events.at(-1), null);
    }
  });

  test("Example Download — release zeroes the downloaded buffers and is idempotent", async () => {
    // release zeroes the downloaded buffers and is idempotent
    {
      const outer = await wrappedArchive();
      const result = await fetchExampleCanvas(entry(), {
        fetchImpl: (async () => respond(outer)()) as typeof fetch,
      });
      assert.ok(result.bytes.some((byte) => byte !== 0), "expected a real archive");
      result.release();
      assert.ok(result.bytes.every((byte) => byte === 0));
      result.release();
      assert.ok(result.bytes.every((byte) => byte === 0));
    }
    // cancellation and the deadline both surface as aborted
    {
      const hanging = ((_url: string, init?: RequestInit) =>
        new Promise<Response>((_resolve, rejectPlaceholder) => {
          const fail = () => rejectPlaceholder(new DOMException("aborted", "AbortError"));
          // An already-aborted signal never fires the event again.
          if (init?.signal?.aborted) return fail();
          init?.signal?.addEventListener("abort", fail);
        })) as unknown as typeof fetch;

      const controller = new AbortController();
      controller.abort();
      const cancelled = await rejection(
        fetchExampleBytes(entry(), { fetchImpl: hanging, signal: controller.signal }),
      );
      assert.equal(cancelled.code, "aborted");

      const timedOut = await rejection(
        fetchExampleBytes(entry(), { fetchImpl: hanging, timeoutMs: 10 }),
      );
      assert.equal(timedOut.code, "aborted");
    }
  });
}
