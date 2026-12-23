import test from "node:test";
import { addCanvasNode, canvasNodeButton } from "../canvas_creation.mjs";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

test("canvas_node_titles", async () => {
  /** Isolated API/Vite: hidden sources reserve default node numbers. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1500, height: 1000 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const headers = { "X-OpenDirector-Request": "1" };
    const health = await (
      await page.request.get(base + "/api/creation-test-health", { headers })
    ).json();
    assert.equal(health.isolated, true);
    const bootstrap = (url) =>
      url.origin === new URL(base).origin && url.pathname === "/";
    await page.route(bootstrap, (route) =>
      route.fulfill({ contentType: "text/html", body: "<html></html>" }),
    );
    await page.goto(base);
    const fixture = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const { creationClient, objectVersion } =
        await import("/src/backend/creationClient.ts");
      const { releaseBackendProject } = await import("/src/backend/projects.ts");
      const nodes = Array.from({ length: 4 }, (_, index) =>
        createNode(
          "image",
          { x: index * 350, y: 100 },
          { title: `图片 ${index + 1}` },
        ),
      );
      const custom = createNode(
        "text",
        { x: 0, y: 500 },
        { title: "图片 6", text: "Custom name" },
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("Node numbering " + crypto.randomUUID().slice(0, 8)),
        nodes: [...nodes, custom],
      });
      const client = creationClient(saved.id);
      const hidden = [nodes[0].id, nodes[3].id];
      for (const id of hidden) {
        const item = client.snapshot.canvasItems.find((item) => item.id === id);
        await client.command("canvas.hide", { itemId: id }, [
          objectVersion("canvas_item", item),
        ]);
      }
      client.close();
      await releaseBackendProject();
      return { id: saved.id, hidden, custom: custom.id };
    });
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const savedTitle = async (title) => {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const response = await page.request.get(
          `${base}/api/creation/projects/${fixture.id}`,
          { headers },
        );
        assert.ok(response.ok());
        const snapshot = await response.json();
        if (
          snapshot.canvasItems.some(
            (item) => item.title === title && item.kind === "image",
          )
        )
          return;
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      throw new Error(`Default title was not persisted: ${title}`);
    };
    await addCanvasNode(page, "图片");
    await savedTitle("图片 5");
    // Two requests in one browser callback must use sequential applied state.
    await canvasNodeButton(page, "图片").evaluate((button) => {
      button.click();
      button.click();
    });
    await savedTitle("图片 8");
    const snapshot = await (
      await page.request.get(`${base}/api/creation/projects/${fixture.id}`, {
        headers,
      })
    ).json();
    assert.deepEqual(
      snapshot.canvasItems
        .filter((item) => item.kind === "image")
        .map((item) => item.title),
      ["图片 1", "图片 2", "图片 3", "图片 4", "图片 5", "图片 7", "图片 8"],
    );
    assert.ok(
      snapshot.canvasItems
        .filter((item) => fixture.hidden.includes(item.id))
        .every((item) => !item.visible),
    );
    assert.equal(
      snapshot.canvasItems.find((item) => item.id === fixture.custom).title,
      "图片 6",
    );
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    assert.equal(
      await page
        .locator('.react-flow__node[data-id="' + fixture.hidden[1] + '"]')
        .count(),
      0,
    );
    await addCanvasNode(page, "图片");
    await savedTitle("图片 9");
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        hiddenHighestNumber: true,
        rapidCreation: true,
        customTitleCollision: true,
        persistedAfterReload: true,
        errors,
      }),
    );
  } finally {
    await browser.close();
  }
});

test("edge_selection", async () => {
  /** Isolated real-project verification: edge selection, dwell deletion and undo. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1800, height: 1100 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    assert.equal(
      (
        await (
          await page.request.get(base + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).json()
      ).isolated,
      true,
    );
    const bootstrap = (url) =>
      url.origin === new URL(base).origin && url.pathname === "/";
    await page.route(bootstrap, (route) =>
      route.fulfill({ contentType: "text/html", body: "<html></html>" }),
    );
    await page.goto(base);
    const fixture = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 100;
      canvas.getContext("2d").fillRect(0, 0, 160, 100);
      const sources = [0, 1, 2].map((i) => {
        const node = createNode(
          "image",
          { x: 220, y: 180 + i * 220 },
          {
            title: `连线选择素材 ${i + 1}`,
            src: canvas.toDataURL(),
            mediaRole: "asset",
            assetState: "ready",
            mimeType: "image/png",
            media: { width: 160, height: 100 },
          },
        );
        node.width = 220;
        node.height = 140;
        return node;
      });
      const target = createNode(
        "video",
        { x: 1100, y: 400 },
        {
          title: "连线选择目标",
          settings: { videoMode: "reference" },
        },
      );
      target.width = 240;
      target.height = 180;
      const edges = sources.map((node) => ({
        id: crypto.randomUUID(),
        source: node.id,
        target: target.id,
        sourceHandle: "out",
        targetHandle: "in",
      }));
      const saved = await importWorkspaceDocument({
        ...createDocument("Edge selection fixture"),
        nodes: [...sources, target],
        edges,
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      (await import("/src/backend/creationClient.ts"))
        .creationClient(saved.id)
        .close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return {
        id: saved.id,
        sources: sources.map((node) => node.id),
        edges: edges.map((edge) => edge.id),
      };
    });
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const edge = (id) => page.locator(`.react-flow__edge[data-id="${id}"]`);
    const expectSelection = async (ids) => {
      await page.waitForFunction(
        (expected) => {
          const actual = [
            ...document.querySelectorAll(".react-flow__edge.selected"),
          ]
            .map((el) => el.dataset.id)
            .sort();
          return JSON.stringify(actual) === JSON.stringify(expected);
        },
        [...ids].sort(),
      );
    };
    const point = (id, fraction = 0.5) =>
      edge(id)
        .locator(".react-flow__edge-path")
        .evaluate((path, fraction) => {
          const local = path.getPointAtLength(path.getTotalLength() * fraction);
          const screen = local.matrixTransform(path.getScreenCTM());
          return { x: screen.x, y: screen.y };
        }, fraction);
    const clickEdge = async (id) => {
      const p = await point(id);
      await page.mouse.click(p.x, p.y);
    };
    const del = page.getByRole("button", { name: "删除此连线", exact: true });
    const [a, b, c] = fixture.edges;
    await clickEdge(a);
    await expectSelection([a]);
    await page.keyboard.down("ControlOrMeta");
    try {
      await clickEdge(b);
      await expectSelection([a, b]);
      await clickEdge(a);
      await expectSelection([b]);
      await clickEdge(c);
      await expectSelection([b, c]);
    } finally {
      await page.keyboard.up("ControlOrMeta");
    }
    await clickEdge(a);
    await expectSelection([a]);
    await page.mouse.click(800, 950);
    await expectSelection([]);

    const points = await Promise.all(fixture.edges.map((id) => point(id)));
    const rect = {
      x: Math.min(...points.map((p) => p.x)) - 60,
      y: Math.min(...points.map((p) => p.y)) - 60,
      right: Math.max(...points.map((p) => p.x)) + 60,
      bottom: Math.max(...points.map((p) => p.y)) + 60,
    };
    const marquee = async (reverse = false) => {
      const start = reverse ? { x: rect.right, y: rect.bottom } : rect;
      const end = reverse ? rect : { x: rect.right, y: rect.bottom };
      await page.mouse.move(start.x, start.y);
      await page.mouse.down();
      await page.mouse.move(end.x, end.y, { steps: 12 });
      await expectSelection(fixture.edges);
      await page.mouse.up();
      await expectSelection(fixture.edges);
      assert.equal(
        await page.locator(".react-flow__node.selected").count(),
        0,
        "only curves cross the marquee",
      );
    };
    await marquee();
    await page.mouse.click(800, 950);
    await expectSelection([]);
    await marquee(true);

    const p = await point(b);
    await page.mouse.move(p.x, p.y);
    await page.waitForTimeout(250);
    assert.equal(await del.count(), 0, "no delete control before 0.5 seconds");
    await page.mouse.move(p.x, p.y + 60);
    await page.waitForTimeout(400);
    assert.equal(await del.count(), 0, "leaving cancels the dwell timer");
    await page.mouse.move(p.x, p.y);
    await del.waitFor();
    await page.screenshot({ path: ".opendirector/edge-selection-dark.png" });
    await page.mouse.move(p.x, p.y + 60);
    await del.waitFor({ state: "detached" });

    for (const percent of [60, 150, 100]) {
      await page.getByRole("button", { name: "缩放选项", exact: true }).click();
      await page
        .getByRole("spinbutton", { name: "缩放百分比" })
        .fill(String(percent));
      await page.getByRole("button", { name: "缩放选项", exact: true }).click();
      const current = await point(b);
      await page.mouse.move(current.x, current.y);
      await del.waitFor();
      const bounds = await del.boundingBox();
      // The control is 18 CSS pixels at every zoom (foreignObject is 18 / zoom).
      assert.ok(
        Math.abs(bounds.width - 18) < 0.6 && Math.abs(bounds.height - 18) < 0.6,
        JSON.stringify(bounds),
      );
    }
    await page.evaluate(() => {
      document.documentElement.dataset.theme = "light";
    });
    await page.screenshot({ path: ".opendirector/edge-selection-light.png" });
    await del.click();
    await expectSelection([a, c]);
    await edge(b).waitFor({ state: "detached" });
    const state = () =>
      page.evaluate(
        async (id) =>
          (await import("/src/backend/creationClient.ts")).creationClient(id)
            .snapshot,
        fixture.id,
      );
    const waitReferences = async (count) => {
      const until = Date.now() + 10000;
      while (Date.now() < until) {
        const snapshot = await state();
        const active = snapshot.references.filter(
          (reference) => reference.active,
        );
        if (active.length === count) return active;
        await page.waitForTimeout(80);
      }
      throw new Error(`Expected ${count} persisted references`);
    };
    const remaining = await waitReferences(2);
    assert.deepEqual(
      remaining.map((r) => r.source.id).sort(),
      [fixture.sources[0], fixture.sources[2]].sort(),
    );
    await page.keyboard.press("ControlOrMeta+z");
    await waitReferences(3);
    await edge(b).waitFor();
    // Unselected lines never expose a destructive control.
    await page.mouse.click(800, 950);
    const unselected = await point(b);
    await page.mouse.move(unselected.x, unselected.y);
    await page.waitForTimeout(650);
    assert.equal(await del.count(), 0);
    // Delete and re-open verifies persistence, including the other two references.
    await clickEdge(b);
    await del.waitFor();
    await del.click();
    await waitReferences(2);
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    assert.equal(await page.locator(".react-flow__edge").count(), 2);
    assert.deepEqual(
      (await state()).references
        .filter((r) => r.active)
        .map((r) => r.source.id)
        .sort(),
      [fixture.sources[0], fixture.sources[2]].sort(),
    );
    assert.deepEqual(errors, []);
    console.log(
      "edge selection: Ctrl toggles, bidirectional marquee, hover delay/cancellation, fixed-size controls, one-edge deletion, undo and persistence passed",
    );
  } catch (error) {
    await page.screenshot({ path: ".opendirector/edge-selection-failure.png" });
    console.error({
      errors,
      selected: await page.locator(".react-flow__edge.selected").count(),
    });
    throw error;
  } finally {
    await browser.close();
  }
});

test("node_connections", async () => {
  /** Run against the isolated tests/browser/creation_server.py fixture. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5187";
  const video =
    "data:video/mp4;base64," +
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=96x64:r=10",
      "-t",
      "1",
      "-c:v",
      "libx264",
      "-threads",
      "1",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ]).toString("base64");
  const audio =
    "data:audio/wav;base64," +
    execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "sine=frequency=440:sample_rate=8000",
      "-t",
      "1",
      "-c:a",
      "pcm_s16le",
      "-threads",
      "1",
      "-f",
      "wav",
      "pipe:1",
    ]).toString("base64");
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1000 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() =>
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
  );
  page.setDefaultTimeout(12000);
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  const cases = [
    ["image", "subject"],
    ["video", "subject"],
    ["image", "timeline"],
    ["video", "timeline"],
    ["audio", "timeline"],
    ["audio", "subject", false],
    ["subject-video", "image", false],
    ["subject-video", "video"],
    ["subject-image", "audio"],
  ];
  const names = {
    text: "文本",
    image: "图片",
    video: "视频",
    audio: "音频",
    timeline: "时间线",
    subject: "主体",
  };
  const expected = {
    image: ["text", "image", "video", "audio", "timeline", "subject"],
    video: ["text", "video", "audio", "timeline", "subject"],
    audio: ["text", "video", "audio", "timeline"],
    "subject-video": ["video"],
    "subject-image": ["image", "video", "audio"],
  };
  const rows = [];
  try {
    assert.equal(
      (
        await (
          await page.request.get(base + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).json()
      ).isolated,
      true,
    );
    for (const [kind, targetKind, accepted = true] of cases) {
      const mode = "";
      const bootstrap = (url) =>
        url.origin === new URL(base).origin && url.pathname === "/";
      await page.route(bootstrap, (r) =>
        r.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
      await page.goto(base + "/" + mode);
      const f = await page.evaluate(
        async ({ kind, targetKind, video, audio }) => {
          const { createDocument, createNode } =
            await import("/src/features/providers/model.ts");
          const { importWorkspaceDocument } =
            await import("/src/backend/workspace.ts");
          const canvas = document.createElement("canvas");
          canvas.width = 96;
          canvas.height = 64;
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "blue";
          ctx.fillRect(0, 0, 96, 64);
          const png = canvas.toDataURL();
          const subject = kind.startsWith("subject-");
          const mainKind = subject ? kind.slice(8) : kind;
          const src =
            mainKind === "video" ? video : mainKind === "audio" ? audio : png;
          const main = {
            id: "fixture-main",
            kind: mainKind,
            title: "Main",
            src,
            durationSeconds: mainKind === "video" ? 1 : undefined,
          };
          const source = createNode(
            subject ? "subject" : kind,
            { x: 180, y: 240 },
            {
              title: "Source",
              mediaRole: "asset",
              assetState: "ready",
              ...(subject
                ? {
                    subject: {
                      description: "",
                      category: "character",
                      main,
                      auxiliaries: [],
                    },
                  }
                : {
                    src,
                    mimeType:
                      mainKind === "video"
                        ? "video/mp4"
                        : mainKind === "audio"
                          ? "audio/wav"
                          : "image/png",
                    media: { width: 96, height: 64, durationSeconds: 1 },
                  }),
            },
          );
          const target = createNode(
            targetKind,
            { x: 850, y: 240 },
            { title: "Target" },
          );
          if (targetKind === "timeline") target.width = 520;
          const saved = await importWorkspaceDocument({
            ...createDocument("Node rules " + crypto.randomUUID().slice(0, 8)),
            nodes: [source, target],
            edges: [],
            viewport: { x: 0, y: 0, zoom: 0.8 },
          });
          (await import("/src/backend/creationClient.ts"))
            .creationClient(saved.id)
            .close();
          await (
            await import("/src/backend/projects.ts")
          ).releaseBackendProject();
          return { id: saved.id, source: source.id, target: target.id };
        },
        { kind, targetKind, video, audio },
      );
      await page.unroute(bootstrap);
      await page.goto(base + "/ai-tool/ai-canvas/" + f.id + mode);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await page.waitForTimeout(150);
      const source = page.locator(`.react-flow__node[data-id="${f.source}"]`),
        target = page.locator(`.react-flow__node[data-id="${f.target}"]`);
      const showPort = async (side = "right", node = source) => {
        const r = await node.boundingBox();
        const x = side === "left" ? r.x - 7 : r.x + r.width + 7;
        await page.mouse.move(x, r.y + r.height / 2);
        const port = page.getByRole("button", {
          name: "添加下游参考节点",
          exact: true,
        });
        await port.waitFor();
        return port;
      };
      if (kind === "image" && targetKind === "subject") {
        // An empty generation node only takes references, so its ports point inwards.
        await target.hover();
        const emptyTargetPorts = page.locator(
          `.cw-node-reference-port[data-reference-source="${f.target}"]`,
        );
        await emptyTargetPorts.first().waitFor();
        assert.deepEqual(
          await emptyTargetPorts.evaluateAll((ports) =>
            ports
              .map((port) => `${port.dataset.side}:${port.dataset.direction}`)
              .sort(),
          ),
          ["bottom:in", "left:in", "right:in", "top:in"],
        );
        for (const theme of ["light", "dark"]) {
          await page.evaluate((theme) => {
            document.documentElement.dataset.theme = theme;
          }, theme);
          await source.hover();
          const nodePorts = page.locator(
            `.cw-node-reference-port[data-reference-source="${f.source}"]`,
          );
          await nodePorts.first().waitFor();
          assert.deepEqual(
            await nodePorts.evaluateAll((ports) =>
              ports.map((port) => port.dataset.side).sort(),
            ),
            ["bottom", "left", "right", "top"],
            "Node hover should reveal all four ports",
          );
          assert.equal(
            await nodePorts.filter({ has: page.locator("svg") }).count(),
            4,
          );
          // Uploaded material only gives references, so every port points outwards.
          assert.deepEqual(
            await nodePorts.evaluateAll((ports) =>
              ports
                .map((port) => `${port.dataset.side}:${port.dataset.direction}`)
                .sort(),
            ),
            ["bottom:out", "left:out", "right:out", "top:out"],
          );
          assert.equal(
            await page
              .locator('.cw-node-reference-port[data-active="true"]')
              .count(),
            0,
          );
          const dim = await nodePorts
            .first()
            .evaluate((element) => getComputedStyle(element).color);
          const zoom = await page.locator(".react-flow__viewport").evaluate(
            (element) => new DOMMatrixReadOnly(getComputedStyle(element).transform).a,
          );
          const diameter = Math.min(22 * zoom, 30);
          assert.ok(
            Math.abs((await nodePorts.first().boundingBox()).width - diameter) < 0.5,
          );
          await page.screenshot({
            path: `.opendirector/node-ports-${theme}-dim.png`,
          });
          for (const side of ["top", "bottom", "left", "right"]) {
            await source.hover();
            const resting = nodePorts.and(page.locator(`[data-side="${side}"]`));
            await resting.hover();
            await resting.and(page.locator('[data-active="true"]')).waitFor();
            assert.equal(await nodePorts.count(), 1);
          }
          const port = await showPort();
          await page.waitForFunction(
            ({ id, color }) => {
              const element = document.querySelector(
                `.cw-node-reference-port[data-reference-source="${id}"][data-active="true"]`,
              );
              return element && getComputedStyle(element).color === color;
            },
            {
              id: f.source,
              color:
                theme === "light" ? "rgb(61, 107, 214)" : "rgb(255, 255, 255)",
            },
          );
          const palette = await port.evaluate((element) => {
            const style = getComputedStyle(element);
            return {
              color: style.color,
              border: style.borderTopColor,
              background: style.backgroundColor,
            };
          });
          assert.equal(
            palette.color,
            theme === "light" ? "rgb(61, 107, 214)" : "rgb(255, 255, 255)",
          );
          assert.equal(palette.border, palette.color);
          assert.equal(palette.background, "rgba(0, 0, 0, 0)");
          assert.notEqual(
            palette.color,
            dim,
            "Only the approached port should brighten",
          );
          assert.equal(
            await page
              .locator('.cw-node-reference-port[data-active="true"]')
              .count(),
            1,
          );
          assert.equal(
            await page
              .locator('.cw-node-reference-port[data-active="false"]')
              .count(),
            0,
          );
          await page.screenshot({
            path: `.opendirector/node-ports-${theme}-active.png`,
          });
          const bounds = await port.boundingBox();
          await page.locator("#canvas-assistant [contenteditable=true]").focus();
          await page.mouse.move(
            bounds.x + bounds.width / 2,
            bounds.y + bounds.height / 2,
          );
          await page.mouse.down();
          await page.mouse.move(bounds.x + 160, bounds.y + 100, { steps: 8 });
          const motion = page.locator(".cw-interaction-overlay .cw-edge-comet-1");
          await motion.waitFor();
          const offset = await motion.evaluate(
            (element) => getComputedStyle(element).strokeDashoffset,
          );
          await page.waitForTimeout(200);
          assert.notEqual(
            await motion.evaluate(
              (element) => getComputedStyle(element).strokeDashoffset,
            ),
            offset,
          );
          await page.emulateMedia({ reducedMotion: "reduce" });
          assert.equal(
            await motion
              .locator("..")
              .evaluate((element) => getComputedStyle(element).display),
            "none",
          );
          await page.emulateMedia({ reducedMotion: "no-preference" });
          await page.keyboard.press("Escape");
          await page.mouse.up();
          assert.equal(await motion.count(), 0);
        }
      }
      await (await showPort()).click();
      await page
        .locator('[data-testid="pending-connection"] .cw-edge-comet-1')
        .waitFor({ state: "attached" });
      for (const [type, name] of Object.entries(names))
        assert.equal(
          await page.getByRole("menuitem", { name, exact: true }).isEnabled(),
          expected[kind].includes(type),
          kind + " menu " + type,
        );
      await page.keyboard.press("Escape");
      const port = await showPort(
          kind === "image" && targetKind === "subject" ? "left" : "right",
        ),
        pr = await port.boundingBox(),
        tr = await target.boundingBox();
      await page.mouse.move(pr.x + pr.width / 2, pr.y + pr.height / 2);
      await page.mouse.down();
      await page.mouse.move(tr.x + tr.width / 2, tr.y + tr.height / 2, {
        steps: 15,
      });
      assert.equal(
        await page.locator(".cw-interaction-overlay .cw-edge-motion").count(),
        accepted ? 1 : 0,
      );
      await page.mouse.up();
      const count = accepted ? 1 : 0;
      await page.waitForFunction(
        (count) =>
          document.querySelectorAll(".react-flow__edge").length === count,
        count,
      );
      if (kind === "image" && targetKind === "subject") {
        // Assembling the source into the subject gives it content, so the node now
        // both accepts and provides references.
        await target.hover();
        const targetPorts = page.locator(
          `.cw-node-reference-port[data-reference-source="${f.target}"]`,
        );
        await targetPorts.first().waitFor();
        assert.deepEqual(
          await targetPorts.evaluateAll((ports) =>
            ports
              .map((port) => `${port.dataset.side}:${port.dataset.direction}`)
              .sort(),
          ),
          ["bottom:both", "left:both", "right:both", "top:both"],
        );
        const inbound = await showPort("left", target);
        const from = await inbound.boundingBox();
        const to = await source.boundingBox();
        await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
        await page.mouse.down();
        await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
          steps: 15,
        });
        await page.mouse.up();
        await page.getByText("素材节点不能接收生成参考，请连接生成节点").waitFor();
        assert.equal(await page.locator(".react-flow__edge").count(), 1);
      }
      if (!accepted) await page.locator(".cw-toast").waitFor();
      let saved;
      const deadline = Date.now() + 15000;
      do {
        const response = await page.request.get(
          base + "/api/" + ("creation/projects/" + f.id),
          { headers: { "X-OpenDirector-Request": "1" } },
        );
        assert.equal(response.status(), 200);
        saved = await response.json();
        const targetItem = saved.canvasItems.find((item) => item.id === f.target);
        const editor = saved.editorDocuments.find(
          (item) => item.id === targetItem.binding.objectRef?.id,
        );
        const persisted = ["subject", "timeline"].includes(targetKind)
          ? editor?.inputConnections.length === count
          : saved.references.length === count;
        if (!accepted || persisted) break;
        await page.waitForTimeout(80);
      } while (Date.now() < deadline);
      {
        const doc = saved.editorDocuments.find(
          (d) =>
            d.id ===
            saved.canvasItems.find((i) => i.id === f.target).binding.objectRef
              ?.id,
        );
        if (["subject", "timeline"].includes(targetKind) && accepted) {
          assert.equal(doc.inputConnections.length, 1);
          assert.equal(saved.references.length, 0);
          assert.equal(saved.jobs.length, 0);
        } else assert.equal(saved.references.length, count);
      }
      if (accepted && ["subject", "timeline"].includes(targetKind)) {
        await page.getByRole("button", { name: "撤销", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll(".react-flow__edge").length === 0,
        );
        await page.getByRole("button", { name: "重做", exact: true }).click();
        await page.waitForFunction(
          () => document.querySelectorAll(".react-flow__edge").length === 1,
        );
        await page.waitForTimeout(900);
      }
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      assert.equal(await page.locator(".react-flow__edge").count(), count);
      if (kind === "image" && targetKind === "subject") {
        const sourceAssetId = saved.canvasItems.find(
          (item) => item.id === f.source,
        ).binding.objectRef.assetId;
        const unavailable = (url) =>
          url.pathname ===
          `/api/creation/projects/${f.id}/assets/${sourceAssetId}/content`;
        await page.route(unavailable, (route) =>
          route.fulfill({
            status: 409,
            contentType: "application/json",
            body: JSON.stringify({
              code: "storage_unavailable",
              message: "Fixture asset is unavailable",
            }),
          }),
        );
        await page.reload();
        await page.getByText("已保存到本机", { exact: true }).waitFor();
        await source.getByText("素材加载失败", { exact: true }).waitFor();
        await source.hover();
        await page.waitForFunction((sourceId) =>
          document.querySelectorAll(
            `.cw-node-reference-port[data-reference-source="${sourceId}"]`,
          ).length === 0, f.source);
        assert.equal(
          await page
            .locator(
              `.cw-node-reference-port[data-reference-source="${f.source}"]`,
            )
            .count(),
          0,
        );
        await page.unroute(unavailable);
        await page.reload();
        await page.getByText("已保存到本机", { exact: true }).waitFor();
        await source.locator("img").waitFor();
        await source.hover();
        const recoveredPorts = page.locator(
          `.cw-node-reference-port[data-reference-source="${f.source}"]`,
        );
        await recoveredPorts.first().waitFor();
        assert.deepEqual(
          await recoveredPorts.evaluateAll((ports) =>
            ports.map((port) => port.dataset.direction),
          ),
          ["out", "out", "out", "out"],
        );
      }
      rows.push({
        mode: "unified",
        kind,
        targetKind,
        accepted,
      });
      console.log(JSON.stringify(rows.at(-1)));
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({ passed: true, cases: rows.length, pageErrors: errors }),
    );
  } catch (e) {
    await page
      .screenshot({ path: ".opendirector/node-connections-failure.png" })
      .catch(() => {});
    throw e;
  } finally {
    await browser.close();
  }
});

test("node_versions", async () => {
  /** Isolated fixture + real files; no real model service. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: [
      "--no-sandbox",
      "--disable-gpu",
      "--disable-dev-shm-usage",
      "--disable-software-rasterizer",
    ],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1500, height: 1000 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  async function generationGate(open) {
    const response = await page.request.post(base + "/api/creation-test-gate", {
      headers: { "X-OpenDirector-Request": "1" },
      data: { open },
    });
    assert.equal(response.ok(), true);
  }
  let gateClosed = false;
  try {
    const health = await (
      await page.request.get(base + "/api/creation-test-health", {
        headers: { "X-OpenDirector-Request": "1" },
      })
    ).json();
    assert.equal(health.isolated, true);
    const bootstrap = (url) =>
      url.origin === new URL(base).origin && url.pathname === "/";
    await page.route(bootstrap, (route) =>
      route.fulfill({ contentType: "text/html", body: "<html></html>" }),
    );
    await page.goto(base + "/");
    const fixture = await page.evaluate(async () => {
      const { request } = await import("/src/backend/api.ts");
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const { creationClient, objectVersion, currentAsset } =
        await import("/src/backend/creationClient.ts");
      const models = await request("/model-configs");
      const config = models.find((model) => model.kind === "image");
      const source = createNode(
        "text",
        { x: 100, y: 180 },
        { title: "版本参考", text: "Reference version one", mediaRole: "asset" },
      );
      const target = createNode(
        "image",
        { x: 570, y: 180 },
        {
          title: "历史图片",
          prompt: "Original image prompt",
          settings: {
            mode: "image",
            model: config.modelId,
            modelConfigId: config.id,
            aspectRatio: "1:1",
            resolution: "1024",
            count: 1,
            prompt: "Original image prompt",
          },
        },
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("History browser"),
        nodes: [source, target],
        edges: [
          { id: crypto.randomUUID(), source: source.id, target: target.id },
        ],
        viewport: { x: 0, y: 0, zoom: 0.85 },
      });
      const client = creationClient(saved.id);
      const initialSpec = client.snapshot.generationSpecs.find(
        (spec) => spec.kind === "image",
      );
      const reference = client.snapshot.references.find((ref) => ref.active);
      await client.command(
        "generationSpec.setPrompt",
        {
          specId: initialSpec.id,
          prompt: "Original image prompt before reference after reference",
          promptContent: [
            { type: "text", text: "Original image prompt before reference " },
            { type: "reference", referenceId: reference.id },
            { type: "text", text: " after reference" },
          ],
        },
        [objectVersion("generation_spec", initialSpec)],
      );
      await client.submit(target.id);
      for (let n = 0; n < 100; n++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.refresh();
        if (client.snapshot.jobs[0]?.status === "succeeded") break;
      }
      if (client.snapshot.jobs[0]?.status !== "succeeded")
        throw new Error(JSON.stringify(client.snapshot.jobs));
      const snapshot = client.snapshot;
      const previousAssetId = currentAsset(
        snapshot,
        snapshot.canvasItems.find((item) => item.id === target.id),
      ).id;
      const old = currentAsset(
        snapshot,
        snapshot.canvasItems.find((item) => item.id === source.id),
      );
      const written = await client.writeText("new.md", "Reference version two", {
        assetId: old.id,
        revision: old.revision,
        fingerprint: old.fingerprint,
        kind: old.kind,
      });
      const item = client.snapshot.canvasItems.find(
        (item) => item.id === source.id,
      );
      await client.command(
        "canvas.materialize",
        { itemId: source.id, asset: written },
        [objectVersion("canvas_item", item)],
      );
      const spec = client.snapshot.generationSpecs.find(
        (spec) => spec.kind === "image",
      );
      await client.command(
        "generationSpec.setPrompt",
        { specId: spec.id, prompt: "Changed prompt" },
        [objectVersion("generation_spec", spec)],
      );
      await client.submit(target.id);
      for (let n = 0; n < 100; n++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.refresh();
        if (client.snapshot.jobs.at(-1)?.status === "succeeded") break;
      }
      if (client.snapshot.jobs.at(-1)?.status !== "succeeded")
        throw new Error("Second generation failed");
      const latest = client.snapshot;
      const currentAssetId = currentAsset(
        latest,
        latest.canvasItems.find((item) => item.id === target.id),
      ).id;
      client.close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return {
        id: saved.id,
        source: source.id,
        target: target.id,
        originalAsset: old.id,
        newAsset: written.assetId,
        previousAssetId,
        currentAssetId,
      };
    });
    await page.unroute(bootstrap);
    const previewResponses = [];
    page.on("response", response => {
      if (response.url().includes(`/assets/${fixture.previousAssetId}/thumbnail`))
        previewResponses.push({ url: response.url(), status: response.status() });
    });
    // Optional fault probes exercise the same wait and diagnostic as the journey.
    const previewProbe = process.env.HISTORY_PREVIEW_PROBE;
    if (previewProbe) {
      assert.ok(["delay", "missing"].includes(previewProbe));
      await page.route(`**/assets/${fixture.previousAssetId}/thumbnail`, async route => {
        if (previewProbe === "missing")
          await route.fulfill({ status: 404, contentType: "application/json",
            body: JSON.stringify({ detail: "History preview probe missing" }) });
        else {
          await new Promise(resolve => setTimeout(resolve, 1000));
          await route.continue();
        }
      });
    }
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const source = page.locator(`.react-flow__node[data-id="${fixture.source}"]`);
    const target = page.locator(`.react-flow__node[data-id="${fixture.target}"]`);
    const renameTarget = async (name) => {
      await target.locator(".cw-node-title").dblclick();
      const title = target.locator(".cw-node-title-input");
      await title.fill(name);
      await title.press("Enter");
      await target.getByText(name, { exact: true }).waitFor();
    };
    await source.getByRole("button", { name: "历史版本，共 2 个" }).waitFor();
    await page.evaluate(async (id) => {
      const client = (
        await import("/src/backend/creationClient.ts")
      ).creationClient(id);
      const { workspaceProjection } = await import("/src/backend/workspace.ts");
      const projection = workspaceProjection(id);
      const batch = client.batch.bind(client),
        view = client.view.bind(client),
        save = projection.save.bind(projection);
      let release;
      const gate = new Promise((resolve) => {
        release = resolve;
      });
      window.historyReadCheck = {
        release,
        viewWrites: 0,
        finished: false,
        restore: () => {
          client.batch = batch;
          client.view = view;
          projection.save = save;
        },
      };
      // Hold the dirty document save that history preparation must await.
      projection.save = async (...args) => {
        await gate;
        try {
          return await save(...args);
        } finally {
          window.historyReadCheck.finished = true;
        }
      };
      client.batch = async (...args) => {
        await gate;
        return batch(...args);
      };
      client.view = async (...args) => {
        if (args[0]) window.historyReadCheck.viewWrites++;
        return view(...args);
      };
    }, fixture.id);
    await renameTarget("历史图片（待保存）");
    await target.getByRole("button", { name: "历史版本，共 2 个" }).click();
    const dialog = page.getByRole("dialog", { name: "节点历史版本" });
    await dialog.waitFor({ timeout: 1500 });
    await dialog.getByText("正在保存当前修改…", { exact: true }).waitFor();
    assert.equal(
      await dialog.getByRole("button", { name: "应用到当前节点" }).isEnabled(),
      false,
    );
    await dialog.getByRole("button", { name: "关闭历史版本" }).click();
    await page.evaluate(() => window.historyReadCheck.release());

    await page.waitForFunction(() => window.historyReadCheck.finished);
    assert.equal(await dialog.count(), 0);
    await target.getByRole("button", { name: "历史版本，共 2 个" }).click();
    await dialog.locator(".cw-version-prompt").first().waitFor();
    assert.equal(await page.evaluate(() => window.historyReadCheck.viewWrites), 0);
    await page.evaluate(() => window.historyReadCheck.restore());

    assert.equal(
      await dialog.getByText("历史提示词", { exact: true }).count(),
      0,
    );
    assert.equal(
      await dialog.getByText("当时的参考素材", { exact: true }).count(),
      0,
    );
    assert.equal(await dialog.locator(".cw-version-entry").count(), 2);
    const versionAssets = await dialog
      .locator(".cw-version-entry")
      .evaluateAll((items) => items.map((item) => item.dataset.versionAssetId));
    const { previousAssetId, currentAssetId } = fixture;
    assert.notEqual(previousAssetId, currentAssetId);
    assert.deepEqual(versionAssets.toSorted(), [previousAssetId, currentAssetId].sort());
    assert.equal(versionAssets[0], currentAssetId);
    assert.equal(
      await dialog
        .locator('[data-current-version="true"]')
        .getAttribute("data-version-asset-id"),
      currentAssetId,
    );
    assert.equal(
      await dialog.getByRole("button", { name: "重新读取" }).count(),
      0,
    );
    assert.equal(await dialog.locator(".cw-version-heading").count(), 0);
    const fixedBounds = await dialog.boundingBox();
    assert.equal(fixedBounds.width, 560);
    assert.equal(fixedBounds.height, 240);

    const versionEntry = (assetId) => dialog.locator(
      `.cw-version-entry[data-version-asset-id="${assetId}"]`,
    );
    const originalVersion = versionEntry(previousAssetId);
    const details = originalVersion.locator(".cw-version-details");
    try {
      await details.locator("img").waitFor({ state: "visible", timeout: 10000 });
      await page.waitForFunction(assetId => {
        const image = document.querySelector(
          `.cw-version-entry[data-version-asset-id="${assetId}"] .cw-version-details img`,
        );
        return image instanceof HTMLImageElement && image.complete &&
          image.naturalWidth > 0 && image.naturalHeight > 0;
      }, previousAssetId, { timeout: 10000 });
    } catch (error) {
      throw new Error(`History preview unavailable: ${JSON.stringify({
        assetId: previousAssetId, responses: previewResponses,
        media: await details.locator(".cw-version-media").allTextContents(),
        images: await details.locator("img").evaluateAll(images => images.map(image => ({
          src: image.currentSrc || image.src, complete: image.complete,
          width: image.naturalWidth, height: image.naturalHeight,
        }))),
      })}`, { cause: error });
    }
    const layout = await details
      .evaluate((element) => {
        const preview = element
          .querySelector(".cw-version-media")
          .getBoundingClientRect();
        const composer = element
          .querySelector(".cw-version-composer")
          .getBoundingClientRect();
        return {
          sideBySide: preview.right <= composer.left,
          aligned: Math.abs(preview.top - composer.top) < 2,
          compact:
            preview.height <= 200 &&
            Math.abs(composer.height - preview.height) < 2,
          proportion: composer.width / preview.width > 2.7,
          fill:
            getComputedStyle(element.querySelector("img")).objectFit === "cover",
        };
      });
    assert.deepEqual(layout, {
      sideBySide: true,
      aligned: true,
      compact: true,
      proportion: true,
      fill: true,
    });
    const originalPrompt = originalVersion.locator(".cw-version-prompt");
    assert.match(await originalPrompt.innerText(), /Original image prompt/);
    const inlineReference = originalPrompt.locator("[data-history-reference]");
    await inlineReference.waitFor();
    await page.waitForFunction((assetId) =>
      document
        .querySelector(`.cw-version-entry[data-version-asset-id="${assetId}"] .cw-version-prompt [data-history-reference]`)
        ?.getAttribute("title")
        ?.includes("Reference version one"),
      previousAssetId,
    );
    assert.equal(await inlineReference.getAttribute("data-asset-id"), fixture.originalAsset);
    const inlineOrder = await originalPrompt.evaluate((element) =>
      Array.from(element.childNodes).map((node) => node.textContent),
    );
    assert.deepEqual(inlineOrder, [
      "Original image prompt before reference ",
      "版本参考",
      " after reference",
    ]);
    assert.equal(await originalVersion.locator(".cw-version-slot-references").count(), 0);
    const originalOptions = await originalVersion.locator(".cw-history-version-options").innerText();
    assert.match(originalOptions, /1 张/);
    assert.match(originalOptions, /自由创作/);
    await details.locator("img").waitFor();
    await page.screenshot({ path: join(tmpdir(), "opendirector-node-version-history.png") });
    assert.ok(
      await dialog.evaluate(
        (element) => element.scrollWidth <= element.clientWidth + 1,
      ),
    );
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "light"),
    );
    await page.screenshot({
      path: join(tmpdir(), "opendirector-node-version-history-light.png"),
      animations: "disabled",
    });
    await page.evaluate(() =>
      document.documentElement.setAttribute("data-theme", "dark"),
    );
    await generationGate(false);
    gateClosed = true;
    const blockedJobId = await page.evaluate(async ({ id, target }) => {
      const client = (await import("/src/backend/creationClient.ts")).creationClient(id);
      const receipt = await client.submit(target);
      return receipt.jobIds[0];
    }, fixture);
    // The job was started after the modal loaded, so Apply first sees a stale basis.
    await originalVersion.click();
    await dialog.getByRole("button", { name: "应用到当前节点", exact: true }).click();
    await dialog.getByRole("button", { name: "停止阻塞任务", exact: true }).waitFor();
    assert.equal(await dialog.getByRole("button", { name: "应用到当前节点" }).isEnabled(), false);
    await dialog.getByRole("button", { name: "关闭历史版本" }).click();
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await target.getByRole("button", { name: /version history/i }).click();
    const english = page.getByRole("dialog", { name: "Node version history" });
    await english.getByRole("button", { name: "Stop blocking jobs", exact: true }).waitFor();
    assert.match(await english.getByRole("alert").innerText(), /Existing results will be kept/);
    await english.getByRole("button", { name: "Close version history" }).click();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await target.getByRole("button", { name: "历史版本，共 2 个" }).click();
    await dialog.getByRole("button", { name: "停止阻塞任务", exact: true }).click();
    await originalVersion.click();
    const applyVersion = dialog.getByRole("button", { name: "应用到当前节点", exact: true });
    await page.waitForFunction(() => {
      const button = document.querySelector(".cw-version-apply");
      return button && !button.disabled;
    });
    await generationGate(true);
    gateClosed = false;
    const before = await page.evaluate(
      async (id) =>
        (await import("/src/backend/creationClient.ts")).creationClient(id)
          .snapshot,
      fixture.id,
    );
    const stoppedJob = before.jobs.find((job) => job.id === blockedJobId);
    assert.equal(stoppedJob?.status, "cancelled");
    assert.equal(stoppedJob?.cancelRequested, true);
    assert.deepEqual(before.jobs.filter((job) => job.status === "succeeded").map(job => job.asset.assetId), [previousAssetId, currentAssetId]);
    await applyVersion.click();
    await dialog.waitFor({ state: "hidden" });
    await page
      .getByText(
        "历史版本已应用。部分参考与历史版本不同，已使用来源节点当前内容。",
        { exact: true },
      )
      .waitFor();
    const after = await page.evaluate(async (id) => {
      const client = (
        await import("/src/backend/creationClient.ts")
      ).creationClient(id);
      await client.refresh();
      return client.snapshot;
    }, fixture.id);
    assert.deepEqual(
      after.canvasItems.find((item) => item.id === fixture.source),
      before.canvasItems.find((item) => item.id === fixture.source),
    );
    assert.deepEqual(after.jobs, before.jobs);
    assert.deepEqual(after.results, before.results);
    const pin = after.references.find((ref) => ref.active);
    assert.equal(pin.binding, "follow_current");
    assert.equal(pin.source.id, fixture.source);
    assert.match(
      after.generationSpecs.find((spec) => spec.kind === "image").prompt,
      /Original image prompt/,
    );
    const projection = await page.evaluate(
      async (id) =>
        (await import("/src/backend/api.ts")).request(
          `/creation/projects/${id}/canvas`,
        ),
      fixture.id,
    );
    assert.equal(
      projection.edges.find((edge) => edge.referenceId === pin.id).state,
      "pending",
    );

    await target.getByRole("button", { name: "历史版本，共 2 个" }).click();
    await dialog.getByRole("radio").first().waitFor();
    assert.deepEqual(
      await dialog
        .locator(".cw-version-entry")
        .evaluateAll((items) => items.map((item) => item.dataset.versionAssetId)),
      [previousAssetId, currentAssetId],
    );
    assert.equal(
      await dialog
        .locator('[data-current-version="true"]')
        .getAttribute("data-version-asset-id"),
      previousAssetId,
    );
    await dialog.getByRole("button", { name: "关闭历史版本" }).click();
    await target.click();
    const composerReference = page.locator(".cw-composer-dock [data-reference]");
    await composerReference.waitFor();
    assert.equal(await page.locator(".cw-frozen-reference-strip").count(), 0);
    assert.equal(
      await composerReference.locator(".cw-chat-reference-label").innerText(),
      "版本参考",
    );
    assert.equal(
      await composerReference.evaluate(
        (element) => getComputedStyle(element).borderTopStyle,
      ),
      "solid",
    );
    // Material history has no invented generation prompt; restore old text via UI.
    await source.getByRole("button", { name: "历史版本，共 2 个" }).click();
    await versionEntry(fixture.originalAsset).click();
    await dialog.getByText("Reference version one", { exact: true }).waitFor();
    assert.equal(
      await dialog.getByText("历史提示词", { exact: true }).count(),
      0,
    );
    await dialog.getByRole("button", { name: "应用到当前节点", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page.reload();
    await source.getByRole("button", { name: "历史版本，共 2 个" }).waitFor();
    const reopened = await page.evaluate(
      async (id) =>
        (await import("/src/backend/api.ts")).request(
          `/creation/projects/${id}/canvas`,
        ),
      fixture.id,
    );
    assert.equal(
      reopened.edges.find((edge) => edge.referenceId === pin.id).state,
      "used",
    );
    assert.equal(
      reopened.snapshot.canvasItems.find((item) => item.id === fixture.source)
        .binding.objectRef.assetId,
      fixture.originalAsset,
    );
    assert.deepEqual(reopened.snapshot.jobs, before.jobs);
    await target.click();
    await composerReference.waitFor();
    assert.equal(
      await composerReference.evaluate(
        (element) => getComputedStyle(element).borderTopStyle,
      ),
      "solid",
    );
    // A fixed image chip uses its original asset preview and the logical node title.
    const imagePin = await page.evaluate(
      async ({ projectId, targetId }) => {
        const { creationClient, objectVersion } =
          await import("/src/backend/creationClient.ts");
        const client = creationClient(projectId);
        const old = client.snapshot.jobs[0].asset;
        const current = client.snapshot.jobs[1].asset;
        const id = crypto.randomUUID();
        await client.command("canvas.show", {
          item: {
            id,
            projectId,
            kind: "image",
            title: "图片上游",
            position: { x: 100, y: 480 },
            width: 180,
            height: 180,
            binding: { role: "material", objectRef: current },
          },
        });
        const item = client.snapshot.canvasItems.find((item) => item.id === id);
        const spec = client.snapshot.generationSpecs.find(
          (spec) => spec.kind === "image",
        );
        const refId = crypto.randomUUID();
        await client.command(
          "reference.add",
          {
            reference: {
              id: refId,
              projectId,
              targetSpecId: spec.id,
              binding: "pinned",
              source: old,
              sourceVersion: objectVersion("canvas_item", item),
              role: "reference",
              order: 1,
            },
          },
          [objectVersion("generation_spec", spec)],
        );
        const updated = client.snapshot.generationSpecs.find(
          (value) => value.id === spec.id,
        );
        await client.command(
          "generationSpec.setPrompt",
          {
            specId: spec.id,
            prompt: "Before image after image",
            promptContent: [
              { type: "text", text: "Before image " },
              { type: "reference", referenceId: refId },
              { type: "text", text: " after image" },
            ],
          },
          [objectVersion("generation_spec", updated)],
        );
        return {
          id,
          assetId: old.assetId,
          refId,
          url: await client.mediaUrl(old.assetId),
        };
      },
      { projectId: fixture.id, targetId: fixture.target },
    );
    await target.click();
    const imageChip = page
      .locator(`.cw-composer-dock [data-reference]`)
      .filter({ hasText: "图片上游" });
    await imageChip.locator("img").waitFor();
    assert.equal(
      await imageChip.locator("img").getAttribute("src"),
      imagePin.url,
    );
    assert.equal(
      await imageChip.evaluate(
        (element) => getComputedStyle(element).borderTopStyle,
      ),
      "solid",
    );
    assert.equal(
      await imageChip.evaluate(
        (element) => JSON.parse(element.dataset.reference).assetId,
      ),
      imagePin.assetId,
    );
    assert.equal(await page.locator(".cw-frozen-reference-strip").count(), 0);
    await page.screenshot({
      path: join(tmpdir(), "opendirector-applied-history-reference.png"),
    });
    // Applying a generated image version replaces its old reference with live source content.
    const currentImage = await page.evaluate(
      async ({ projectId, targetId, sourceId }) => {
        const { creationClient, currentAsset } =
          await import("/src/backend/creationClient.ts");
        const client = creationClient(projectId);
        await client.submit(targetId);
        for (let index = 0; index < 100; index++) {
          await new Promise((resolve) => setTimeout(resolve, 100));
          await client.refresh();
          if (client.snapshot.jobs.at(-1)?.status === "succeeded") break;
        }
        if (client.snapshot.jobs.at(-1)?.status !== "succeeded")
          throw new Error("Image reference generation failed");
        const source = client.snapshot.canvasItems.find(
          (item) => item.id === sourceId,
        );
        const asset = currentAsset(client.snapshot, source);
        return {
          url: await client.mediaUrl(asset.id),
          jobs: client.snapshot.jobs,
        };
      },
      { projectId: fixture.id, targetId: fixture.target, sourceId: imagePin.id },
    );
    await target.getByRole("button", { name: "历史版本，共 3 个" }).click();
    await versionEntry(currentImage.jobs.at(-1).asset.assetId).click();
    await dialog.getByRole("button", { name: "应用到当前节点", exact: true }).click();
    await dialog.waitFor({ state: "hidden" });
    await page
      .getByText(
        "历史版本已应用。部分参考与历史版本不同，已使用来源节点当前内容。",
        { exact: true },
      )
      .last()
      .waitFor();
    await target.click();
    await imageChip.locator("img").waitFor();
    await page.waitForFunction(
      ({ url }) =>
        Array.from(
          document.querySelectorAll(".cw-composer-dock [data-reference] img"),
        ).some((img) => img.src === url),
      currentImage,
    );
    assert.equal(
      await imageChip.locator("img").getAttribute("src"),
      currentImage.url,
    );
    assert.equal(
      await imageChip.evaluate(
        (element) => getComputedStyle(element).borderTopStyle,
      ),
      "solid",
    );
    const followed = await page.evaluate(
      async ({ projectId, referenceId }) => {
        const client = (
          await import("/src/backend/creationClient.ts")
        ).creationClient(projectId);
        return {
          reference: client.snapshot.references.find(
            (ref) => ref.id === referenceId,
          ),
          jobs: client.snapshot.jobs,
        };
      },
      { projectId: fixture.id, referenceId: imagePin.refId },
    );
    assert.equal(followed.reference.binding, "follow_current");
    assert.equal(followed.reference.source.id, imagePin.id);
    assert.deepEqual(followed.jobs, currentImage.jobs);
    await page.locator(".cw-composer-dismiss").click();
    // Verify the same history UI with real MP4/WAV files, not synthetic URLs.
    for (const kind of ["video", "audio"]) {
      const args =
        kind === "video"
          ? [
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              "color=c=blue:s=96x64:r=10",
              "-t",
              "0.3",
              "-c:v",
              "libx264",
              "-threads",
              "1",
              "-pix_fmt",
              "yuv420p",
              "-movflags",
              "frag_keyframe+empty_moov",
              "-f",
              "mp4",
              "pipe:1",
            ]
          : [
              "-v",
              "error",
              "-f",
              "lavfi",
              "-i",
              "sine=frequency=440:sample_rate=8000",
              "-t",
              "0.3",
              "-threads",
              "1",
              "-c:a",
              "pcm_s16le",
              "-f",
              "wav",
              "pipe:1",
            ];
      const bytes = [...execFileSync("ffmpeg", args)];
      const created = await page.evaluate(
        async ({ projectId, kind, bytes }) => {
          const client = (
            await import("/src/backend/creationClient.ts")
          ).creationClient(projectId);
          const suffix = kind === "video" ? "mp4" : "wav";
          const historyAsset = await client.importBlob(
            new Blob([Uint8Array.from(bytes)], { type: `${kind}/${suffix}` }),
            `history.${suffix}`,
            kind,
          );
          const id = crypto.randomUUID();
          await client.command("canvas.show", {
            item: {
              id,
              projectId,
              kind,
              title: `History ${kind}`,
              position: { x: kind === "video" ? 100 : 550, y: 600 },
              width: 352,
              height: 198,
              binding: { role: "material", objectRef: historyAsset },
            },
          });
          const historyName = client.snapshot.assets.find(
            (asset) => asset.id === historyAsset.assetId,
          )?.name;
          return { id, historyAsset, historyName };
        },
        { projectId: fixture.id, kind, bytes },
      );
      const itemId = created.id;
      const historyAssetId = created.historyAsset.assetId;
      const mediaNode = page.locator(`.react-flow__node[data-id="${itemId}"]`);
      await mediaNode.waitFor();
      await page.waitForTimeout(400);
      assert.equal(await mediaNode.locator(".cw-node-version-button").count(), 0);
      const replacement = await page.evaluate(
        async ({ projectId, kind, bytes }) => {
          const { creationClient } = await import(
            "/src/backend/creationClient.ts"
          );
          const client = creationClient(projectId);
          const suffix = kind === "video" ? "mp4" : "wav";
          const imported = await client.importBlob(
            new Blob([Uint8Array.from(bytes)], { type: `${kind}/${suffix}` }),
            `replacement.${suffix}`,
            kind,
          );
          const name = client.snapshot.assets.find(
            (asset) => asset.id === imported.assetId,
          )?.name;
          return { asset: imported, name };
        },
        { projectId: fixture.id, kind, bytes },
      );
      const replacementAssetId = replacement.asset.assetId;
      assert.notEqual(historyAssetId, replacementAssetId);
      if (kind === "video") {
        // Reproduce the history-open flush racing an external materialize refresh.
        await page.evaluate(
          async ({ projectId, itemId, replacementAssetId }) => {
            const { workspaceProjection } = await import(
              "/src/backend/workspace.ts"
            );
            const projection = workspaceProjection(projectId);
            const originalSave = projection.save.bind(projection);
            const descriptor = Object.getOwnPropertyDescriptor(
              projection,
              "baseline",
            );
            const staleDocument = projection.baseline;
            let baseline = staleDocument;
            const race = { triggered: false, staleSave: null };
            window.__nodeVersionStaleSave = race;
            Object.defineProperty(projection, "baseline", {
              configurable: true,
              enumerable: true,
              get: () => baseline,
              set: (value) => {
                baseline = value;
                if (
                  !race.triggered &&
                  value?.nodes?.some(
                    (node) =>
                      node.id === itemId &&
                      (node.data?.backendAssetId === replacementAssetId ||
                        (node.data?.src ?? "").includes(
                          `/assets/${replacementAssetId}/`,
                        )),
                  )
                ) {
                  race.triggered = true;
                  queueMicrotask(() => {
                    race.staleSave = originalSave(staleDocument, {
                      saveView: false,
                    }).then(
                      (result) => ({ result }),
                      (error) => ({
                        error: error instanceof Error ? error.message : String(error),
                      }),
                    );
                  });
                }
              },
            });
            window.__restoreNodeVersionStaleSave = () => {
              if (descriptor)
                Object.defineProperty(projection, "baseline", {
                  ...descriptor,
                  value: baseline,
                });
              delete window.__restoreNodeVersionStaleSave;
            };
          },
          { projectId: fixture.id, itemId, replacementAssetId },
        );
      }
      const materialized = await page.evaluate(
        async ({ projectId, itemId, asset }) => {
          const { creationClient, objectVersion, currentAsset } = await import(
            "/src/backend/creationClient.ts"
          );
          const client = creationClient(projectId);
          const item = client.snapshot.canvasItems.find(
            (item) => item.id === itemId,
          );
          const receipt = await client.command(
            "canvas.materialize",
            { itemId, asset },
            [objectVersion("canvas_item", item)],
          );
          await client.refresh();
          const updated = client.snapshot.canvasItems.find(
            (item) => item.id === itemId,
          );
          return {
            receipt,
            previousBinding: item.binding,
            materializedBinding: updated?.binding ?? null,
            currentAssetId: currentAsset(client.snapshot, updated)?.id ?? null,
          };
        },
        { projectId: fixture.id, itemId, asset: replacement.asset },
      );
      assert.equal(materialized.receipt?.status, "applied");
      assert.equal(
        materialized.materializedBinding?.objectRef?.assetId,
        replacementAssetId,
      );
      assert.equal(materialized.currentAssetId, replacementAssetId);
      if (kind === "video") {
        const race = await page.evaluate(async () => {
          const state = window.__nodeVersionStaleSave;
          const deadline = Date.now() + 10000;
          while (!state.triggered && Date.now() < deadline)
            await new Promise((resolve) => setTimeout(resolve, 20));
          if (!state.triggered)
            throw new Error("materialize refresh did not update the workspace baseline");
          const outcome = await state.staleSave;
          window.__restoreNodeVersionStaleSave?.();
          return { triggered: state.triggered, outcome };
        });
        assert.equal(race.triggered, true);
        assert.equal(
          race.outcome?.result,
          false,
          `a stale history-open save overwrote the materialized binding: ${JSON.stringify(race)}`,
        );
        const saved = await (
          await page.request.get(`${base}/api/creation/projects/${fixture.id}`, {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).json();
        assert.equal(
          saved.canvasItems.find((item) => item.id === itemId)?.binding?.objectRef
            ?.assetId,
          replacementAssetId,
        );
      }
      const versionTimesByAssetId = {
        [historyAssetId]: "2026-01-05T08:30:10Z",
        [replacementAssetId]: "2026-01-05T08:30:20Z",
      };
      const assetsDiagnostic = {
        history: {
          id: historyAssetId,
          name: created.historyName,
          createdAt: versionTimesByAssetId[historyAssetId],
        },
        replacement: {
          id: replacementAssetId,
          name: replacement.name,
          createdAt: versionTimesByAssetId[replacementAssetId],
        },
      };
      const versionsRoute = {
        raw: null,
        fulfilled: null,
        error: null,
        missing: null,
      };
      let versionsRouteSettled;
      if (kind === "video") {
        let settleVersionsRoute;
        const routeSettled = new Promise((resolve) => {
          settleVersionsRoute = resolve;
        });
        versionsRouteSettled = routeSettled;
        await page.route(`**/items/${itemId}/versions`, async (route) => {
          const response = await route.fetch();
          const listing = await response.json();
          const rows = [
            ...(listing.versions ?? []),
            ...(listing.artifacts ?? []),
          ];
          const describe = (version) => ({
            assetId: version.asset?.id,
            name: version.asset?.name,
            kind: version.asset?.kind,
            createdAt: version.createdAt,
            available: version.available,
            source: version.source,
          });
          versionsRoute.raw = {
            status: response.status(),
            currentAssetId: listing.currentAssetId,
            order: (listing.versions ?? []).map((version) => version.asset?.id),
            versions: (listing.versions ?? []).map(describe),
            artifacts: (listing.artifacts ?? []).map(describe),
          };
          const missing = rows
            .filter((version) => !versionTimesByAssetId[version.asset?.id])
            .map(describe);
          if (missing.length) {
            versionsRoute.missing = missing;
            versionsRoute.error =
              "node_versions versions route has no fixed createdAt mapping for " +
              JSON.stringify(missing);
            settleVersionsRoute();
            await route.fulfill({
              status: 500,
              contentType: "application/json",
              body: JSON.stringify({
                detail: versionsRoute.error,
                diagnostic: { assets: assetsDiagnostic, raw: versionsRoute.raw },
              }),
            });
            return;
          }
          for (const version of rows)
            version.createdAt = versionTimesByAssetId[version.asset.id];
          listing.versions.reverse();
          versionsRoute.fulfilled = {
            currentAssetId: listing.currentAssetId,
            order: listing.versions.map((version) => version.asset.id),
            versions: listing.versions.map(describe),
          };
          settleVersionsRoute();
          await route.fulfill({ response, json: listing });
        });
      }
      await mediaNode.getByRole("button", { name: "历史版本，共 2 个" }).click();
      if (kind === "video") {
        await Promise.race([
          versionsRouteSettled,
          new Promise((_, reject) =>
            setTimeout(
              () => reject(new Error("versions request was not issued")),
              10000,
            ),
          ),
        ]);
      }
      const collectHistoryDiagnostics = async () => {
        const cards = await dialog.locator(".cw-version-entry").evaluateAll(
          (items) =>
            items.map((item) => {
              const radio = item.matches('[role="radio"]')
                ? item
                : item.querySelector('[role="radio"]');
              return {
                assetId: item.getAttribute("data-version-asset-id"),
                current: item.getAttribute("data-current-version"),
                ariaChecked: radio?.getAttribute("aria-checked") ?? null,
                available: item.getAttribute("data-version-available"),
                selected: item.classList.contains("is-selected"),
                text: item.textContent?.replace(/\s+/g, " ").trim().slice(0, 200),
              };
            }),
        );
        return {
          assets: assetsDiagnostic,
          materialization: materialized,
          versionsResponse: versionsRoute,
          cards,
          pageErrors: [...errors],
        };
      };
      const historyError = async (message) =>
        new Error(
          `${message}\n${JSON.stringify(await collectHistoryDiagnostics(), null, 2)}`,
        );
      if (kind === "video" && versionsRoute.error) {
        throw await historyError(versionsRoute.error);
      }
      const footerBox = await dialog.locator("footer").boundingBox();
      const applyBox = await dialog.locator(".cw-version-apply").boundingBox();
      assert.ok(footerBox && applyBox, `${kind} history footer and Apply are visible`);
      const applyRightGap = footerBox.x + footerBox.width - (applyBox.x + applyBox.width);
      assert.ok(
        applyRightGap >= 0 && applyRightGap <= 14,
        `${kind} history: Apply sits at the footer's right edge (gap ${applyRightGap}px)`,
      );
      if (kind === "video") {
        const cards = dialog.getByRole("radio");
        const versionCards = dialog.locator(".cw-version-entry");
        await dialog.locator(".cw-video-version-preview img").first().waitFor();
        if ((await cards.count()) !== 2)
          throw await historyError(
            `expected 2 video version radios, found ${await cards.count()}`,
          );
        const renderedIds = await versionCards.evaluateAll((items) =>
          items.map((item) => item.getAttribute("data-version-asset-id")),
        );
        if (
          renderedIds.length !== 2 ||
          renderedIds[0] !== replacementAssetId ||
          renderedIds[1] !== historyAssetId
        )
          throw await historyError(
            `expected rendered video versions [replacement, history], got ${JSON.stringify(renderedIds)}`,
          );
        const fulfilled = versionsRoute.fulfilled;
        if (fulfilled?.currentAssetId !== replacementAssetId)
          throw await historyError(
            `expected versions currentAssetId to be replacement ${replacementAssetId}, got ${fulfilled?.currentAssetId}`,
          );
        const historyRow = fulfilled.versions.find(
          (version) => version.assetId === historyAssetId,
        );
        const replacementRow = fulfilled.versions.find(
          (version) => version.assetId === replacementAssetId,
        );
        if (
          !historyRow ||
          !replacementRow ||
          historyRow.createdAt !== versionTimesByAssetId[historyAssetId] ||
          replacementRow.createdAt !== versionTimesByAssetId[replacementAssetId] ||
          !(
            Date.parse(versionTimesByAssetId[historyAssetId]) <
            Date.parse(versionTimesByAssetId[replacementAssetId])
          )
        )
          throw await historyError(
            "expected distinct history/replacement rows with history timestamp earlier than replacement",
          );
        const cardStates = await versionCards.evaluateAll((items) =>
          items.map((item) => ({
            assetId: item.getAttribute("data-version-asset-id"),
            current: item.getAttribute("data-current-version"),
          })),
        );
        if (
          cardStates[0]?.assetId !== replacementAssetId ||
          cardStates[0]?.current !== "true" ||
          cardStates[1]?.current !== "false"
        )
          throw await historyError(
            "expected only the replacement card to carry data-current-version=true",
          );
        const replacementCard = dialog.locator(
          `.cw-version-entry[data-version-asset-id="${replacementAssetId}"]`,
        );
        const replacementRadio = replacementCard.getByRole("radio");
        let selectedState = null;
        const selectionDeadline = Date.now() + 3000;
        while (Date.now() < selectionDeadline) {
          selectedState = await replacementRadio.getAttribute("aria-checked");
          if (selectedState === "true") break;
          await page.waitForTimeout(25);
        }
        if (selectedState !== "true")
          throw await historyError(
            `expected the specific replacement card ${replacementAssetId} to be selected (aria-checked=true), got ${selectedState}`,
          );
        const [first, second] = await Promise.all([
          cards.first().boundingBox(), cards.last().boundingBox(),
        ]);
        assert.equal(first.y, second.y);
        assert.ok(second.x > first.x);
        assert.equal(await cards.first().getAttribute("aria-checked"), "true");
        assert.equal(await dialog.locator("video").count(), 0);
        assert.equal(await dialog.locator("time").count(), 0);
        assert.equal(await dialog.locator(".cw-version-prompt").count(), 0);
        await dialog.getByRole("button", { name: "显示提示词与生成参数" }).click();
        await dialog.locator(".cw-version-material-note").waitFor();
        await dialog.getByRole("button", { name: "隐藏提示词与生成参数" }).click();
        const exportButton = dialog.getByRole("button", { name: "导出到画布", exact: true });
        const downloadButton = dialog.getByRole("button", { name: "下载", exact: true });
        await cards.first().hover();
        await downloadButton.waitFor();
        assert.equal(await exportButton.count(), 0);
        await cards.last().hover();
        await exportButton.waitFor();
        await page.waitForFunction(() => {
          const video = document.querySelector(".cw-video-version-preview video");
          return video && !video.paused && video.currentTime > 0;
        });
        assert.equal(
          await dialog.locator("time").getAttribute("datetime"),
          versionTimesByAssetId[historyAssetId],
        );
        const controls = dialog.getByRole("group", { name: "视频播放控制" });
        await controls.getByRole("button", { name: "暂停" }).click();
        await controls.getByRole("button", { name: "播放" }).waitFor();
        await controls.getByRole("button", { name: "播放" }).click();
        const download = page.waitForEvent("download");
        await downloadButton.click();
        assert.equal((await download).suggestedFilename(), "history.mp4");
        await cards.last().click();
        await dialog
          .locator(".cw-video-version-preview video")
          .first()
          .dispatchEvent("dblclick");
        await page.waitForTimeout(600);
        assert.equal(await dialog.isVisible(), true);
        await dialog.locator("header").hover();
        assert.equal(await downloadButton.count(), 0);
        assert.equal(await dialog.locator("time").count(), 0);
        await dialog.locator("video").waitFor({ state: "detached" });
        await page.screenshot({ path: join(tmpdir(), "opendirector-video-history-grid.png") });

        await page.setViewportSize({ width: 900, height: 280 });
        const list = dialog.locator(".cw-video-version-grid");
        await page.waitForFunction(() => {
          const list = document.querySelector(".cw-video-version-grid");
          return list && list.scrollHeight > list.clientHeight;
        });
        const footerY = (await dialog.locator("footer").boundingBox()).y;
        await list.evaluate((element) => { element.scrollTop = element.scrollHeight; });
        assert.ok(await list.evaluate((element) => element.scrollTop > 0));
        assert.equal((await dialog.locator("footer").boundingBox()).y, footerY);
        await page.setViewportSize({ width: 1500, height: 1000 });
      }
      await dialog.locator(kind === "video" ? ".cw-video-version-preview img" : kind).first().waitFor();
      if (kind === "audio") {
        await page.waitForFunction(
          () => document.querySelector(".cw-version-dialog audio")?.readyState >= 1,
        );
        await dialog.locator("audio").first().dblclick();
        await page.waitForTimeout(600);
        assert.equal(await dialog.isVisible(), true);
      }
      await dialog
        .getByRole("button", { name: "应用到当前节点", exact: true })
        .click();
      await dialog.waitFor({ state: "hidden" });
      if (kind === "video") {
        await page.getByRole("button", { name: "EN", exact: true }).click();
        await mediaNode.getByRole("button", { name: /version history/i }).click();
        const english = page.getByRole("dialog", { name: "Node version history" });
        await english.getByText("Current version", { exact: true }).waitFor();
        assert.equal(await english.getByRole("radio").last().getAttribute("aria-checked"), "true");
        assert.equal(await english.locator(".cw-version-entry").last().getAttribute("data-current-version"), "true");
        await english.getByRole("button", { name: "Show prompt and settings" }).click();
        await english.locator(".cw-version-material-note").waitFor();
        await english.getByRole("button", { name: "Close version history" }).click();
        await page.getByRole("button", { name: "中文", exact: true }).click();
        await page.unroute(`**/items/${itemId}/versions`);
      }
      if (kind === "audio") {
        await page.evaluate(
          async ({ projectId, itemId, bytes }) => {
            const { creationClient, objectVersion } =
              await import("/src/backend/creationClient.ts");
            const client = creationClient(projectId);
            for (let index = 0; index < 7; index++) {
              const asset = await client.importBlob(
                new Blob([Uint8Array.from(bytes)], { type: "audio/wav" }),
                `version-${index}.wav`,
                "audio",
              );
              const item = client.snapshot.canvasItems.find(
                (item) => item.id === itemId,
              );
              await client.command("canvas.materialize", { itemId, asset }, [
                objectVersion("canvas_item", item),
              ]);
            }
          },
          { projectId: fixture.id, itemId, bytes },
        );
        await mediaNode
          .getByRole("button", { name: "历史版本，共 9 个" })
          .click();
        await dialog.locator(".cw-version-entry").last().waitFor();
        const manyBounds = await dialog.boundingBox();
        assert.equal(manyBounds.width, fixedBounds.width);
        assert.equal(manyBounds.height, fixedBounds.height);
        const list = dialog.locator(".cw-version-list");
        const footerY = (await dialog.locator("footer").boundingBox()).y;
        assert.equal(
          await list.evaluate((el) => el.scrollHeight > el.clientHeight),
          true,
        );
        await list.evaluate((el) => {
          el.scrollTop = el.scrollHeight;
        });
        assert.ok(await list.evaluate((el) => el.scrollTop > 0));
        assert.equal((await dialog.locator("footer").boundingBox()).y, footerY);
        await dialog.getByRole("radio").last().click();
        assert.equal((await dialog.boundingBox()).height, fixedBounds.height);
        await page.screenshot({
          path: join(tmpdir(), "opendirector-fixed-history-scroll.png"),
        });
        await dialog.getByRole("button", { name: "关闭历史版本" }).click();
      }
    }
    // A failed draft flush keeps the visible dialog blocked; reopening can retry.
    await page.evaluate(async (id) => {
      const { workspaceProjection } = await import("/src/backend/workspace.ts");
      const projection = workspaceProjection(id);
      const save = projection.save.bind(projection);
      window.restoreHistoryBatch = () => {
        projection.save = save;
      };
      // The dialog must surface a failure while saving a real edit.
      projection.save = async () => {
        throw new Error("模拟草稿保存失败");
      };
    }, fixture.id);
    await renameTarget("历史图片（重试保存）");
    await target.getByRole("button", { name: "历史版本，共 3 个" }).click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: "模拟草稿保存失败" })
      .waitFor();
    assert.equal(
      await dialog.getByRole("button", { name: "应用到当前节点" }).isEnabled(),
      false,
    );
    // The error can render before the independent history query resolves.
    await dialog.locator(".cw-version-entry").nth(2).waitFor({ state: "attached" });
    assert.equal(await dialog.locator(".cw-version-entry").count(), 3);
    await dialog.getByRole("button", { name: "关闭历史版本" }).click();
    await page.evaluate(() => window.restoreHistoryBatch());
    await target.getByRole("button", { name: "历史版本，共 3 个" }).click();
    await dialog.getByRole("radio").first().waitFor();
    await dialog.getByRole("button", { name: "关闭历史版本" }).click();
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        passed: true,
        projectId: fixture.id,
        checks: [
          "instant dialog during draft flush; no view writes; safe dismissal and save failure",
          "single version button hidden; count includes current",
          "current version first; history and reapplication verified by asset ID",
          "fixed non-video history; multiple versions scroll with stationary footer",
          "video comparison grid, lazy posters, hover playback, collapsed bilingual details and scroll",
          "compact 1:2.8 layout and cover preview",
          "inline references preserve body position and historical asset",
          "frozen prompt and reference preview",
          "apply generated version",
          "stop running generation from bilingual history dialog before applying",
          "no duplicate preview; source title and frozen image thumbnail",
          "all inline references solid; apply follows current source and warns on differences",
          "unchanged source and jobs",
          "pending edge",
          "manual text restore",
          "reload",
          "used edge",
          "real MP4/WAV history preview and apply",
        ],
      }),
    );
  } finally {
    try {
      if (gateClosed) await generationGate(true);
    } finally {
      await browser.close();
    }
  }
});
