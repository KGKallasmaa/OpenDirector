import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { collapseCanvasAssistant } from "../canvas_creation.mjs";

test("canvas_reference_sources", async () => {
  /** Isolated fixture + Vite only: @ must select the actual visible source identity. */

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
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNsYGhgIAUwkaR6VMOohiGlAQBCPQEgiSD+iQAAAABJRU5ErkJggg==";
  try {
    {
      const unified = true;
      const page = await browser.newPage({
        locale: "zh-CN",
        viewport: { width: 1600, height: 1000 },
      });
      // Skip the first-run model setup welcome; it covers the canvas.
      await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
      page.setDefaultTimeout(15000);
      const errors = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("response", async (response) => {
        if (response.status() >= 400 && response.url().includes("/commands"))
          console.error(await response.text());
      });
      const health = await (
        await page.request.get(base + "/api/creation-test-health", {
          headers: { "X-OpenDirector-Request": "1" },
        })
      ).json();
      assert.equal(
        health.isolated,
        true,
        "Never use real projects or model endpoints",
      );
      const bootstrap = (url) =>
        url.origin === new URL(base).origin && url.pathname === "/";
      await page.route(bootstrap, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
      await page.goto(base + "/");
      const fixture = await page.evaluate(
        async ({ video, png, unified }) => {
          const { request, json } = await import("/src/backend/api.ts");
          const { createDocument, createNode } =
            await import("/src/features/providers/model.ts");
          const { importWorkspaceDocument } =
            await import("/src/backend/workspace.ts");
          const { releaseBackendProject } =
            await import("/src/backend/projects.ts");
          const { creationClient, objectVersion } =
            await import("/src/backend/creationClient.ts");
          const { prepareReferences } =
            await import("/src/backend/generation.ts");
          const { uploadReferenceFile } =
            await import("/src/backend/referenceUploads.ts");
          const models = await request("/model-configs");
          const config =
            models.find((m) => m.modelId === "FastH3-Omni-fixture") ??
            (await request(
              "/model-configs",
              json("POST", {
                kind: "video",
                modelId: "FastH3-Omni-fixture",
                url: "http://127.0.0.1:12345/v1",
                apiKey: "",
                connectionType: "self_hosted",
                protocol: "vllm_omni",
                authMode: "none",
                videoAdapter: "fasth3",
              }),
            ));
          const src = "data:video/mp4;base64," + video;
          const source = createNode(
            "video",
            { x: 130, y: 150 },
            {
              title: "原版_时长裁剪.mp4",
              src,
              mediaRole: "asset",
              media: { width: 96, height: 64, durationSeconds: 1 },
            },
          );
          source.width = 200;
          source.height = 140;
          const images = [0, 1].map((index) => ({
            ...createNode(
              "image",
              { x: 380 + index * 220, y: 150 },
              {
                title: "女王.jpg.jpg",
                src: png,
                mediaRole: "asset",
                media: { width: 16, height: 16 },
              },
            ),
            width: 160,
            height: 160,
          }));
          const hidden = { ...structuredClone(source), id: crypto.randomUUID() };
          const target = createNode(
            "video",
            { x: 850, y: 150 },
            {
              title: "当前生成节点",
              prompt: "保留原镜头，只替换人物。",
              settings: {
                mode: "video",
                model: config.modelId,
                modelConfigId: config.id,
                aspectRatio: "16:9",
                durationSeconds: 5,
                resolution: "480P",
                videoMode: "reference",
                prompt: "",
                count: 1,
              },
            },
          );
          target.width = 240;
          target.height = 160;
          const saved = await importWorkspaceDocument({
            ...createDocument(
              "Canvas reference " + crypto.randomUUID().slice(0, 8),
            ),
            nodes: [source, ...images, target, ...[hidden]],
            hiddenNodes: [],
            edges: [],
          });
          {
            const client = creationClient(saved.id);
            const item = client.snapshot.canvasItems.find(
              (item) => item.id === hidden.id,
            );
            await client.command("canvas.hide", { itemId: item.id }, [
              objectVersion("canvas_item", item),
            ]);
          }
          await uploadReferenceFile(
            saved.id,
            new File(["orphan inventory"], "未上画布.md", {
              type: "text/markdown",
            }),
            new AbortController().signal,
            async () => {
              throw new Error("Unexpected reuse");
            },
          );
          await releaseBackendProject();
          return {
            id: saved.id,
            source: source.id,
            hidden: hidden.id,
            images: images.map((image) => image.id),
            target: target.id,
          };
        },
        { video, png, unified },
      );
      await page.unroute(bootstrap);
      const url = `${base}/ai-tool/ai-canvas/${fixture.id}${""}`;
      await page.goto(url);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const target = page.locator(
        `.react-flow__node[data-id="${fixture.target}"]`,
      );
      await target.click();
      const editor = page.getByRole("textbox", {
        name: "生成提示词",
        exact: true,
      });
      const picker = page.getByRole("dialog", {
        name: "引用项目资产",
        exact: true,
      });
      await editor.fill("严格参考 @");
      await picker.waitFor();
      await picker.getByRole("option").first().waitFor();
      assert.equal(await picker.getByRole("option").count(), 3);
      assert.equal(
        await picker
          .getByRole("option", {
            name: "女王.jpg 图片 · 画布素材",
            exact: true,
          })
          .count(),
        2,
        "Independent identical-byte sources must stay distinct",
      );
      const option = picker.getByRole("option", {
        name: "原版_时长裁剪.mp4 视频 · 画布素材",
        exact: true,
      });
      assert.equal(
        await option.count(),
        1,
        "No hidden mirrors or inventory-only files",
      );
      await option.click();
      await picker.waitFor({ state: "hidden" });
      const ref = editor.locator("[data-reference]");
      await ref.waitFor();
      assert.equal(
        JSON.parse(await ref.getAttribute("data-reference")).nodeId,
        fixture.source,
      );
      await page.locator(".react-flow__edge").first().waitFor();
      // The edge is optimistic. Start the next mention after the first reference
      // is stored and the picker has returned the caret to the prompt.
      await page.waitForFunction(async ({ projectId, sourceId }) => {
        if (document.activeElement?.getAttribute("aria-label") !== "生成提示词") return false;
        const response = await fetch(`/api/creation/projects/${projectId}`, {
          headers: { "X-OpenDirector-Request": "1" },
        });
        if (!response.ok) throw new Error(`Project read failed: ${response.status}`);
        const project = await response.json();
        return project.references.some((ref) => ref.active && ref.source.id === sourceId);
      }, { projectId: fixture.id, sourceId: fixture.source }, { polling: 100 });
      await editor.press("End");
      await editor.press("Enter");
      await editor.pressSequentially("@");
      await picker
        .getByRole("option", { name: "女王.jpg 图片 · 画布素材", exact: true })
        .nth(1)
        .click();
      await picker.waitFor({ state: "hidden" });
      assert.deepEqual(
        await editor
          .locator("[data-reference]")
          .evaluateAll((elements) =>
            elements.map((el) => JSON.parse(el.dataset.reference).nodeId),
          ),
        [fixture.source, fixture.images[1]],
      );
      assert.equal(await page.locator(".react-flow__edge").count(), 2);
      const metrics = await editor.evaluate((element) => {
        const style = getComputedStyle(element);
        const line = parseFloat(style.lineHeight);
        return {
          font: style.fontSize,
          railFont: getComputedStyle(document.querySelector(".cw-rail-label"))
            .fontSize,
          line,
          heights: [...element.querySelectorAll(".cw-chat-reference")].map(
            (el) => el.getBoundingClientRect().height,
          ),
          previews: [
            ...element.querySelectorAll(
              ".cw-chat-reference img, .cw-chat-reference [data-reference-icon]:not([hidden])",
            ),
          ].map((el) => el.getBoundingClientRect().height),
        };
      });
      assert.equal(metrics.font, metrics.railFont);
      assert.ok(
        [...metrics.heights, ...metrics.previews].every(
          (height) => height <= metrics.line,
        ),
        JSON.stringify(metrics),
      );
      await page.getByRole("button", { name: "展开会话框", exact: true }).click();
      assert.equal(
        await editor.evaluate((el) => getComputedStyle(el).fontSize),
        "15px",
        "the expanded video prompt uses the readable expanded font size",
      );
      await page.getByRole("button", { name: "收起会话框", exact: true }).click();
      assert.equal(
        await editor.evaluate((el) => getComputedStyle(el).fontSize),
        metrics.font,
        "collapsing restores the compact video prompt font size",
      );
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      // Check authoritative persisted relationships, then reload their UI projection.
      const persisted = await page.evaluate(
        async ({ fixture, unified }) => {
          const { request } = await import("/src/backend/api.ts");
          {
          }
          const snapshot = await request(`/creation/projects/${fixture.id}`);
          return {
            sources: snapshot.references
              .filter((ref) => ref.active)
              .map((ref) => ref.source.id),
            hidden: snapshot.canvasItems
              .filter((item) => !item.visible)
              .map((item) => item.id),
          };
        },
        { fixture, unified },
      );
      assert.deepEqual(
        persisted.sources.sort(),
        [fixture.source, fixture.images[1]].sort(),
      );
      assert.ok(
        persisted.hidden.includes(fixture.hidden),
        "Keep hidden logical sources, omit only picker choices",
      );
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await target.click();
      assert.equal(await editor.locator("[data-reference]").count(), 2);
      assert.equal(await page.locator(".react-flow__edge").count(), 2);
      // A source can appear repeatedly in the prompt; removing its thumbnail
      // removes every occurrence of this relation, without deleting the source.
      await editor.press("Control+End");
      await page
        .getByRole("button", { name: "引用素材：原版_时长裁剪.mp4", exact: true })
        .click();
      assert.equal(await editor.locator("[data-reference]").count(), 3);
      const removeVideo = page.getByRole("button", {
        name: "移除参考：原版_时长裁剪.mp4",
        exact: true,
      });
      if (process.env.REFERENCE_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.REFERENCE_SCREENSHOT_DIR}/reference-delete-${"unified"}.png`,
        });
      await removeVideo.click();
      assert.equal(await editor.locator("[data-reference]").count(), 1);
      assert.equal(await page.locator(".react-flow__edge").count(), 1);
      assert.equal(
        await page
          .locator(`.react-flow__node[data-id="${fixture.source}"]`)
          .count(),
        1,
      );
      assert.equal(
        await editor
          .locator("[data-reference]")
          .evaluate((element) => JSON.parse(element.dataset.reference).nodeId),
        fixture.images[1],
      );
      assert.equal(await removeVideo.count(), 0);
      await editor.press("Control+z");
      assert.equal(await editor.locator("[data-reference]").count(), 3);
      assert.equal(await page.locator(".react-flow__edge").count(), 2);
      await removeVideo.click();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await page.reload();
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await target.click();
      assert.equal(await editor.locator("[data-reference]").count(), 1);
      assert.equal(await page.locator(".react-flow__edge").count(), 1);
      // The same shared control removes image references with the keyboard.
      const removeImage = page.getByRole("button", {
        name: "移除参考：女王.jpg",
        exact: true,
      });
      await removeImage.focus();
      await removeImage.press("Enter");
      assert.equal(await editor.locator("[data-reference]").count(), 0);
      assert.equal(await page.locator(".react-flow__edge").count(), 0);
      assert.equal(await page.locator(".react-flow__node").count(), 4);
      assert.ok((await editor.innerText()).includes("严格参考"));
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const remaining = await page.evaluate(
        async ({ fixture, unified }) => {
          const { request } = await import("/src/backend/api.ts");
          {
            const snapshot = await request(`/creation/projects/${fixture.id}`);
            return {
              references: snapshot.references.filter((ref) => ref.active).length,
              sourceExists: snapshot.canvasItems.some(
                (item) => item.id === fixture.source && item.visible,
              ),
            };
          }
        },
        { fixture, unified },
      );
      assert.deepEqual(remaining, { references: 0, sourceExists: true });
      if (process.env.REFERENCE_SCREENSHOT_DIR)
        await page.screenshot({
          path: `${process.env.REFERENCE_SCREENSHOT_DIR}/reference-${"unified"}.png`,
        });
      assert.deepEqual(errors, []);
      console.log(
        JSON.stringify({
          mode: "unified",
          visibleSourceWires: true,
          authoritativeRelations: persisted.sources,
          hiddenRetained: true,
          thumbnailRemovalAndUndo: true,
          originalSourcesRetained: true,
          compactInline: metrics,
          reload: true,
          errors,
        }),
      );
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

test("hidden_references", async () => {
  /** Real project commands and files with an isolated, simulated image model. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1500, height: 1000 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => {
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
    localStorage.setItem("opendirector.locale.v1", "zh-CN");
  });
  page.setDefaultTimeout(20000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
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
      const { creationClient, objectVersion, currentAsset, itemSpec } =
        await import("/src/backend/creationClient.ts");
      const model = (await request("/model-configs")).find(
        (model) => model.kind === "image",
      );
      const source = createNode(
        "text",
        { x: 100, y: 150 },
        { title: "隐藏参考", text: "Reference v1", mediaRole: "asset" },
      );
      const visible = createNode(
        "text",
        { x: 100, y: 500 },
        { title: "可见参考", text: "Unchanged reference", mediaRole: "asset" },
      );
      const target = createNode(
        "image",
        { x: 600, y: 180 },
        {
          title: "参考展开验收",
          prompt: "Draw a landscape",
          settings: {
            mode: "image",
            model: model.modelId,
            modelConfigId: model.id,
            aspectRatio: "1:1",
            resolution: "1024",
            count: 1,
            prompt: "Draw a landscape",
          },
        },
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("Hidden references"),
        nodes: [source, visible, target],
        edges: [source, visible].map((node) => ({
          id: crypto.randomUUID(),
          source: node.id,
          target: target.id,
        })),
        viewport: { x: 0, y: 0, zoom: 0.85 },
      });
      const client = creationClient(saved.id);
      const spec = itemSpec(client.snapshot, client.snapshot.canvasItems.find((item) => item.id === target.id));
      await client.command("generationSpec.setPrompt", {
        specId: spec.id,
        prompt: "Draw a landscape using ",
        promptContent: [
          { type: "text", text: "Draw a landscape using " },
          ...client.snapshot.references.filter((ref) => ref.targetSpecId === spec.id)
            .map((ref) => ({ type: "reference", referenceId: ref.id })),
        ],
      }, [objectVersion("generation_spec", spec)]);
      await client.submit(target.id);
      for (let n = 0; n < 100; n++) {
        await new Promise((resolve) => setTimeout(resolve, 100));
        await client.refresh();
        if (client.snapshot.jobs[0]?.status === "succeeded") break;
      }
      if (client.snapshot.jobs[0]?.status !== "succeeded")
        throw new Error("Fixture generation failed");
      let item = client.snapshot.canvasItems.find(
        (item) => item.id === source.id,
      );
      await client.command("canvas.hide", { itemId: item.id }, [
        objectVersion("canvas_item", item),
      ]);
      const latest = await client.writeText(
        "new.md",
        "Reference v2 changed while hidden",
      );
      item = client.snapshot.canvasItems.find((item) => item.id === source.id);
      await client.command(
        "canvas.materialize",
        { itemId: item.id, asset: latest },
        [objectVersion("canvas_item", item)],
      );
      item = client.snapshot.canvasItems.find((item) => item.id === source.id);
      await client.command("canvas.update", { itemId: item.id, locked: true }, [
        objectVersion("canvas_item", item),
      ]);
      const result = {
        id: saved.id,
        source: source.id,
        visible: visible.id,
        target: target.id,
        before: client.snapshot,
        states: [...client.referenceStates],
        latest: latest.assetId,
        specId: itemSpec(
          client.snapshot,
          client.snapshot.canvasItems.find((item) => item.id === target.id),
        ).id,
        targetAsset: currentAsset(
          client.snapshot,
          client.snapshot.canvasItems.find((item) => item.id === target.id),
        ).id,
      };
      client.close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return result;
    });
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const evidence = page.locator(".react-flow__edge title").first();
    await evidence.waitFor({ state: "attached" });
    const changeEvidence = state => page.evaluate(async ({ id, state }) => {
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const client = creationClient(id);
      client.referenceStates = new Map(client.snapshot.references.map(ref => [ref.id, state]));
      client.install(client.snapshot);
    }, { id: fixture.id, state });
    await changeEvidence("unknown");
    await page.locator(".react-flow__edge title").filter({ hasText: "未记录生成输入" }).first().waitFor({ state: "attached" });
    await changeEvidence("used");
    await page.locator(".react-flow__edge title").filter({ hasText: "当前结果已使用该参考" }).first().waitFor({ state: "attached" });
    const target = page.locator(`.react-flow__node[data-id="${fixture.target}"]`);
    const source = page.locator(`.react-flow__node[data-id="${fixture.source}"]`);
    assert.equal(await page.locator(".cw-node-reference-button").count(), 0);
    await target.locator(".cw-node").click();
    const editor = page.locator('.cw-composer [contenteditable="true"]');
    await editor.waitFor();
    const hiddenChip = editor
      .locator("[data-reference]")
      .filter({ hasText: "隐藏参考" });
    const visibleChip = editor
      .locator("[data-reference]")
      .filter({ hasText: "可见参考" });
    await visibleChip.waitFor();
    assert.equal(await hiddenChip.count(), 1);
    assert.equal(await page.locator('.cw-reference-thumbnail [title*="隐藏参考"]').count(), 0);
    assert.ok(fixture.before.jobs[0].inputSnapshot.references.some(
      (ref) => ref.sourceVersion?.id === fixture.source,
    ));
    assert.equal(
      await visibleChip.evaluate((el) => getComputedStyle(el).borderStyle),
      "solid",
    );
    // Restoring the source changes its display without recreating the reference.
    await page.evaluate(async ({ id, source }) => {
      const { creationClient, objectVersion } =
        await import("/src/backend/creationClient.ts");
      const client = creationClient(id);
      const item = client.snapshot.canvasItems.find((item) => item.id === source);
      await client.command("canvas.show", { item }, [
        objectVersion("canvas_item", item),
      ]);
    }, fixture);
    await source.waitFor();
    await page.waitForFunction(() => {
      const chip = [
        ...document.querySelectorAll(".cw-composer [data-reference]"),
      ].find((el) => el.textContent.includes("隐藏参考"));
      return chip && !chip.classList.contains("is-off-canvas");
    });
    assert.equal(
      await hiddenChip.evaluate((el) => getComputedStyle(el).borderStyle),
      "solid",
    );
    const after = await page.evaluate(async (id) => {
      const client = (
        await import("/src/backend/creationClient.ts")
      ).creationClient(id);
      await client.refresh();
      return client.snapshot;
    }, fixture.id);
    for (const key of ["references", "generationSpecs", "jobs", "results"])
      assert.deepEqual(after[key], fixture.before[key], key);
    const visibleSource = page.locator(
      `.react-flow__node[data-id="${fixture.visible}"]`,
    );
    await visibleSource.locator(".cw-text-display").click();
    await page.keyboard.press("Delete");
    await visibleSource.waitFor({ state: "detached" });
    const projectPath = `/api/creation/projects/${fixture.id}`;
    await page.waitForFunction(async ({ path, id }) => {
      const response = await fetch(path, { headers: { "X-OpenDirector-Request": "1" } });
      const project = await response.json();
      return project.canvasItems.some((item) => item.id === id && !item.visible) &&
        project.references.some((ref) => ref.source.id === id && !ref.active);
    }, { path: projectPath, id: fixture.visible }, { polling: 250 });
    await target.locator(".cw-node").click();
    await hiddenChip.waitFor();
    assert.equal(await visibleChip.count(), 0);
    assert.equal(await page.locator('.cw-reference-thumbnail [title*="可见参考"]').count(), 0);
    const latest = await (await page.request.get(base + projectPath, {
      headers: { "X-OpenDirector-Request": "1" },
    })).json();
    assert.deepEqual(latest.jobs, fixture.before.jobs);
    assert.equal(await page.locator(".cw-node-reference-button").count(), 0);
    assert.deepEqual(errors, []);
    console.log(
      "PASS hidden reference retained in composer and history; explicit removal remains separate",
    );
  } finally {
    await page
      .evaluate(async () =>
        (await import("/src/backend/projects.ts")).releaseBackendProject(),
      )
      .catch(() => {});
    await browser.close();
  }
});

test("multi_selection_references", async () => {
  /** Isolated fixture + Vite: selection geometry and real batch reference writes. */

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
      viewport: { width: 1800, height: 1100 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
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
    const f = await page.evaluate(async (vertical) => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const canvas = document.createElement("canvas");
      canvas.width = 160;
      canvas.height = 120;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#8766b6";
      ctx.fillRect(0, 0, 160, 120);
      const sources = [0, 1, 2].map((i) => {
        const node = createNode(
          "image",
          {
            x: vertical ? 130 : 130 + i * 280,
            y: vertical ? 160 + i * 240 : 240,
          },
          {
            title: `参考图片 ${i + 1}`,
            src: canvas.toDataURL(),
            mediaRole: "asset",
            assetState: "ready",
            mimeType: "image/png",
            media: { width: 160, height: 120 },
          },
        );
        node.width = 220;
        node.height = 165;
        return node;
      });
      const target = createNode(
        "video",
        { x: 1100, y: vertical ? 400 : 240 },
        { title: "批量参考目标", settings: { videoMode: "reference" } },
      );
      target.width = 240;
      target.height = 180;
      const saved = await importWorkspaceDocument({
        ...createDocument("Multi-selection reference fixture"),
        nodes: [...sources, target],
        edges: [],
        viewport: { x: 0, y: 0, zoom: 1 },
      });
      (await import("/src/backend/creationClient.ts"))
        .creationClient(saved.id)
        .close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return {
        id: saved.id,
        sources: sources.map((node) => node.id),
        target: target.id,
      };
    }, process.env.MULTI_SELECTION_LAYOUT === "vertical");
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${f.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await collapseCanvasAssistant(page);
    const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
    const plus = page.getByRole("button", {
      name: "批量连接所选节点",
      exact: true,
    });
    const select = async () => {
      await node(f.sources[0]).click({ position: { x: 40, y: 55 } });
      await page.keyboard.down("ControlOrMeta");
      try {
        for (const id of f.sources.slice(1))
          await node(id).click({ position: { x: 40, y: 55 } });
      } finally {
        await page.keyboard.up("ControlOrMeta");
      }
      await plus.waitFor();
    };
    const state = () =>
      page.evaluate(async (id) => {
        const { creationClient } = await import("/src/backend/creationClient.ts");
        return creationClient(id).snapshot;
      }, f.id);
    const until = async (predicate) => {
      const deadline = Date.now() + 10000;
      do {
        const snapshot = await state();
        if (predicate(snapshot)) return snapshot;
        await page.waitForTimeout(80);
      } while (Date.now() < deadline);
      console.error(
        JSON.stringify({
          errors,
          snapshot: (await state()).references,
          notices: await page
            .locator(".cw-toast,.cw-save-status")
            .allTextContents(),
        }),
      );
      await page.screenshot({
        path: ".opendirector/multi-selection-failure.png",
      });
      throw new Error("Project acknowledgement timed out");
    };
    await select();
    const geometry = async () => {
      const frame = await page.locator(".cw-multi-selection-frame").boundingBox();
      assert.ok(frame);
      for (const id of f.sources) {
        const heading = await node(id).locator(".cw-node-heading").boundingBox();
        const media = await node(id).boundingBox();
        assert.ok(
          heading.y > frame.y && heading.x >= frame.x,
          JSON.stringify({ frame, heading }),
        );
        assert.ok(media.x + media.width < frame.x + frame.width + 1);
        assert.ok(media.y + media.height < frame.y + frame.height + 1);
      }
      const p = await plus.boundingBox();
      assert.ok(p.x > frame.x + frame.width);
      assert.ok(Math.abs(p.width - 20) < 0.5 && Math.abs(p.height - 20) < 0.5);
      return frame;
    };
    for (const percent of [60, 100, 150, 100]) {
      await page.getByRole("button", { name: "缩放选项", exact: true }).click();
      await page
        .getByRole("spinbutton", { name: "缩放百分比" })
        .fill(String(percent));
      await page.getByRole("button", { name: "缩放选项", exact: true }).click();
      await geometry();
    }
    for (const theme of ["light", "dark"]) {
      await page.evaluate((value) => {
        document.documentElement.dataset.theme = value;
      }, theme);
      const colors = await plus.evaluate((element) => {
        const css = getComputedStyle(element);
        return { background: css.backgroundColor, color: css.color };
      });
      assert.notEqual(colors.background, "rgba(0, 0, 0, 0)");
      assert.notEqual(colors.background, colors.color);
    }
    // The expanded padding remains part of native group dragging.
    const before = await state();
    const rect = await geometry();
    // A marquee activates XYFlow's native group-drag surface. The visible frame
    // also persists for modifier-click selection and after using the zoom menu.
    await page.mouse.move(rect.x - 5, rect.y - 5);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width + 5, rect.y + rect.height + 5, {
      steps: 12,
    });
    await page.mouse.up();
    await page.locator(".react-flow__nodesselection-rect").waitFor();
    await page.mouse.move(rect.x + 5, rect.y + rect.height - 5);
    await page.mouse.down();
    await page.mouse.move(rect.x + 45, rect.y + rect.height + 15, { steps: 8 });
    await page.mouse.up();
    await until((s) =>
      f.sources.every((id) => {
        const old = before.canvasItems.find((item) => item.id === id);
        const current = s.canvasItems.find((item) => item.id === id);
        return current.position.x > old.position.x + 20;
      }),
    );
    await geometry();
    const restBox = await plus.boundingBox();
    const rest = {
      x: restBox.x + restBox.width / 2,
      y: restBox.y + restBox.height / 2,
    };
    await page.mouse.move(rest.x + 24, rest.y + 8);
    await page.waitForFunction(({ x }) => {
      const rect = document
        .querySelector(".cw-selection-reference-port")
        .getBoundingClientRect();
      return rect.x + rect.width / 2 > x + 3;
    }, rest);
    const sticky = await plus.boundingBox();
    const stickyTravel = Math.hypot(
      sticky.x + sticky.width / 2 - rest.x,
      sticky.y + sticky.height / 2 - rest.y,
    );
    assert.ok(stickyTravel > 3 && stickyTravel <= 12.5);
    await page.mouse.move(rest.x + 100, rest.y + 100);
    await page.waitForFunction(({ x, y }) => {
      const rect = document
        .querySelector(".cw-selection-reference-port")
        .getBoundingClientRect();
      return (
        Math.abs(rect.x + rect.width / 2 - x) < 0.5 &&
        Math.abs(rect.y + rect.height / 2 - y) < 0.5
      );
    }, rest);
    await page.screenshot({
      path:
        process.env.MULTI_SELECTION_SCREENSHOT ??
        ".opendirector/multi-selection.png",
    });
    const p = await plus.boundingBox(),
      target = await node(f.target).boundingBox();
    await page.mouse.move(p.x + p.width / 2, p.y + p.height / 2);
    await page.mouse.down();
    await page.mouse.move(
      target.x + target.width / 2,
      target.y + target.height / 2,
      { steps: 15 },
    );
    await page.locator(".cw-connection-preview").first().waitFor();
    const checkFan = async () => {
      const paths = await page
        .locator("[data-reference-preview-source]")
        .evaluateAll((elements) =>
          elements.map((element) => {
            const path = element.querySelector(".cw-connection-preview");
            const start = path
              .getPointAtLength(0)
              .matrixTransform(path.getScreenCTM());
            const end = path
              .getPointAtLength(path.getTotalLength())
              .matrixTransform(path.getScreenCTM());
            const id = element.getAttribute("data-reference-preview-source");
            const rect = document
              .querySelector(`.react-flow__node[data-id="${id}"]`)
              .getBoundingClientRect();
            return {
              id,
              start: { x: start.x, y: start.y },
              end: { x: end.x, y: end.y },
              right: rect.right,
              middle: rect.y + rect.height / 2,
            };
          }),
        );
      assert.equal(paths.length, 3);
      assert.deepEqual(
        paths.map((item) => item.id).sort(),
        [...f.sources].sort(),
      );
      for (const path of paths) {
        assert.ok(
          Math.abs(path.start.x - path.right) < 1 &&
            Math.abs(path.start.y - path.middle) < 1,
        );
        assert.ok(
          Math.hypot(path.end.x - paths[0].end.x, path.end.y - paths[0].end.y) <
            1,
        );
      }
    };
    await checkFan();
    await page.screenshot({
      path:
        process.env.MULTI_SELECTION_FAN_SCREENSHOT ??
        ".opendirector/multi-selection-fan.png",
    });
    assert.equal(
      await page.evaluate(
        ({ x, y }) =>
          document
            .elementFromPoint(x, y)
            ?.closest(".react-flow__node")
            ?.getAttribute("data-id"),
        { x: target.x + target.width / 2, y: target.y + target.height / 2 },
      ),
      f.target,
    );
    await page.mouse.up();
    const connected = await until(
      (s) => s.references.filter((ref) => ref.active).length === 3,
    );
    assert.deepEqual(
      connected.references
        .filter((ref) => ref.active)
        .map((ref) => ref.source.id)
        .sort(),
      [...f.sources].sort(),
    );
    assert.equal(
      new Set(
        connected.references
          .filter((ref) => ref.active)
          .map((ref) => ref.targetSpecId),
      ).size,
      1,
    );
    await page.getByRole("button", { name: "撤销", exact: true }).click();
    await until((s) => !s.references.some((ref) => ref.active));
    await select();
    await plus.click();
    await checkFan();
    await page.getByRole("menuitem", { name: "视频", exact: true }).click();
    const created = await until(
      (s) =>
        s.canvasItems.length === 5 &&
        s.references.filter((ref) => ref.active).length === 3,
    );
    assert.deepEqual(
      created.references
        .filter((ref) => ref.active)
        .map((ref) => ref.source.id)
        .sort(),
      [...f.sources].sort(),
    );
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    assert.equal(
      (await state()).references.filter((ref) => ref.active).length,
      3,
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        isolated: true,
        headingsInside: true,
        zooms: [60, 100, 150],
        fixedSizePort: true,
        magneticPort: true,
        perSourceFanPreview: true,
        nativeGroupDrag: true,
        persistedBatch: true,
        atomicUndo: true,
        clickCreatesDownstream: true,
        reopened: true,
        errors,
      }),
    );
  } finally {
    await browser.close();
  }
});

test("reference_parity", async () => {
  /** Isolated fixture only: real structured submission, source choices and upload rejection. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5187";
  const browser = await chromium.launch({
    headless: true,
    executablePath: process.env.CHROMIUM_PATH,
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1000 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  page.setDefaultTimeout(15000);
  const png =
    "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNsYGhgIAUwkaR6VMOohiGlAQBCPQEgiSD+iQAAAABJRU5ErkJggg==";
  const bootstrap = (url) =>
    url.origin === new URL(base).origin && url.pathname === "/";
  try {
    const health = await (
      await page.request.get(base + "/api/creation-test-health", {
        headers: { "X-OpenDirector-Request": "1" },
      })
    ).json();
    assert.equal(health.isolated, true);
    await page.route(bootstrap, (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<html><body></body></html>",
      }),
    );
    await page.goto(base);
    const submission = await page.evaluate(async (png) => {
      const { request } = await import("/src/backend/api.ts");
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const { releaseBackendProject } = await import("/src/backend/projects.ts");
      const { uploadReferenceFile } =
        await import("/src/backend/referenceUploads.ts");
      const { generationContentPatch } =
        await import("/src/features/canvas/generationReferenceContent.ts");
      const config = (await request("/model-configs")).find(
        (m) => m.kind === "image",
      );
      const sources = [0, 1].map((i) =>
        createNode(
          "image",
          { x: i * 400, y: 100 },
          {
            title: "same name",
            src: png,
            mimeType: "image/png",
            mediaRole: "asset",
            assetState: "ready",
          },
        ),
      );
      const target = createNode(
        "image",
        { x: 800, y: 100 },
        {
          title: "Target",
          prompt: "Draw",
          settings: {
            mode: "image",
            model: config.modelId,
            modelConfigId: config.id,
            aspectRatio: "1:1",
            resolution: "1024",
            count: 1,
            prompt: "",
          },
        },
      );
      const part = (node) => ({
        type: "reference",
        assetId: "node:" + node.id,
        nodeId: node.id,
        name: node.data.title,
      });
      Object.assign(
        target.data,
        generationContentPatch(
          [
            { type: "text", text: "Before " },
            part(sources[1]),
            { type: "text", text: " between " },
            part(sources[0]),
            { type: "text", text: " repeat " },
            part(sources[1]),
          ],
        ),
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("Parity " + crypto.randomUUID().slice(0, 8)),
        nodes: [...sources, target],
        edges: sources.map((n) => ({
          id: crypto.randomUUID(),
          source: n.id,
          target: target.id,
        })),
      });
      const client = creationClient(saved.id);
      const run = async () => {
        const receipt = await client.submit(target.id, "candidate_only");
        for (let i = 0; i < 150; i++) {
          await client.refresh();
          const job = client.snapshot.jobs.find(
            (j) => j.id === receipt.jobIds[0],
          );
          if (job && ["succeeded", "failed"].includes(job.status)) return job;
          await new Promise((r) => setTimeout(r, 100));
        }
        throw Error("Fixture did not complete");
      };
      const first = await run(),
        second = await run();
      const refs = client.snapshot.references.filter((r) => r.active);
      const expectedOrder = [sources[1], sources[0], sources[1]].map(
        (n) => refs.find((r) => r.source.id === n.id)?.id,
      );
      const file = new File([await (await fetch(png)).blob()], "same.png", {
        type: "image/png",
      });
      let choiceCount = 0,
        cancelled = false;
      const chosen = await uploadReferenceFile(
        saved.id,
        file,
        new AbortController().signal,
        async (matches) => {
          choiceCount = matches.length;
          return matches.find((a) => a.nodeId === sources[1].id);
        },
      );
      const before = client.snapshot.assets.length;
      try {
        await uploadReferenceFile(
          saved.id,
          file,
          new AbortController().signal,
          async () => {
            throw new DOMException("cancel", "AbortError");
          },
        );
      } catch (e) {
        cancelled = e.name === "AbortError";
      }
      await client.refresh();
      const output = {
        firstStatus: first.status,
        secondStatus: second.status,
        firstInputs: first.inputSnapshot.references,
        secondInputs: second.inputSnapshot.references,
        order: second.inputSnapshot.spec.promptContent
          .filter((p) => p.type === "reference")
          .map((p) => p.referenceId),
        expectedOrder,
        choiceCount,
        chosen: chosen.nodeId,
        expectedChoice: sources[1].id,
        cancelled,
        unchanged: before === client.snapshot.assets.length,
      };
      client.close();
      await releaseBackendProject();
      return output;
    }, png);
    assert.equal(submission.firstStatus, "succeeded");
    assert.equal(submission.secondStatus, "succeeded");
    assert.deepEqual(submission.firstInputs, submission.secondInputs);
    assert.deepEqual(submission.order, submission.expectedOrder);
    assert.equal(submission.choiceCount, 2);
    assert.equal(submission.chosen, submission.expectedChoice);
    assert.equal(submission.cancelled, true);
    assert.equal(submission.unchanged, true);
    console.log(
      "PASS default entry: frozen reference identities, inline order/repeats, equal-content source choice and cancellation",
    );

    const mp4 = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=32x32:r=5",
      "-t",
      "1",
      "-threads",
      "1",
      "-c:v",
      "libx264",
      "-pix_fmt",
      "yuv420p",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ]);
    {
      const unified = true;
      await page.goto(base + "/");
      const fixture = await page.evaluate(async () => {
        const { createDocument, createNode } =
          await import("/src/features/providers/model.ts");
        const { importWorkspaceDocument } =
          await import("/src/backend/workspace.ts");
        const { releaseBackendProject } =
          await import("/src/backend/projects.ts");
        const node = createNode(
          "image",
          { x: 100, y: 100 },
          { title: "Type protected" },
        );
        const saved = await importWorkspaceDocument({
          ...createDocument(),
          title: "Parity type " + crypto.randomUUID().slice(0, 8),
          nodes: [node],
          edges: [],
        });
        await releaseBackendProject();
        return { id: saved.id, node: node.id };
      });
      await page.unroute(bootstrap);
      await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}${""}`);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const card = page.locator(`.react-flow__node[data-id="${fixture.node}"]`);
      await card.hover();
      const [chooser] = await Promise.all([
        page.waitForEvent("filechooser"),
        card.getByRole("button", { name: "上传图片", exact: true }).click(),
      ]);
      await chooser.setFiles({
        name: "wrong.mp4",
        mimeType: "video/mp4",
        buffer: mp4,
      });
      await page.getByText(/该节点仅支持图片素材/).waitFor();
      assert.equal(
        await page
          .locator(`.react-flow__node[data-id="${fixture.node}"] video`)
          .count(),
        0,
      );
      assert.equal(
        await card.getByRole("button", { name: "上传图片", exact: true }).count(),
        1,
      );
      await card.click();
      await page
        .getByRole("textbox", { name: "生成提示词", exact: true })
        .waitFor();
      await page.locator(".cw-composer input[type=file]").setInputFiles({
        name: "notes.md",
        mimeType: "text/markdown",
        buffer: Buffer.from("结构化文本参考", "utf8"),
      });
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".cw-composer [data-reference]").length === 1,
      );
      const part = JSON.parse(
        await page
          .locator(".cw-composer [data-reference]")
          .getAttribute("data-reference"),
      );
      assert.ok(part.nodeId);
      const presetPicker = page.getByRole("combobox", { name: "图片创作预设", exact: true });
      const presetHint = page.getByRole("tooltip").filter({ hasText: "选择预设图片样式" });
      await presetPicker.hover();
      await presetHint.waitFor();
      await presetPicker.click();
      await presetHint.waitFor({ state: "hidden" });
      await page.keyboard.press("Escape");
      await presetPicker.press("Tab");
      await page.keyboard.press("Shift+Tab");
      await presetHint.waitFor();
      assert.equal(await presetPicker.getAttribute("aria-describedby"), await presetHint.getAttribute("id"));
      await presetPicker.selectOption("four-view");
      await page.locator('.cw-composer [data-preset="four-view"]').waitFor();
      const copied = await page
        .getByRole("textbox", { name: "生成提示词", exact: true })
        .evaluate((editor) => {
          editor.focus();
          const selection = window.getSelection();
          selection.selectAllChildren(editor);
          const clipboard = new DataTransfer();
          editor.dispatchEvent(new ClipboardEvent("copy", {
            bubbles: true,
            cancelable: true,
            clipboardData: clipboard,
          }));
          selection.collapseToEnd();
          return {
            plain: clipboard.getData("text/plain"),
            content: JSON.parse(
              clipboard.getData("application/x-opendirector-references"),
            ).content,
          };
        });
      assert.deepEqual(copied.content.filter((part) => part.type !== "text"), [part]);
      assert.doesNotMatch(copied.plain, /人物四视图/);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      const fixed = await page.evaluate(
        async ({ projectId, nodeId }) => {
          const { loadReferenceCatalog } =
            await import("/src/backend/referenceCatalog.ts");
          const asset = (await loadReferenceCatalog(projectId)).find(
            (asset) => asset.nodeId === nodeId,
          );
          if (!asset)
            throw new Error("Uploaded source missing from canonical catalog");
          return {
            type: "reference",
            binding: "asset",
            assetId: asset.id,
            nodeId: asset.nodeId,
            name: asset.name,
            fingerprint: asset.fingerprint,
          };
        },
        { projectId: fixture.id, nodeId: part.nodeId },
      );
      await page
        .getByRole("textbox", { name: "生成提示词", exact: true })
        .fill("");
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      await page
        .getByRole("textbox", { name: "生成提示词", exact: true })
        .evaluate(
          (element, payload) => {
            const clipboard = new DataTransfer();
            clipboard.setData(
              "application/x-opendirector-references",
              JSON.stringify(payload),
            );
            clipboard.setData("text/plain", "@Pinned");
            element.focus();
            element.dispatchEvent(
              new ClipboardEvent("paste", {
                bubbles: true,
                cancelable: true,
                clipboardData: clipboard,
              }),
            );
          },
          { scope: fixture.id, content: [fixed] },
        );
      await page.waitForFunction(
        () =>
          document.querySelectorAll(".cw-composer [data-reference]").length === 1,
      );
      const pasted = JSON.parse(
        await page
          .locator(".cw-composer [data-reference]")
          .getAttribute("data-reference"),
      );
      assert.equal(pasted.binding, "asset");
      assert.equal(pasted.nodeId, undefined);
      assert.equal(await page.locator(".react-flow__edge").count(), 0);
      await page.getByText("已保存到本机", { exact: true }).waitFor();
      console.log(
        `PASS ${"unified"}: actual MP4 rejected by empty image node; UTF-8 Markdown reference linked; pinned paste loads inventory without opening @ and creates no following edge.`,
      );
      await page.evaluate(async () => {
        await (await import("/src/backend/projects.ts")).releaseBackendProject();
      });
      await page.route(bootstrap, (route) =>
        route.fulfill({
          contentType: "text/html",
          body: "<html><body></body></html>",
        }),
      );
    }
    assert.deepEqual(errors, []);
  } catch (error) {
    await page.screenshot({
      path: "/tmp/opendirector-reference-parity-failure.png",
    });
    console.error((await page.locator("body").innerText()).slice(-1600));
    throw error;
  } finally {
    await browser.close();
  }
});
