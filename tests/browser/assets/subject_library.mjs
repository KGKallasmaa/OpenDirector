import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

test("subject_library", async () => {
  /** Isolated fixture only: subject slots, uploads, playback and persisted layout. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const video = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=128x72:r=10",
    "-t",
    "6",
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
  ]);
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1500, height: 1050 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => {
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
    localStorage.setItem("opendirector.locale.v1", "zh-CN");
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const health = await page.request.get(base + "/api/creation-test-health", {
      headers: { "X-OpenDirector-Request": "1" },
    });
    assert.equal((await health.json()).isolated, true);
    {
      const libraryHeaders = {
        "X-OpenDirector-Request": "1",
        "Content-Type": "application/json",
      };
      const previousSubjects = await (
        await page.request.get(base + "/api/library/items?state=active", {
          headers: libraryHeaders,
        })
      ).json();
      if (previousSubjects.length)
        await page.request.post(base + "/api/library/items/trash", {
          headers: libraryHeaders,
          data: { itemIds: previousSubjects.map((item) => item.id) },
        });
      await page.request.delete(base + "/api/library/trash", {
        headers: libraryHeaders,
      });

      const bootstrap = (url) =>
        url.origin === new URL(base).origin && url.pathname === "/";
      await page.route(bootstrap, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
      await page.goto(base + "/");
      const fixture = await page.evaluate(async (video) => {
        const { createDocument, createNode, applyCommand } =
          await import("/src/features/providers/model.ts");
        const { importWorkspaceDocument } =
          await import("/src/backend/workspace.ts");
        const image = (id, hue) => {
          const canvas = document.createElement("canvas");
          canvas.width = 240;
          canvas.height = 320;
          const context = canvas.getContext("2d");
          // Reusing this real PNG must exercise shared-media wire format 2.
          if (id === "主图-2") {
            const pixels = context.createImageData(240, 320);
            let seed = 12345;
            for (let i = 0; i < pixels.data.length; i += 4) {
              seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
              pixels.data[i] = seed & 255;
              pixels.data[i + 1] = (seed >>> 8) & 255;
              pixels.data[i + 2] = (seed >>> 16) & 255;
              pixels.data[i + 3] = 255;
            }
            context.putImageData(pixels, 0, 0);
          } else {
            context.fillStyle = `hsl(${hue},35%,28%)`;
            context.fillRect(0, 0, 240, 320);
          }
          context.fillStyle = `hsl(${hue},35%,75%)`;
          context.fillRect(70, 50, 100, 220);
          context.fillStyle = "#fff";
          context.font = "20px sans-serif";
          context.fillText(id, 15, 305);
          return {
            id,
            kind: "image",
            title: id,
            src: canvas.toDataURL(),
            mimeType: "image/png",
            width: 240,
            height: 320,
          };
        };
        const nodes = [0, 1, 2, 3].map((count, i) =>
          createNode(
            "subject",
            { x: 90 + (i % 3) * 400, y: 120 + Math.floor(i / 3) * 420 },
            {
              title: `附加图片 ${count}/3`,
              subject: {
                description:
                  "主体描述仅供用户查看。主图片与右侧附加图片共同保留在主体中。",
                category: "character",
                main: image(`主图-${count}`, 140 + i * 30),
                auxiliaries: Array.from({ length: count }, (_, j) =>
                  image(`附加-${count}-${j}`, 10 + j * 90),
                ),
              },
            },
          ),
        );
        const film = createNode(
          "subject",
          { x: 490, y: 540 },
          {
            title: "视频主体",
            subject: {
              description: "一份视频作为主体主素材。",
              category: "character",
              auxiliaries: [],
              main: {
                id: "video",
                kind: "video",
                title: "主体视频.mp4",
                mimeType: "video/mp4",
                src: "data:video/mp4;base64," + video,
                durationSeconds: 6,
                width: 128,
                height: 72,
              },
            },
          },
        );
        const locked = {
          ...createNode(
            "subject",
            { x: 890, y: 540 },
            {
              title: "锁定主体",
              subject: {
                description: "已锁定",
                category: "character",
                main: image("锁定主图", 60),
                auxiliaries: [],
              },
            },
          ),
          locked: true,
        };
        const blank = createNode(
          "subject",
          { x: 1290, y: 120 },
          { title: "Blank destination" },
        );
        const ordinary = createNode(
          "image",
          { x: 1290, y: 540 },
          {
            title: "Ordinary image",
            src: image("ordinary", 315).src,
            mediaRole: "asset",
          },
        );
        const audio = createNode(
          "audio",
          { x: 1290, y: 940 },
          { title: "Audio downstream" },
        );
        let original = {
          ...createDocument(
            "Subject transfer " + crypto.randomUUID().slice(0, 8),
          ),
          nodes: [...nodes, film, locked, blank, ordinary, audio],
          viewport: { x: 10, y: 10, zoom: 0.8 },
        };
        original = applyCommand(original, {
          type: "add-edge",
          edge: {
            id: crypto.randomUUID(),
            source: ordinary.id,
            target: nodes[1].id,
            intent: "assembly_input",
          },
        });
        original = applyCommand(original, {
          type: "add-edge",
          edge: {
            id: crypto.randomUUID(),
            source: nodes[1].id,
            target: audio.id,
            intent: "generation_input",
          },
        });
        const savedDocument = await importWorkspaceDocument(original);
        (await import("/src/backend/creationClient.ts"))
          .creationClient(savedDocument.id)
          .close();
        await (await import("/src/backend/projects.ts")).releaseBackendProject();
        return {
          id: savedDocument.id,
          projectTitle: savedDocument.title,
          images: nodes.map((n) => n.id),
          video: film.id,
          blank: blank.id,
          ordinary: ordinary.id,
          audio: audio.id,
          title: nodes[2].data.title,
          videoTitle: film.data.title,
          originalCount: original.nodes.length,
          locked: locked.id,
          uploads: [200, 230, 260].map(
            (hue, i) => image(`上传-${i}`, hue).src.split(",")[1],
          ),
        };
      }, video.toString("base64"));
      await page.unroute(bootstrap);
      await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}${""}`);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
      const library = page.getByRole("dialog", { name: "资产库", exact: true });
      const picker = page.getByRole("dialog", { name: "导入主体", exact: true });
      const check = (dialog, title) =>
        dialog.getByRole("checkbox", { name: `选择：${title}`, exact: true });
      const confirm = () =>
        picker.getByRole("button", { name: "确定", exact: true });
      const closePicker = () =>
        picker.getByRole("button", { name: "关闭主体导入", exact: true }).click();
      const openLibrary = async (tab = "assets") => {
        await page
          .getByRole("toolbar", { name: "画布创作工具", exact: true })
          .getByRole("button", { name: "资产库", exact: true })
          .click();
        await library.waitFor();
        if (tab !== "assets")
          await library
            .getByRole("tab", {
              name: tab === "subjects" ? "主体" : "画布",
              exact: true,
            })
            .click();
      };
      const closeLibrary = () =>
        library.getByRole("button", { name: "关闭资产库", exact: true }).click();
      const openSubject = async (id) => {
        const card = node(id);
        await card.locator(".cw-subject-main,.cw-subject-video").first().click();
        await card
          .getByRole("button", { name: "导入主体内容", exact: true })
          .click();
        await picker.waitFor();
      };
      const read = async () => {
        const response = await page.request.get(
          base + `/api/${"creation/projects/" + fixture.id}`,
          { headers: libraryHeaders },
        );
        assert.equal(response.status(), 200);
        const saved = await response.json();
        {
        }
        return {
          nodes: saved.canvasItems
            .filter((item) => item.visible)
            .map((item) => ({
              id: item.id,
              type: item.kind,
              data: {
                title: item.title,
                subject:
                  item.binding.role === "editor"
                    ? (() => {
                        const data = saved.editorDocuments.find(
                          (doc) => doc.id === item.binding.objectRef.id,
                        )?.data;
                        if (!data) return undefined;
                        const resource = (ref) =>
                          ref
                            ? {
                                ...ref,
                                ...saved.assets.find(
                                  (asset) => asset.id === ref.assetId,
                                )?.metadata,
                              }
                            : undefined;
                        return {
                          ...data,
                          main: resource(data.main),
                          auxiliaries: data.auxiliaries.map(resource),
                          voice: resource(data.voice),
                        };
                      })()
                    : undefined,
              },
            })),
          edges: saved.editorDocuments.flatMap(
            (doc) => doc.inputConnections ?? [],
          ),
        };
      };
      const waitForSaved = async (predicate) => {
        for (let i = 0; i < 100; i++) {
          const state = await read();
          if (predicate(state)) return state;
          await page.waitForTimeout(100);
        }
        throw new Error("Expected saved state was not reached");
      };
      // Back up complete library subjects through the global library's management action.
      for (const [id, title] of [
        [fixture.images[2], fixture.title],
        [fixture.video, fixture.videoTitle],
      ]) {
        await node(id)
          .locator(".cw-subject-main,.cw-subject-video")
          .first()
          .click({ position: { x: 8, y: 8 } });
        await openLibrary("subjects");
        await library
          .getByRole("button", { name: "加入选中主体", exact: true })
          .click();
        await check(library, title).waitFor();
        await closeLibrary();
      }
      const upload = async (name, payload, mime) => {
        const response = await page.request.post(
          base + "/api/library/items/upload?name=" + encodeURIComponent(name),
          { headers: { ...libraryHeaders, "Content-Type": mime }, data: payload },
        );
        assert.equal(response.status(), 200, await response.text());
        return response.json();
      };
      const pictureA = await upload(
        "Selector picture A.png",
        Buffer.from(fixture.uploads[0], "base64"),
        "image/png",
      );
      const pictureB = await upload(
        "Selector picture B.png",
        Buffer.from(fixture.uploads[1], "base64"),
        "image/png",
      );
      const wav = (seconds) =>
        execFileSync("ffmpeg", [
          "-v",
          "error",
          "-f",
          "lavfi",
          "-i",
          "anullsrc=r=8000:cl=mono",
          "-t",
          String(seconds),
          "-f",
          "wav",
          "pipe:1",
        ]);
      const voice15 = await upload("Voice 15.wav", wav(15), "audio/wav");
      const voice16 = await upload("Voice 16.wav", wav(16), "audio/wav");
      // Every blank-node entry opens the independent selector at the appropriate tab.
      for (const [entry, tab] of [
        ["导入主体", "主体"],
        ["从资产库选择", "资产库"],
        ["从画布选择", "当前画布"],
      ]) {
        await node(fixture.blank)
          .getByRole("button", { name: entry, exact: true })
          .click();
        await picker.waitFor();
        assert.equal(
          await picker
            .getByRole("tab", { name: tab, exact: true })
            .getAttribute("aria-selected"),
          "true",
        );
        assert.equal(
          await picker
            .getByRole("button", { name: "本地添加", exact: true })
            .count(),
          0,
        );
        assert.equal(await confirm().isDisabled(), true);
        assert.equal(await library.count(), 0);
        await closePicker();
      }
      await node(fixture.blank)
        .getByRole("button", { name: "从资产库选择", exact: true })
        .click();
      await check(picker, pictureA.name).click();
      await check(picker, pictureB.name).click();
      assert.equal(
        await check(picker, pictureA.name).getAttribute("aria-checked"),
        "false",
      );
      assert.equal(await check(picker, voice15.name).isDisabled(), true);
      await picker.getByRole("tab", { name: "主体", exact: true }).click();
      assert.equal(await confirm().isDisabled(), true);
      await picker.getByRole("tab", { name: "资产库", exact: true }).click();
      await check(picker, pictureB.name).click();
      await confirm().click();
      await picker.waitFor({ state: "hidden" });
      let state = await waitForSaved((state) =>
        Boolean(
          state.nodes.find((item) => item.id === fixture.blank).data.subject.main,
        ),
      );
      const targetBefore = state.nodes.find((item) => item.id === fixture.blank);
      assert.equal(targetBefore.data.title, "Blank destination");
      assert.equal(targetBefore.data.subject.main.kind, "image");
      // Each selected asset creates its own node, even with a populated subject selected.
      const beforeAssetImport = new Set(state.nodes.map((item) => item.id));
      await openLibrary();
      assert.equal(
        await library
          .getByRole("button", { name: "导入选中主体", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await library
          .getByRole("button", { name: "放入当前画布", exact: true })
          .count(),
        0,
      );
      await check(library, pictureA.name).click();
      await check(library, pictureB.name).click();
      assert.equal(
        await check(library, pictureA.name).getAttribute("aria-checked"),
        "true",
      );
      assert.equal(
        await check(library, pictureB.name).getAttribute("aria-checked"),
        "true",
      );
      await library
        .getByRole("button", { name: "导入画布", exact: true })
        .click();
      await library.waitFor({ state: "hidden" });
      state = await waitForSaved(
        (state) => state.nodes.length === fixture.originalCount + 2,
      );
      const importedAssets = state.nodes.filter(
        (item) => !beforeAssetImport.has(item.id),
      );
      assert.deepEqual(
        importedAssets.map((item) => item.data.title).sort(),
        [pictureA.name, pictureB.name].sort(),
      );
      assert.deepEqual(
        state.nodes.find((item) => item.id === fixture.blank).data.subject,
        targetBefore.data.subject,
      );
      await openLibrary("subjects");
      await check(library, fixture.title).click();
      await check(library, fixture.videoTitle).click();
      assert.equal(
        await check(library, fixture.title).getAttribute("aria-checked"),
        "true",
      );
      await check(library, fixture.title).click();
      assert.equal(
        await check(library, fixture.title).getAttribute("aria-checked"),
        "false",
      );
      assert.equal(
        await check(library, fixture.videoTitle).getAttribute("aria-checked"),
        "true",
      );
      await library
        .getByRole("button", { name: "导入画布", exact: true })
        .click();
      await library.waitFor({ state: "hidden" });
      await waitForSaved(
        (state) => state.nodes.length === fixture.originalCount + 3,
      );
      // Whole-subject replacement clears old assembly and remains one undo step.
      await openSubject(fixture.images[1]);
      await check(picker, fixture.title).click();
      await confirm().click();
      await picker.waitFor({ state: "hidden" });
      await waitForSaved((state) =>
        Boolean(
          state.nodes.find((item) => item.id === fixture.images[1]).data.subject
            .librarySource,
        ),
      );
      await page.waitForTimeout(1100);
      await page.getByRole("button", { name: "撤销", exact: true }).click();
      await waitForSaved(
        (state) =>
          !state.nodes.find((item) => item.id === fixture.images[1]).data.subject
            .librarySource,
      );
      await page.getByRole("button", { name: "重做", exact: true }).click();
      await waitForSaved((state) =>
        Boolean(
          state.nodes.find((item) => item.id === fixture.images[1]).data.subject
            .librarySource,
        ),
      );
      await page.waitForFunction(
        (id) =>
          document
            .querySelector(
              `.react-flow__node[data-id="${id}"] .cw-subject-main img`,
            )
            ?.getAttribute("alt")
            ?.includes("main") === true,
        fixture.images[1],
      );
      await openSubject(fixture.images[1]);
      await check(picker, fixture.videoTitle).click();
      await confirm().click();
      await picker.getByRole("status").filter({ hasText: "不兼容" }).waitFor();
      await closePicker();
      // Current-canvas sources retain full subjects and support single selection without new nodes or edges.
      await openSubject(fixture.blank);
      await picker.getByRole("tab", { name: "当前画布", exact: true }).click();
      await check(picker, "Ordinary image").click();
      await check(picker, fixture.title).click();
      assert.equal(
        await check(picker, "Ordinary image").getAttribute("aria-checked"),
        "false",
      );
      await confirm().click();
      await picker.waitFor({ state: "hidden" });
      state = await waitForSaved(
        (state) =>
          state.nodes.find((item) => item.id === fixture.blank).data.subject
            .auxiliaries.length === 2,
      );
      assert.equal(state.nodes.length, fixture.originalCount + 3);
      // Voice slot allows 15s and blocks 16s; it keeps the image and auxiliary slots.
      await node(fixture.blank)
        .getByRole("button", { name: "添加主体声音", exact: true })
        .click();
      await picker.waitFor();
      await check(picker, voice15.name).waitFor();
      assert.equal(await check(picker, voice16.name).isDisabled(), true);
      await check(picker, voice15.name).click();
      await confirm().click();
      await picker.waitFor({ state: "hidden" });
      state = await waitForSaved((state) =>
        Boolean(
          state.nodes.find((item) => item.id === fixture.blank).data.subject
            .voice,
        ),
      );
      assert.equal(
        state.nodes.find((item) => item.id === fixture.blank).data.subject.voice
          .durationSeconds,
        15,
      );
      assert.equal(
        state.nodes.find((item) => item.id === fixture.blank).data.subject
          .auxiliaries.length,
        2,
      );
      // Browse current canvas through the global library and copy a node independently.
      await openLibrary("canvases");
      await library
        .getByRole("button", { name: fixture.projectTitle, exact: true })
        .click();
      await check(library, "Ordinary image").click();
      await library
        .getByRole("button", { name: "导入画布", exact: true })
        .click();
      await library.waitFor({ state: "hidden" });
      await waitForSaved(
        (state) => state.nodes.length === fixture.originalCount + 4,
      );
      // Library deletion does not break already imported owned media or provenance.
      const subjects = await (
        await page.request.get(base + "/api/library/subjects", {
          headers: libraryHeaders,
        })
      ).json();
      await page.request.post(base + "/api/library/items/trash", {
        headers: libraryHeaders,
        data: { itemIds: subjects.map((item) => item.id) },
      });
      await page.request.delete(base + "/api/library/trash", {
        headers: libraryHeaders,
      });
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      state = await waitForSaved(
        (state) => state.nodes.length === fixture.originalCount + 4,
      );
      assert.equal(
        state.nodes.find((item) => item.id === fixture.blank).data.subject.voice
          .durationSeconds,
        15,
      );
      await page.locator(".cw-workspace").focus();
      await page.keyboard.press("Shift+1");
      await page.waitForFunction((id) => {
        const img = document.querySelector(
          `.react-flow__node[data-id="${id}"] .cw-subject-main img`,
        );
        return img?.complete && img.naturalWidth > 0;
      }, fixture.blank);
      console.log(
        JSON.stringify({
          mode: "unified",
          independentSelector: true,
          entryTabs: true,
          singleSelection: true,
          globalMultiSelection: true,
          globalCreateOnly: true,
          fullCanvasSubject: true,
          voice15Accepted16Rejected: true,
          oneStepUndoRedo: true,
          independentAfterPurge: true,
        }),
      );
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, pageErrors: errors }));
  } catch (error) {
    await page.screenshot({
      path: "/tmp/opendirector-subject-picker-failure.png",
    });
    throw error;
  } finally {
    await browser.close();
  }
});

test("subject_node_media", async () => {
  /** Isolated fixture only: subject slots, uploads, playback and persisted layout. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const video = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=128x72:r=10",
    "-t",
    "6",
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
  ]);
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 1500, height: 1050 },
  });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() =>
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
  );
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    const health = await page.request.get(base + "/api/creation-test-health", {
      headers: { "X-OpenDirector-Request": "1" },
    });
    assert.equal((await health.json()).isolated, true);
    {
      const unified = true;
      const bootstrap = (url) =>
        url.origin === new URL(base).origin && url.pathname === "/";
      await page.route(bootstrap, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
      await page.goto(base + "/");
      const fixture = await page.evaluate(async (video) => {
        const { createDocument, createNode } =
          await import("/src/features/providers/model.ts");
        const { importWorkspaceDocument } =
          await import("/src/backend/workspace.ts");
        const image = (id, hue) => {
          const canvas = document.createElement("canvas");
          canvas.width = 240;
          canvas.height = 320;
          const context = canvas.getContext("2d");
          context.fillStyle = `hsl(${hue},35%,28%)`;
          context.fillRect(0, 0, 240, 320);
          context.fillStyle = `hsl(${hue},35%,75%)`;
          context.fillRect(70, 50, 100, 220);
          context.fillStyle = "#fff";
          context.font = "20px sans-serif";
          context.fillText(id, 15, 305);
          return {
            id,
            kind: "image",
            title: id,
            src: canvas.toDataURL(),
            mimeType: "image/png",
            width: 240,
            height: 320,
          };
        };
        const nodes = [0, 1, 2, 3].map((count, i) =>
          createNode(
            "subject",
            { x: 90 + (i % 3) * 400, y: 120 + Math.floor(i / 3) * 420 },
            {
              title: `附加图片 ${count}/3`,
              subject: {
                description:
                  "主体描述仅供用户查看。主图片与右侧附加图片共同保留在主体中。",
                category: "character",
                main: image(`主图-${count}`, 140 + i * 30),
                auxiliaries: Array.from({ length: count }, (_, j) =>
                  image(`附加-${count}-${j}`, 10 + j * 90),
                ),
              },
            },
          ),
        );
        const film = createNode(
          "subject",
          { x: 490, y: 540 },
          {
            title: "视频主体",
            subject: {
              description: "一份视频作为主体主素材。",
              category: "character",
              auxiliaries: [],
              main: {
                id: "video",
                kind: "video",
                title: "主体视频.mp4",
                mimeType: "video/mp4",
                src: "data:video/mp4;base64," + video,
                durationSeconds: 6,
                width: 128,
                height: 72,
              },
            },
          },
        );
        const locked = {
          ...createNode(
            "subject",
            { x: 890, y: 540 },
            {
              title: "锁定主体",
              subject: {
                description: "已锁定",
                category: "character",
                main: image("锁定主图", 60),
                auxiliaries: [],
              },
            },
          ),
          locked: false,
        };
        const savedDocument = await importWorkspaceDocument({
          ...createDocument(
            "Subject media layout " + crypto.randomUUID().slice(0, 8),
          ),
          nodes: [...nodes, film, locked],
          viewport: { x: 10, y: 10, zoom: 0.9 },
        });
        (await import("/src/backend/creationClient.ts"))
          .creationClient(savedDocument.id)
          .close();
        await (await import("/src/backend/projects.ts")).releaseBackendProject();
        return {
          id: savedDocument.id,
          images: nodes.map((n) => n.id),
          video: film.id,
          locked: locked.id,
          uploads: [200, 230, 260].map(
            (hue, i) => image(`上传-${i}`, hue).src.split(",")[1],
          ),
        };
      }, video.toString("base64"));
      await page.unroute(bootstrap);
      await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}${""}`);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
      await page.evaluate(async ({ id, locked }) => {
        const { creationClient } = await import("/src/backend/creationClient.ts");
        const client = creationClient(id);
        await client.refresh();
        const item = client.snapshot.canvasItems.find(
          (item) => item.id === locked,
        );
        const receipt = await client.command(
          "canvas.update",
          {
            itemId: locked,
            locked: true,
          },
          [{ objectType: "canvas_item", id: item.id, revision: item.revision }],
        );
        if (receipt.status !== "applied") throw Error(JSON.stringify(receipt));
        if (
          !client.snapshot.canvasItems.find((item) => item.id === locked)?.locked
        )
          throw Error("Subject lock was not persisted");
      }, fixture);
      await node(fixture.locked).locator(".cw-node-locked").waitFor();
      for (const [count, id] of fixture.images.entries()) {
        const card = node(id);
        assert.equal(
          await card.locator(".cw-subject-auxiliary img").count(),
          count,
        );
        assert.equal(
          await card
            .getByRole("button", { name: "添加附加图片", exact: true })
            .count(),
          count < 3 ? 1 : 0,
        );
        const main = await card.locator(".cw-subject-main").boundingBox();
        const rail = await card.locator(".cw-subject-auxiliaries").boundingBox();
        assert.ok(main.width > rail.width * 2.5);
        assert.ok(Math.abs(main.height - rail.height) < 1);
        if (count < 3) {
          const plus = card.getByRole("button", {
            name: "添加附加图片",
            exact: true,
          });
          const box = await plus.boundingBox(),
            svg = await plus.locator("svg").boundingBox();
          assert.ok(Math.abs(box.x + box.width / 2 - svg.x - svg.width / 2) < 1);
          assert.ok(
            Math.abs(box.y + box.height / 2 - svg.y - svg.height / 2) < 1,
          );
          if (count === 0) assert.ok(Math.abs(box.height - rail.height) < 1);
        }
      }
      const videoBox = await node(fixture.video)
        .locator(".cw-subject-video")
        .boundingBox();
      assert.ok(
        Math.abs(videoBox.height - (videoBox.width * 72) / 128) < 2,
        "Video preview must follow its frame ratio",
      );
      assert.equal(
        await node(fixture.video).locator(".cw-subject-auxiliaries").count(),
        0,
      );
      assert.equal(
        await node(fixture.video)
          .getByRole("button", { name: "添加主体声音", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await node(fixture.locked)
          .getByRole("button", { name: "添加附加图片", exact: true })
          .isDisabled(),
        true,
      );
      for (const theme of ["dark", "light"]) {
        await page.getByRole("button", { name: "设置", exact: true }).click();
        const settings = page.locator("#settings-dialog");
        assert.equal(await settings.getByRole("button", { name: "模型接入", exact: true }).getAttribute("aria-current"), "page");
        await settings.getByRole("button", { name: "通用", exact: true }).click();
        await settings
          .getByRole("combobox", { name: "主题", exact: true })
          .selectOption(theme);
        await page.getByRole("button", { name: "关闭设置", exact: true }).click();
        await page.screenshot({
          path: `/tmp/opendirector-subject-media-${"unified"}-${theme}.png`,
        });
      }
      const target = node(fixture.images[0]);
      const mainImage = target.locator('.cw-subject-main img[src]:not([src=""])');
      const mainBefore = await mainImage.getAttribute("src");
      const mainFingerprint = () =>
        mainImage.evaluate(async (element) => {
          await element.decode();
          const response = await fetch(element.currentSrc);
          if (!response.ok) throw new Error(`Main subject image read failed: ${response.status}`);
          const bytes = await response.arrayBuffer();
          return Array.from(
            new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)),
          ).join(",");
        });
      const originalFingerprint = await mainFingerprint();
      const headers = {
        "X-OpenDirector-Request": "1",
        "Content-Type": "image/png",
      };
      const uploaded = [];
      for (const [i, content] of fixture.uploads.entries()) {
        const name = `auxiliary-${fixture.id}-${i}.png`;
        const response = await page.request.post(
          base + "/api/library/items/upload?name=" + encodeURIComponent(name),
          { headers, data: Buffer.from(content, "base64") },
        );
        assert.equal(response.status(), 200);
        uploaded.push(await response.json());
      }
      const wrongName = `wrong-${fixture.id}.mp4`;
      const response = await page.request.post(
        base + "/api/library/items/upload?name=" + encodeURIComponent(wrongName),
        { headers: { ...headers, "Content-Type": "video/mp4" }, data: video },
      );
      assert.equal(response.status(), 200);
      const picker = page.getByRole("dialog", { name: "导入主体", exact: true });
      for (const [i, item] of uploaded.entries()) {
        await target
          .getByRole("button", { name: "添加附加图片", exact: true })
          .click();
        await picker.waitFor();
        assert.equal(
          await picker
            .getByRole("button", { name: "本地添加", exact: true })
            .count(),
          0,
        );
        assert.equal(
          await picker
            .getByRole("checkbox", { name: `选择：${wrongName}`, exact: true })
            .isDisabled(),
          true,
        );
        await picker
          .getByRole("checkbox", { name: `选择：${item.name}`, exact: true })
          .click();
        await picker.getByRole("button", { name: "确定", exact: true }).click();
        await picker.waitFor({ state: "hidden" });
        await page.waitForFunction(
          ({ id, count }) =>
            document.querySelectorAll(
              `.react-flow__node[data-id="${id}"] .cw-subject-auxiliary img`,
            ).length === count,
          { id: fixture.images[0], count: i + 1 },
        );
        assert.equal(
          await target.locator(".cw-subject-main img").getAttribute("src"),
          mainBefore,
        );
      }
      assert.equal(
        await target
          .getByRole("button", { name: "添加附加图片", exact: true })
          .count(),
        0,
      );
      let storedCount = 0;
      for (let attempt = 0; attempt < 100; attempt++) {
        const response = await page.request.get(
          base + `/api/${"creation/projects/" + fixture.id}`,
          { headers: { "X-OpenDirector-Request": "1" } },
        );
        assert.equal(response.status(), 200);
        const saved = await response.json();
        {
          const item = saved.canvasItems.find(
            (item) => item.id === fixture.images[0],
          );
          storedCount = saved.editorDocuments.find(
            (doc) => doc.id === item.binding.objectRef.id,
          ).data.auxiliaries.length;
        }
        if (storedCount === 3) break;
        await page.waitForTimeout(100);
      }
      assert.equal(
        storedCount,
        3,
        "Auxiliary images must be persisted before reopening",
      );
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await page.waitForFunction(
        (id) =>
          document.querySelectorAll(
            `.react-flow__node[data-id="${id}"] .cw-subject-auxiliary img`,
          ).length === 3,
        fixture.images[0],
      );
      assert.equal(await target.locator(".cw-subject-auxiliary img").count(), 3);
      assert.equal(await mainFingerprint(), originalFingerprint);
      const film = node(fixture.video),
        player = film.locator("video");
      await film
        .getByRole("button", { name: "播放主体视频", exact: true })
        .click();
      await page.waitForFunction(
        (id) =>
          !document.querySelector(`.react-flow__node[data-id="${id}"] video`)
            .paused,
        fixture.video,
      );
      assert.equal(await player.evaluate((el) => el.controls), true);
      await player.evaluate((el) => el.pause());
      await film
        .getByRole("button", { name: "播放主体视频", exact: true })
        .waitFor();
      console.log(
        JSON.stringify({
          mode: "unified",
          auxiliaryStates: [0, 1, 2, 3],
          emptySlotFillsRail: true,
          primaryPreserved: true,
          invalidVideoRejected: true,
          reload: true,
          manualVideoPlayback: true,
        }),
      );
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, pageErrors: errors }));
  } catch (error) {
    await page.screenshot({
      path: "/tmp/opendirector-subject-media-failure.png",
    });
    throw error;
  } finally {
    await browser.close();
  }
});

test("subject_node_editing", async () => {
  /** Use tests/browser/creation_server.py: no user projects or paid model calls. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5187";
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 1700, height: 1000 },
  });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() =>
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
  );
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const rows = [];
  try {
    const health = await page.request.get(base + "/api/creation-test-health", {
      headers: { "X-OpenDirector-Request": "1" },
    });
    assert.equal((await health.json()).isolated, true);
    {
      const unified = true;
      const mode = "";
      const bootstrap = (url) =>
        url.origin === new URL(base).origin && url.pathname === "/";
      await page.route(bootstrap, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
      await page.goto(base + "/" + mode);
      const f = await page.evaluate(async () => {
        const { createDocument, createNode } =
          await import("/src/features/providers/model.ts");
        const { importWorkspaceDocument } =
          await import("/src/backend/workspace.ts");
        const canvas = document.createElement("canvas");
        canvas.width = 96;
        canvas.height = 64;
        const context = canvas.getContext("2d");
        context.fillStyle = "teal";
        context.fillRect(0, 0, 96, 64);
        const blank = createNode(
          "subject",
          { x: 180, y: 200 },
          { title: "空白主体" },
        );
        const filled = createNode(
          "subject",
          { x: 680, y: 200 },
          {
            title: "已有素材",
            subject: {
              description: "原说明",
              category: "character",
              auxiliaries: [],
              main: {
                id: "main",
                kind: "image",
                title: "Portrait",
                src: canvas.toDataURL(),
                width: 96,
                height: 64,
              },
            },
          },
        );
        const locked = {
          ...createNode("subject", { x: 1180, y: 200 }, { title: "锁定主体" }),
          locked: true,
        };
        const saved = await importWorkspaceDocument({
          ...createDocument("Subject UI " + crypto.randomUUID().slice(0, 8)),
          nodes: [blank, filled, locked],
          viewport: { x: 0, y: 0, zoom: 0.8 },
        });
        (await import("/src/backend/creationClient.ts"))
          .creationClient(saved.id)
          .close();
        await (await import("/src/backend/projects.ts")).releaseBackendProject();
        return {
          id: saved.id,
          blank: blank.id,
          filled: filled.id,
          locked: locked.id,
        };
      });
      await page.unroute(bootstrap);
      await page.goto(base + "/ai-tool/ai-canvas/" + f.id + mode);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
      await node(f.locked).locator(".cw-node-locked").waitFor();
      const summary = page.locator(".cw-node-info-trigger");
      const summaryPanel = page.getByRole("tooltip", {
        name: "节点信息",
        exact: true,
      });
      const hoverSummary = async () => {
        await page.mouse.move(1680, 900);
        await summary.hover();
        await summaryPanel.waitFor();
      };
      await node(f.blank).locator(".cw-node-title").dblclick();
      const title = node(f.blank).getByRole("textbox", {
        name: "节点名称",
        exact: true,
      });
      await title.fill("新的主体名称");
      await title.press("Enter");
      assert.equal(
        await node(f.blank).locator(".cw-node-title").innerText(),
        "新的主体名称",
      );
      assert.equal(await page.getByRole("dialog").count(), 0);
      await node(f.blank).locator(".cw-node-title").dblclick();
      await title.fill("Cancelled rename");
      await hoverSummary();
      await title.press("Escape");
      assert.equal(await summaryPanel.isVisible(), false);
      assert.equal(
        await node(f.blank).locator(".cw-node-title").innerText(),
        "新的主体名称",
      );
      const description = node(f.blank).getByRole("textbox", {
        name: "主体描述",
        exact: true,
      });
      await description.fill("仅供用户查看的说明");
      await description.press("Enter");
      const otherDescription = node(f.filled).getByRole("textbox", {
        name: "主体描述",
        exact: true,
      });
      await otherDescription.fill("Cancelled annotation");
      await hoverSummary();
      await otherDescription.press("Escape");
      assert.equal(await summaryPanel.isVisible(), false);
      assert.equal(await otherDescription.inputValue(), "原说明");
      await otherDescription.fill("更新后的素材说明");
      await otherDescription.press("Enter");
      assert.equal(
        await page.getByRole("button", { name: "编辑主体", exact: true }).count(),
        0,
      );
      await node(f.filled).locator(".cw-domain-card-preview").click();
      const toolbar = page.getByRole("toolbar", {
        name: "节点操作",
        exact: true,
      });
      await toolbar.waitFor();
      await summary.focus();
      await summaryPanel.waitFor();
      await page.keyboard.press("Escape");
      assert.equal(await summaryPanel.isVisible(), false);
      assert.equal(
        await summary.evaluate((el) => document.activeElement === el),
        true,
      );
      assert.equal(
        await node(f.filled).evaluate((el) => el.classList.contains("selected")),
        true,
      );
      assert.equal(
        await toolbar
          .getByRole("button", { name: "编辑主体", exact: true })
          .count(),
        0,
      );
      await node(f.filled)
        .locator(".cw-domain-card-preview")
        .click({ button: "right" });
      assert.equal(
        await page
          .getByRole("menuitem", { name: "打开编辑器", exact: true })
          .count(),
        0,
      );
      await page.keyboard.press("Escape");
      assert.equal(
        await page
          .getByRole("button", { name: "重命名主体", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await node(f.blank).locator(".cw-subject-empty > header").count(),
        0,
      );
      await node(f.locked).locator(".cw-node-title").dblclick();
      assert.equal(
        await node(f.locked)
          .getByRole("textbox", { name: "节点名称", exact: true })
          .count(),
        0,
      );
      assert.equal(
        await node(f.locked)
          .getByRole("textbox", { name: "主体描述", exact: true })
          .isEditable(),
        false,
      );
      await node(f.blank)
        .getByRole("button", { name: "导入主体", exact: true })
        .click();
      const subjectPicker = page.getByRole("dialog", {
        name: "导入主体",
        exact: true,
      });
      await subjectPicker.waitFor();
      assert.equal(
        await subjectPicker
          .getByRole("tab", { name: "主体", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      await subjectPicker
        .getByRole("button", { name: "关闭主体导入", exact: true })
        .click();
      await page
        .getByRole("toolbar", { name: "画布创作工具", exact: true })
        .getByRole("button", { name: "资产库", exact: true })
        .click();
      const library = page.getByRole("dialog", { name: "资产库", exact: true });
      await library.waitFor();
      assert.equal(
        await library
          .getByRole("tab", { name: "资产", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      await library
        .getByRole("button", { name: "关闭资产库", exact: true })
        .click();
      await page
        .getByRole("toolbar", { name: "画布创作工具", exact: true })
        .getByRole("button", { name: "资产库", exact: true })
        .click();
      await library.waitFor();
      assert.equal(
        await library
          .getByRole("tab", { name: "资产", exact: true })
          .getAttribute("aria-selected"),
        "true",
      );
      await library
        .getByRole("button", { name: "关闭资产库", exact: true })
        .click();
      const choosing = page.waitForEvent("filechooser");
      await node(f.blank)
        .getByRole("button", { name: "本地添加", exact: true })
        .click();
      await (await choosing).setFiles([]);
      assert.equal(await page.getByRole("dialog").count(), 0);
      const read = async () => {
        const response = await page.request.get(
          base + "/api/" + ("creation/projects/" + f.id),
          { headers: { "X-OpenDirector-Request": "1" } },
        );
        assert.equal(response.status(), 200);
        return response.json();
      };
      let saved;
      for (let attempt = 0; attempt < 100; attempt++) {
        saved = await read();
        const current = saved.canvasItems.find((n) => n.id === f.blank);
        const data = saved.editorDocuments.find(
          (d) => d.id === current.binding.objectRef.id,
        ).data;
        if (
          current.title === "新的主体名称" &&
          data.description === "仅供用户查看的说明"
        )
          break;
        await page.waitForTimeout(100);
        if (attempt === 99) throw new Error("Subject edits did not persist");
      }
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      assert.equal(saved.canvasItems.find((item) => item.id === f.locked).locked, true);
      assert.equal(
        await node(f.blank).locator(".cw-node-title").innerText(),
        "新的主体名称",
      );
      assert.equal(
        await node(f.blank)
          .getByRole("textbox", { name: "主体描述", exact: true })
          .inputValue(),
        "仅供用户查看的说明",
      );
      assert.equal(
        await node(f.filled)
          .getByRole("textbox", { name: "主体描述", exact: true })
          .inputValue(),
        "更新后的素材说明",
      );
      assert.equal(
        await page.getByRole("button", { name: "编辑主体", exact: true }).count(),
        0,
      );
      const limits = await page.evaluate(async () => {
        const layout = await import("/src/features/library/subjectLayout.ts");
        return {
          base: layout.SUBJECT_BASE_HEIGHT,
          max: layout.SUBJECT_MAX_HEIGHT,
          textMax: layout.SUBJECT_DESCRIPTION_MAX_HEIGHT,
        };
      });
      const dimensions = (id) =>
        node(id).evaluate((element) => {
          const text = element.querySelector(".cw-subject-description");
          return {
            width: element.offsetWidth,
            height: element.offsetHeight,
            textHeight: text.offsetHeight,
            scrollHeight: text.scrollHeight,
            overflow: getComputedStyle(text).overflowY,
          };
        });
      for (const [id, original] of [
        [f.blank, "仅供用户查看的说明"],
        [f.filled, "更新后的素材说明"],
      ]) {
        const input = node(id).getByRole("textbox", {
          name: "主体描述",
          exact: true,
        });
        const before = await dimensions(id);
        assert.equal(before.height, limits.base);
        await input.fill("说明一\n说明二\n说明三");
        await input.press("Enter");
        await page.waitForFunction(
          ({ id, base, max }) => {
            const height = document.querySelector(
              `.react-flow__node[data-id="${id}"]`,
            ).offsetHeight;
            return height > base && height < max;
          },
          { id, base: limits.base, max: limits.max },
        );
        const grown = await dimensions(id);
        assert.equal(grown.width, before.width);
        await input.fill(
          Array(60).fill("主体描述，达到上限后在内部滚动").join("\n"),
        );
        await input.press("Enter");
        await page.waitForFunction(
          ({ id, max }) =>
            document.querySelector(`.react-flow__node[data-id="${id}"]`)
              .offsetHeight === max,
          { id, max: limits.max },
        );
        const capped = await dimensions(id);
        assert.equal(capped.width, before.width);
        assert.equal(capped.textHeight, limits.textMax);
        assert.ok(capped.scrollHeight > capped.textHeight);
        assert.equal(capped.overflow, "auto");
        await page.getByRole("button", { name: "缩放选项", exact: true }).click();
        await page
          .getByRole("spinbutton", { name: "缩放百分比", exact: true })
          .fill("50");
        await page.keyboard.press("Escape");
        assert.deepEqual(await dimensions(id), capped);
        await input.fill(original);
        await input.press("Enter");
        await page.waitForFunction(
          ({ id, base }) =>
            document.querySelector(`.react-flow__node[data-id="${id}"]`)
              .offsetHeight === base,
          { id, base: limits.base },
        );
        assert.equal((await dimensions(id)).overflow, "hidden");
      }
      const locked = node(f.locked);
      await locked.locator(".cw-node-title").click({ button: "right" });
      await page.getByRole("menuitem", { name: "解锁", exact: true }).click();
      await locked.locator(".cw-node-locked").waitFor({ state: "detached" });
      for (let attempt = 0; attempt < 100; attempt++) {
        const snapshot = await read();
        if (snapshot.canvasItems.find((item) => item.id === f.locked)?.locked === false)
          break;
        if (attempt === 99) throw new Error("Explicit unlock did not persist");
        await page.waitForTimeout(100);
      }
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const unlocked = node(f.locked).getByRole("textbox", {
        name: "主体描述",
        exact: true,
      });
      await unlocked.fill("解锁后可以编辑");
      await unlocked.press("Enter");
      assert.equal(await unlocked.inputValue(), "解锁后可以编辑");
      rows.push({
        mode: "unified",
        checks: [
          "heading rename",
          "description auto height and shrink",
          "description height cap and scroll",
          "fixed canvas width and zoom-independent size",
          "rename cancel",
          "inline annotation save/cancel",
          "hovered summary preserves editor Escape",
          "focused summary Escape preserves selection",
          "no subject editor entry",
          "first-open lock, explicit unlock and reload",
          "import opens library subjects tab",
          "ordinary library keeps assets default",
          "direct local upload",
          "reopen",
        ],
      });
      console.log(JSON.stringify(rows.at(-1)));
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({ passed: true, modes: rows.length, pageErrors: errors }),
    );
  } catch (error) {
    await page.screenshot({ path: "/tmp/opendirector-subject-edit-failure.png" });
    throw error;
  } finally {
    await browser.close();
  }
});

test("creation_asset_list", async () => {
  /** Isolated API fixture; delayed list pages exercise progressive loading. */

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
  const video = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=96x64:r=5",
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
  const audio = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "sine=frequency=440:sample_rate=16000",
    "-t",
    "1",
    "-f",
    "wav",
    "pipe:1",
  ]).toString("base64");
  let releasePage;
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
    await page.goto(base);
    const projectId = await page.evaluate(
      async ({ video, audio }) => {
        const { createDocument, createNode } =
          await import("/src/features/providers/model.ts");
        const { importWorkspaceDocument } =
          await import("/src/backend/workspace.ts");
        const { releaseBackendProject } =
          await import("/src/backend/projects.ts");
        const saved = await importWorkspaceDocument({
          ...createDocument("Asset listing " + crypto.randomUUID().slice(0, 8)),
          nodes: [
            createNode(
              "image",
              { x: 100, y: 100 },
              {
                title: "Original image.png",
                mediaRole: "asset",
                src: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNsYGhgIAUwkaR6VMOohiGlAQBCPQEgiSD+iQAAAABJRU5ErkJggg==",
              },
            ),
            createNode(
              "video",
              { x: 500, y: 100 },
              {
                title: "画布视频",
                mediaRole: "asset",
                src: "data:video/mp4;base64," + video,
                media: { width: 96, height: 64, durationSeconds: 1 },
              },
            ),
            createNode(
              "audio",
              { x: 100, y: 500 },
              {
                title: "画布音频",
                mediaRole: "asset",
                src: "data:audio/wav;base64," + audio,
                media: { durationSeconds: 1 },
              },
            ),
          ],
        });
        const { creationClient, objectVersion, assetReference } =
          await import("/src/backend/creationClient.ts");
        const client = creationClient(saved.id);
        const item = client.snapshot.canvasItems[0];
        await client.command(
          "canvas.update",
          { itemId: item.id, title: "画布图片" },
          [objectVersion("canvas_item", item)],
        );
        const asset = client.snapshot.assets.find(
          (asset) => asset.id === item.binding.objectRef.assetId,
        );
        const subjectId = crypto.randomUUID(),
          timelineId = crypto.randomUUID();
        await client.command("creation.batch", {
          operations: [
            {
              type: "editor.create",
              payload: {
                document: {
                  id: subjectId,
                  projectId: saved.id,
                  kind: "subject",
                  data: { main: assetReference(asset) },
                },
              },
            },
            {
              type: "canvas.show",
              payload: {
                item: {
                  id: crypto.randomUUID(),
                  projectId: saved.id,
                  kind: "subject",
                  title: "主体_霜烟",
                  binding: {
                    role: "editor",
                    objectRef: { id: subjectId, kind: "subject" },
                  },
                },
              },
            },
            {
              type: "editor.create",
              payload: {
                document: {
                  id: timelineId,
                  projectId: saved.id,
                  kind: "timeline",
                  data: {
                    fps: 30,
                    width: 1920,
                    height: 1080,
                    tracks: [
                      {
                        id: "visual",
                        kind: "visual",
                        title: "Visual",
                        clips: [
                          {
                            id: "clip",
                            inPoint: 0,
                            outPoint: 2,
                            resource: {
                              asset: assetReference(asset),
                              title: "Image",
                            },
                          },
                        ],
                      },
                    ],
                  },
                },
              },
            },
            {
              type: "canvas.show",
              payload: {
                item: {
                  id: crypto.randomUUID(),
                  projectId: saved.id,
                  kind: "timeline",
                  title: "时间线_场景",
                  binding: {
                    role: "editor",
                    objectRef: { id: timelineId, kind: "timeline" },
                  },
                },
              },
            },
          ],
        });
        client.close();
        await releaseBackendProject();
        return saved.id;
      },
      { video, audio },
    );
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    // Only listing responses are simulated; project save and open use the API.
    const rows = Array.from({ length: 201 }, (_, index) => ({
      asset: {
        id: crypto.randomUUID(),
        name: `Asset ${index}`,
        kind: "text",
        metadata: { size: 0, mimeType: "text/plain" },
      },
      usage: { used: false, reasons: [], hiddenItemIds: [] },
      owners: [],
      specId: null,
      createdOrder: index,
      categories: ["text"],
    }));
    let cursorMismatch = false;
    const queries = [];
    const secondPage = new Promise((resolve) => (releasePage = resolve));
    await page.route(
      `**/creation/projects/${projectId}/asset-list?*`,
      async (route) => {
        const params = new URL(route.request().url()).searchParams;
        queries.push(params.toString());
        const offset = Number(params.get("offset"));
        if (offset && !cursorMismatch) await secondPage;
        await route.fulfill({
          json: {
            items: rows.slice(offset, offset + 200),
            total: rows.length,
            eventCursor: cursorMismatch && offset ? 2 : 1,
            counts: {
              all: rows.length,
              text: rows.length,
              image: 0,
              video: 0,
              audio: 0,
              subject: 0,
              timeline: 0,
            },
          },
        });
      },
    );
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "资产列表", exact: true });
    await dialog.getByRole("checkbox").first().waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 200);
    await dialog.getByRole("status").filter({ hasText: "200/201" }).waitFor();
    const layout = await dialog.boundingBox();
    const canvas = await page.locator(".cw-canvas-region").boundingBox();
    const rightGap = canvas.x + canvas.width - (layout.x + layout.width);
    assert.ok(
      rightGap >= 0 && rightGap <= 32 && layout.y >= canvas.y && layout.y - canvas.y < 100,
      "Asset list must float in the upper right of the canvas",
    );
    assert.equal(
      await page
        .locator("body")
        .evaluate(() => document.querySelectorAll(":modal").length),
      0,
    );
    const scrolling = await dialog
      .locator(".cw-creation-asset-rows")
      .evaluate((el) => ({ height: el.clientHeight, content: el.scrollHeight }));
    assert.ok(
      scrolling.content > scrolling.height,
      "Long lists must scroll within the floating panel",
    );
    assert.equal(await dialog.getByRole("tab").count(), 7);
    assert.equal(
      await dialog.getByRole("button", { name: /下一页|上一页/ }).count(),
      0,
    );
    releasePage();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Asset 200", exact: true })
      .waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 201);
    await dialog.press("Escape");
    assert.equal(await dialog.count(), 0);
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Asset 200", exact: true })
      .waitFor();
    await page.mouse.click(canvas.x + 120, canvas.y + canvas.height - 120);
    assert.equal(await dialog.count(), 0);
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Asset 200", exact: true })
      .waitFor();
    const search = dialog.getByRole("textbox", { name: "查找资产" });
    const count = queries.length;
    await search.pressSequentially("Asset 200", { delay: 20 });
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-creation-asset-row").length === 1,
    );
    await dialog.getByRole("tab", { name: "文本 1", exact: true }).click();
    await search.fill("");
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-creation-asset-row").length === 201,
    );
    // Search and type filters narrow the loaded list without asking the server.
    assert.deepEqual(queries.slice(count), []);
    await dialog.getByRole("tab", { name: "全部 201", exact: true }).click();
    // Pages from different project revisions must never form a usable list,
    // even after the list has read every page again.
    cursorMismatch = true;
    await dialog.getByRole("button", { name: "关闭资产列表" }).click();
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog
      .getByRole("alert")
      .filter({ hasText: "资产列表已变化" })
      .waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 0);
    cursorMismatch = false;
    await dialog.getByRole("button", { name: "重新读取资产列表" }).click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Asset 200", exact: true })
      .waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 201);
    await dialog.getByRole("button", { name: "关闭资产列表" }).click();
    await page.unroute(`**/creation/projects/${projectId}/asset-list?*`);
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    // Media added while the list is open appears without reopening it.
    await page.evaluate(async (projectId) => {
      const { creationClient } = await import("/src/backend/creationClient.ts");
      await creationClient(projectId).command("asset.writeText", {
        name: "Actual asset.md",
        text: "Asset list integration check",
      });
    }, projectId);
    await dialog
      .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
      .waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 4);
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    assert.equal(
      await dialog
        .locator(
          ".cw-creation-asset-open > span:not(.cw-creation-asset-thumbnail)",
        )
        .filter({ hasText: "Original image.png" })
        .count(),
      0,
    );
    await page.waitForFunction(() =>
      [...document.querySelectorAll(".cw-creation-asset-thumbnail img")].some(
        (image) => image.complete && image.naturalWidth > 0,
      ),
    );
    assert.equal(
      await dialog.getByRole("button", { name: /^永久删除：/ }).count(),
      0,
    );
    assert.equal(
      await dialog.getByRole("button", { name: /^删除所选/ }).count(),
      0,
    );
    await dialog.getByRole("tab", { name: "图片 1", exact: true }).click();
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-creation-asset-row").length === 1,
    );
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    assert.equal(
      await dialog.getByRole("tab", { name: "全部 6", exact: true }).count(),
      1,
    );
    await dialog.getByRole("tab", { name: "主体 1", exact: true }).click();
    const subject = dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "主体_霜烟" });
    await subject.waitFor();
    assert.equal(await dialog.getByRole("checkbox").count(), 0);
    await subject.hover();
    const subjectPreview = page.getByRole("tooltip", {
      name: "主体_霜烟预览",
      exact: true,
    });
    await subjectPreview.locator("img").waitFor();
    assert.ok(
      (await subjectPreview.boundingBox()).x < (await dialog.boundingBox()).x,
    );
    if (process.env.ASSET_LIST_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.ASSET_LIST_SCREENSHOT_DIR}/subject-list-hover.png`,
      });
    await dialog.getByRole("tab", { name: "时间线 1", exact: true }).click();
    await dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "时间线_场景" })
      .hover();
    await page
      .getByRole("tooltip", { name: "时间线_场景预览", exact: true })
      .locator("img")
      .waitFor();
    await dialog.getByRole("tab", { name: "视频 1", exact: true }).click();
    await dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "画布视频" })
      .hover();
    await page
      .getByRole("tooltip", { name: "画布视频预览", exact: true })
      .locator("video")
      .waitFor();
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-creation-asset-preview video")?.videoWidth >
        0,
    );

    await dialog.getByRole("tab", { name: "音频 1", exact: true }).click();
    await dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "画布音频" })
      .hover();
    await page
      .getByRole("tooltip", { name: "画布音频预览", exact: true })
      .getByText(/KB/)
      .waitFor();
    await dialog.getByRole("tab", { name: "文本 1", exact: true }).click();
    await dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "Actual asset.md" })
      .hover();
    await page
      .getByRole("tooltip", { name: "Actual asset.md预览", exact: true })
      .getByText("Asset list integration check")
      .waitFor();
    await dialog.getByRole("tab", { name: "全部 6", exact: true }).click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
      .waitFor();
    const visibility = dialog.getByRole("combobox", { name: "资产显示状态" });
    assert.deepEqual(await visibility.locator("option").allTextContents(), [
      "全部",
      "已显示",
      "未显示",
    ]);
    const assetLabels = [
      "未在画布中显示·点击添加节点",
      "已在画布中显示·点击定位节点",
      "已在画布中显示·点击定位节点",
      "已在画布中显示·点击定位节点",
    ];
    const readAssetLabels = () =>
      dialog.locator(".cw-creation-asset-row").evaluateAll((rows) =>
        rows.flatMap((row) => {
          if (!row.querySelector("input")) return [];
          const label = row.querySelector(".cw-creation-asset-open small");
          return label ? [label.textContent] : [];
        }),
      );
    let labels = [];
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      labels = await readAssetLabels();
      if (JSON.stringify(labels) === JSON.stringify(assetLabels)) break;
      await page.waitForTimeout(50);
    }
    assert.deepEqual(labels, assetLabels);
    await visibility.selectOption("visible");
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-creation-asset-row").length === 5,
    );
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    assert.equal(
      await dialog
        .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
        .count(),
      0,
    );
    await visibility.selectOption("hidden");
    await dialog
      .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
      .waitFor();
    assert.equal(
      await dialog
        .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
        .count(),
      0,
    );
    await visibility.selectOption("all");
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    for (const theme of ["dark", "light"]) {
      await page.evaluate(
        (theme) => (document.documentElement.dataset.theme = theme),
        theme,
      );
      const palette = await visibility
        .locator("option")
        .first()
        .evaluate((el) => ({
          background: getComputedStyle(el).backgroundColor,
          color: getComputedStyle(el).color,
          scheme: getComputedStyle(el.parentElement).colorScheme,
        }));
      assert.equal(palette.scheme, theme);
      const active = dialog.getByRole("tab", { selected: true });
      assert.equal(
        await active.evaluate((el) => getComputedStyle(el).borderBottomWidth),
        "2px",
      );
      assert.equal(
        await active.evaluate((el) => getComputedStyle(el).backgroundColor),
        "rgba(0, 0, 0, 0)",
      );
      assert.equal(
        palette.background,
        theme === "dark" ? "rgb(53, 48, 61)" : "rgb(227, 238, 255)",
      );
      assert.equal(
        palette.color,
        theme === "dark" ? "rgb(245, 237, 255)" : "rgb(36, 86, 185)",
      );
      if (process.env.ASSET_LIST_SCREENSHOT_DIR) {
        await page.waitForTimeout(350);
        await dialog.screenshot({
          path: `${process.env.ASSET_LIST_SCREENSHOT_DIR}/asset-list-${theme}.png`,
        });
      }
    }
    await dialog.getByRole("textbox", { name: "查找资产" }).fill("画布图片");
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-creation-asset-row").length === 1,
    );
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    await dialog.getByRole("textbox", { name: "查找资产" }).fill("");
    await dialog
      .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
      .waitFor();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
      .check();
    await dialog
      .getByRole("button", { name: "删除所选（1）", exact: true })
      .click();
    await dialog
      .getByRole("button", { name: "确认永久删除", exact: true })
      .click();
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .waitFor();
    assert.equal(
      await dialog
        .getByRole("checkbox", { name: "选择资产：Actual asset.md", exact: true })
        .count(),
      0,
    );
    await dialog
      .getByRole("checkbox", { name: "选择资产：画布图片", exact: true })
      .check();
    await dialog
      .getByRole("button", { name: "删除所选（1）", exact: true })
      .click();
    await dialog.getByText("画布中显示的节点", { exact: false }).waitFor();
    assert.equal(
      await dialog
        .getByRole("button", { name: "确认永久删除", exact: true })
        .count(),
      0,
    );
    await dialog
      .getByRole("button", { name: "关闭资产列表", exact: true })
      .click();
    const hideNode = (title) => page.evaluate(async ({ projectId, title }) => {
      const { creationClient, objectVersion } =
        await import("/src/backend/creationClient.ts");
      const client = creationClient(projectId);
      await client.refresh();
      const item = client.snapshot.canvasItems.find(
        (item) => item.title === title,
      );
      await client.command("canvas.hide", { itemId: item.id }, [
        objectVersion("canvas_item", item),
      ]);
      return item.id;
    }, { projectId, title });
    const subjectId = await hideNode("主体_霜烟");
    await page.waitForFunction(
      (id) => !document.querySelector(`.react-flow__node[data-id="${id}"]`),
      subjectId,
    );
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog.getByRole("tab", { name: "主体 1", exact: true }).click();
    const restore = dialog
      .locator(".cw-creation-asset-open")
      .filter({ hasText: "主体_霜烟" });
    await restore.getByText("已从画布中删除·点击恢复节点", { exact: true }).waitFor();
    assert.equal(await restore.locator(".is-removed").textContent(), "主体_霜烟");
    await restore.click();
    await page
      .locator(`.react-flow__node[data-id="${subjectId}"].selected`)
      .waitFor();
    assert.equal(await dialog.count(), 0);
    const savedSubject = await page.evaluate(async (projectId) => {
      const { request } = await import("/src/backend/api.ts");
      const snapshot = await request(`/creation/projects/${projectId}`);
      return snapshot.canvasItems.filter((item) => item.title === "主体_霜烟");
    }, projectId);
    assert.equal(savedSubject.length, 1);
    assert.equal(savedSubject[0].id, subjectId);
    assert.equal(savedSubject[0].visible, true);
    // An open list ignores project changes it is not computed from, and changes
    // arriving one after another read it at most once per refresh gap.
    const listReads = [];
    const countRead = (request) => {
      if (request.url().includes(`/creation/projects/${projectId}/asset-list?`))
        listReads.push(request.url());
    };
    page.on("request", countRead);
    const writeText = (name) =>
      page.evaluate(
        async ({ projectId, name }) => {
          const { creationClient } =
            await import("/src/backend/creationClient.ts");
          await creationClient(projectId).command("asset.writeText", {
            name,
            text: name,
          });
        },
        { projectId, name },
      );
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await dialog.getByRole("checkbox").first().waitFor();
    await dialog
      .getByRole("status")
      .filter({ hasText: "正在读取资产列表" })
      .waitFor({ state: "detached" });
    listReads.length = 0;
    const moved = await page.evaluate(async (projectId) => {
      const { creationClient, objectVersion } =
        await import("/src/backend/creationClient.ts");
      const client = creationClient(projectId);
      const before = client.snapshot.eventCursor;
      for (let step = 0; step < 5; step += 1) {
        const item = client.snapshot.canvasItems[0];
        await client.command(
          "canvas.move",
          {
            items: [
              {
                itemId: item.id,
                position: { x: item.position.x + 10, y: item.position.y },
              },
            ],
          },
          [objectVersion("canvas_item", item)],
        );
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      return client.snapshot.eventCursor - before;
    }, projectId);
    assert.ok(moved >= 5, "Moves must produce project events");
    await page.waitForTimeout(2500);
    assert.deepEqual(listReads, [], "Moving nodes must not reread the list");
    // Eight writes 300 ms apart, as an agent adding media one at a time.
    const burstStarted = Date.now();
    for (let n = 1; n <= 8; n += 1) {
      await writeText(`Burst ${n}.md`);
      await page.waitForTimeout(300);
    }
    await dialog
      .getByRole("checkbox", { name: "选择资产：Burst 8.md", exact: true })
      .waitFor();
    await page.waitForTimeout(2500);
    const burstReads = listReads.length,
      burstSeconds = (Date.now() - burstStarted) / 1000;
    assert.ok(
      burstReads <= Math.ceil(burstSeconds / 2) + 1,
      `${burstReads} list reads in ${burstSeconds}s`,
    );
    // A failed background refresh keeps the rows and says they may be old;
    // the next change refreshes the list again.
    const withStaleList = async (change) => {
      const url = `**/creation/projects/${projectId}/asset-list?*`;
      await page.route(url, (route) =>
        route.fulfill({ status: 503, json: { detail: "unavailable" } }),
      );
      try {
        await change();
        await dialog
          .getByRole("status")
          .filter({ hasText: "资产列表可能已过期" })
          .waitFor();
      } finally {
        await page.unroute(url);
      }
    };
    await withStaleList(() => writeText("Offline 1.md"));
    assert.equal(await dialog.getByRole("alert").count(), 0);
    assert.equal(
      await dialog
        .getByRole("checkbox", { name: "选择资产：Burst 8.md", exact: true })
        .count(),
      1,
    );
    await writeText("Offline 2.md");
    await dialog
      .getByRole("checkbox", { name: "选择资产：Offline 2.md", exact: true })
      .waitFor();
    await dialog
      .getByRole("checkbox", { name: "选择资产：Offline 1.md", exact: true })
      .waitFor();
    assert.equal(
      await dialog
        .getByRole("status")
        .filter({ hasText: "资产列表可能已过期" })
        .count(),
      0,
    );
    page.off("request", countRead);
    await dialog
      .getByRole("button", { name: "关闭资产列表", exact: true })
      .click();
    const [originalId, copyId] = await page.evaluate(async (projectId) => {
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const client = creationClient(projectId);
      const original = client.snapshot.canvasItems.find(
        (item) => item.title === "画布图片",
      );
      const id = crypto.randomUUID();
      await client.command("canvas.show", {
        item: {
          id,
          projectId,
          kind: "image",
          title: "雨夜远景",
          binding: original.binding,
        },
      });
      return [original.id, id];
    }, projectId);
    const locate = async (query, title, target, removed = false) => {
      await page.getByRole("button", { name: "资产列表", exact: true }).click();
      await search.fill(query);
      const result = dialog.locator(".cw-creation-asset-open");
      await page.waitForFunction(
        () => document.querySelectorAll(".cw-creation-asset-open").length === 1,
      );
      assert.equal(
        await result.getByText(title, { exact: true }).count(),
        1,
        query,
      );
      assert.equal(await result.locator(".is-removed").count(), Number(removed));
      await result.click();
      await dialog.waitFor({ state: "hidden" });
      await page.locator(`.react-flow__node[data-id="${target}"].selected`).waitFor();
    };
    await locate("雨夜远景", "雨夜远景", copyId);
    await locate("远景", "雨夜远景", copyId);
    await locate("画布图片", "画布图片", originalId);
    await locate("Original image.png", "画布图片", originalId);
    await hideNode("雨夜远景");
    const copy = page.locator(`.react-flow__node[data-id="${copyId}"]`);
    await page.getByRole("button", { name: "资产列表", exact: true }).click();
    await search.fill("雨夜远景");
    const result = dialog.locator(".cw-creation-asset-open");
    for (const filter of ["all", "hidden", "visible"]) {
      await visibility.selectOption(filter);
      const response = await page.request.get(
        `${base}/api/creation/projects/${projectId}/asset-list`,
        {
          headers: { "X-OpenDirector-Request": "1" },
          params: { text: "雨夜远景", visibility: filter },
        },
      );
      assert.ok(response.ok());
      const { items } = await response.json();
      assert.equal(items.length, filter === "hidden" ? 0 : 1);
      if (items.length) {
        const match = items[0].owners.find((owner) => owner.title === "雨夜远景");
        assert.equal(match.itemId, copyId);
        assert.equal(match.visible, false);
        await result.getByText("雨夜远景", { exact: true }).waitFor();
        await result
          .getByText("已从画布中删除·点击恢复节点", { exact: true })
          .waitFor();
      } else {
        await dialog.getByText("未找到匹配的资产", { exact: true }).waitFor();
      }
      assert.equal(await result.count(), items.length, filter);
      assert.equal(await copy.count(), 0);
    }
    await withStaleList(() =>
      page.evaluate(async ({ projectId, copyId }) => {
        const { creationClient, objectVersion } =
          await import("/src/backend/creationClient.ts");
        const client = creationClient(projectId);
        const item = client.snapshot.canvasItems.find((item) => item.id === copyId);
        await client.command(
          "canvas.update",
          { itemId: copyId, title: "山谷远景" },
          [objectVersion("canvas_item", item)],
        );
      }, { projectId, copyId }),
    );
    await result.click();
    await dialog.getByRole("alert").filter({ hasText: "节点已变化" }).waitFor();
    await dialog.getByText("未找到匹配的资产", { exact: true }).waitFor();
    assert.equal(await copy.count(), 0);
    await search.fill("山谷远景");
    await result.getByText("山谷远景", { exact: true }).waitFor();
    await result.click();
    await dialog.waitFor({ state: "hidden" });
    await page.locator(`.react-flow__node[data-id="${copyId}"].selected`).waitFor();
    await hideNode("山谷远景");
    await hideNode("画布图片");
    await locate("远景", "山谷远景", copyId, true);
    assert.equal(await page.locator(`.react-flow__node[data-id="${originalId}"]`).count(), 0);
    await locate("画布图片", "画布图片", originalId, true);
    await locate("山谷远景", "山谷远景", copyId);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        firstPageBeforeCompletion: true,
        searchWithoutRequests: true,
        cursorConflictDiscarded: true,
        retry: true,
        realAssetQuery: true,
        nodeTitleAndThumbnail: true,
        visibilityFiltering: true,
        themedDropdown: true,
        floatingScrollablePanel: true,
        sixTypeCategories: true,
        escapeAndOutsideDismissal: true,
        subjectAndTimelineNames: true,
        allTypeHoverPreviews: true,
        hiddenSubjectRestoredAndLocated: true,
        sharedAssetOwnerRestoredAndLocated: true,
        sharedAssetFiltersMatchApi: true,
        staleTitleDoesNotRestoreCopy: true,
        selectedDeletionOnly: true,
        visibleAssetProtected: true,
        layoutChangesIgnored: true,
        burstListReads: burstReads,
        burstSeconds,
        failedRefreshKeepsRows: true,
        errors,
      }),
    );
  } finally {
    releasePage?.();
    await browser.close();
  }
});
