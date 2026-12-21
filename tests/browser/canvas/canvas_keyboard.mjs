import test from "node:test";
import { addCanvasNode } from "../canvas_creation.mjs";
import assert from "node:assert/strict";
import { chooseGenerationModel } from "../providers/model_picker.mjs";

test("canvas_keyboard", async () => {
  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:8019";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  const health = await fetch(base + "/api/creation-test-health", { headers });
  assert.equal((await health.json()).isolated, true);

  const id = crypto.randomUUID();
  const project = base + `/api/creation/projects/${id}`;
  const created = await fetch(project + "/commands", {
    headers,
    method: "POST",
    body: JSON.stringify({
      projectId: id, commandId: crypto.randomUUID(), type: "project.create",
      payload: { name: `Canvas keyboard ${id}` },
    }),
  });
  assert.ok(created.ok);

  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    await page.goto(`${base}/ai-tool/ai-canvas/${id}`);
    const nodes = page.locator(".react-flow__node");
    const selected = page.locator(".react-flow__node.selected");
    await addCanvasNode(page, "视频");
    await selected.waitFor();
    const source = await selected.getAttribute("data-id");
    await page.keyboard.press("ControlOrMeta+c");
    await page.keyboard.press("ControlOrMeta+v");
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 2);
    const pasted = await selected.getAttribute("data-id");
    assert.notEqual(pasted, source);
    await page.keyboard.press("Delete");
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 1);
    assert.equal(await nodes.first().getAttribute("data-id"), source);

    await addCanvasNode(page, "视频");
    await selected.waitFor();
    await page.keyboard.press("Backspace");
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 1);
    await page.waitForFunction(async ({ project, headers, source, pasted }) => {
      const response = await fetch(project, { headers });
      const snapshot = await response.json();
      const visible = snapshot.canvasItems.filter(item => item.visible);
      return visible.length === 1 && visible[0].id === source
        && snapshot.canvasItems.some(item => item.id === pasted && !item.visible);
    }, { project, headers, source, pasted }, { polling: 250 });
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await nodes.first().click();
    const prompt = page.getByRole("textbox", { name: "生成提示词", exact: true });
    await prompt.waitFor();
    assert.equal(await prompt.evaluate(el => el === document.activeElement), false);
    await prompt.click();
    await page.keyboard.type("Prompt");
    await page.keyboard.press("Backspace");
    assert.equal((await prompt.innerText()).replaceAll("\u200b", ""), "Promp");
    assert.equal(await nodes.count(), 1);
    console.log("Newly created and pasted nodes respond to canvas shortcuts and save correctly.");
  } finally {
    await browser.close();
  }
});

test("canvas_wheel", async () => {
  /** Isolated fixture only: modified wheels zoom only within the canvas region. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:8019";
  const api = process.env.CREATION_API_URL ?? base;
  const headers = {
    "X-OpenDirector-Request": "1",
    "Content-Type": "application/json",
  };
  async function call(path, body) {
    const response = await fetch(api + path, {
      headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.ok(
      response.ok,
      `${response.status}: ${await response.clone().text()}`,
    );
    return response.json();
  }
  const health = await call("/api/creation-test-health");
  assert.equal(health.isolated, true);
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    commandId: crypto.randomUUID(),
    projectId,
    type: "project.create",
    payload: { name: `Canvas wheel ${projectId.slice(0, 8)}` },
  });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
  });
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1600, height: 1000 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}`, {
      waitUntil: "domcontentloaded",
    });
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await page.evaluate(() => {
      window.__modifiedWheels = [];
      document.addEventListener(
        "wheel",
        (event) => {
          if (event.ctrlKey || event.metaKey)
            window.__modifiedWheels.push(event.defaultPrevented);
        },
        { capture: true },
      );
    });
    const metrics = () =>
      page.evaluate(() => {
        const viewport = new DOMMatrix(
          getComputedStyle(document.querySelector(".react-flow__viewport"))
            .transform,
        );
        return {
          zoom: viewport.a,
          x: viewport.e,
          y: viewport.f,
          width: window.innerWidth,
          ratio: window.devicePixelRatio,
          scale: window.visualViewport.scale,
        };
      });
    const controls = [];
    const outsideCanvas = [];
    async function modifiedWheel(locator, name, zoomCanvas = true) {
      assert.equal(
        await locator.evaluate((element) => Boolean(element.closest(".cw-canvas-region"))),
        zoomCanvas,
        `${name}: verify the wheel target's region`,
      );
      await locator.hover();
      await page.waitForTimeout(100);
      const before = await metrics();
      const count = await page.evaluate(() => window.__modifiedWheels.length);
      await page.keyboard.down("Control");
      try {
        await page.mouse.wheel(0, -120);
      } finally {
        await page.keyboard.up("Control");
      }
      try {
        await page.waitForFunction(
          (count) => window.__modifiedWheels.length > count,
          count,
          { timeout: 3000 },
        );
      } catch (error) {
        console.error(JSON.stringify({ name, box: await locator.boundingBox() }));
        throw error;
      }
      await page.waitForTimeout(180);
      const after = await metrics();
      if (zoomCanvas) {
        assert.ok(after.zoom > before.zoom, `${name}: wheel must zoom the canvas`);
        assert.deepEqual(
          { ...after, zoom: before.zoom, x: before.x, y: before.y },
          before,
          `${name}: page UI must stay fixed`,
        );
      } else {
        assert.deepEqual(
          { zoom: after.zoom, x: after.x, y: after.y },
          { zoom: before.zoom, x: before.x, y: before.y },
          `${name}: wheel must preserve the canvas viewport`,
        );
      }
      const prevented = await page.evaluate(
        (count) => window.__modifiedWheels.slice(count),
        count,
      );
      if (zoomCanvas) {
        assert.ok(
          prevented.length && prevented.every(Boolean),
          `${name}: native default must be cancelled`,
        );
      }
      // Meta+wheel follows the same boundary without changing ordinary scrolling.
      const metaPrevented = await locator.evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return !element.dispatchEvent(
          new WheelEvent("wheel", {
            bubbles: true,
            cancelable: true,
            deltaY: 120,
            metaKey: true,
            clientX: rect.left + rect.width / 2,
            clientY: rect.top + rect.height / 2,
          }),
        );
      });
      if (zoomCanvas) {
        assert.equal(metaPrevented, true);
        await page.waitForFunction(
          (zoom) =>
            Math.abs(
              new DOMMatrix(
                getComputedStyle(document.querySelector(".react-flow__viewport"))
                  .transform,
              ).a - zoom,
            ) < 0.001,
          before.zoom,
        );
        controls.push(name);
      } else {
        await page.waitForTimeout(180);
        const afterMeta = await metrics();
        assert.deepEqual(
          { zoom: afterMeta.zoom, x: afterMeta.x, y: afterMeta.y },
          { zoom: before.zoom, x: before.x, y: before.y },
          `${name}: Meta+wheel must preserve the canvas viewport`,
        );
        outsideCanvas.push(name);
      }
    }
    await modifiedWheel(
      page.getByRole("toolbar", { name: "画布创作工具" }),
      "left toolbar",
    );
    // Real material bytes expose the node toolbar without contacting a model.
    await page
      .locator('.cw-workspace > input[type="file"]')
      .first()
      .setInputFiles({
        name: "wheel-fixture.png",
        mimeType: "image/png",
        buffer: Buffer.from(
          "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNsYGhgIAUwkaR6VMOohiGlAQBCPQEgiSD+iQAAAABJRU5ErkJggg==",
          "base64",
        ),
      });
    const material = page.locator(".react-flow__node").first();
    await material.waitFor();
    await material.click();
    await page.getByRole("toolbar", { name: "节点操作", exact: true }).waitFor();
    await modifiedWheel(
      page.getByRole("toolbar", { name: "节点操作", exact: true }),
      "node toolbar",
    );
    await addCanvasNode(page, "视频");
    const editor = page.getByRole("textbox", { name: "生成提示词", exact: true });
    await editor.fill(
      Array.from({ length: 60 }, (_, i) => `镜头${i + 1}：保持动作与镜头。`).join(
        "\n",
      ),
    );
    await modifiedWheel(editor, "node composer");
    await editor.evaluate((element) => (element.scrollTop = 0));
    const originalZoom = (await metrics()).zoom;
    await editor.hover();
    await page.mouse.wheel(0, 240);
    await page.waitForFunction(
      () => document.querySelector('.cw-composer [role="textbox"]').scrollTop > 0,
    );
    assert.equal((await metrics()).zoom, originalZoom);
    await page.getByRole("button", { name: "生成参数", exact: true }).click();
    const parameters = page.getByRole("dialog", {
      name: "生成参数设置",
      exact: true,
    });
    await parameters.waitFor();
    await modifiedWheel(parameters, "portaled parameters", false);
    await parameters
      .getByRole("button", { name: "关闭参数", exact: true })
      .evaluate((element) => element.click());
    await parameters.waitFor({ state: "hidden" });
    const expandButton = page.getByRole("button", {
      name: "展开会话框",
      exact: true,
    });
    await expandButton.click();
    await page
      .locator('.cw-composer-dock[data-expanded="true"]')
      .waitFor({ state: "visible" });
    await page
      .getByRole("dialog", { name: "展开的节点会话框", exact: true })
      .waitFor();
    await modifiedWheel(editor, "expanded composer");
    await page.getByRole("button", { name: "收起会话框", exact: true }).click();
    const chatToggle = page.locator(".cw-chat-button");
    if (await chatToggle.getAttribute("aria-expanded") === "false") await chatToggle.click();
    await modifiedWheel(
      page.locator('.cw-assistant-composer [role="textbox"]'),
      "assistant sidebar",
      false,
    );
    await page.getByRole("button", { name: "收起 AI 对话", exact: true }).click();
    await page.getByRole("button", { name: "资产库", exact: true }).click();
    const library = page.getByRole("dialog", { name: "资产库", exact: true });
    await library.waitFor();
    await modifiedWheel(library, "asset library dialog", false);
    await page.getByRole("button", { name: "关闭资产库", exact: true }).click();
    // The same trusted wheel still changes React Flow zoom over real canvas areas.
    async function canvasWheel(point, name) {
      const before = await metrics();
      await page.mouse.move(point.x, point.y);
      await page.keyboard.down("Control");
      try {
        await page.mouse.wheel(0, -30);
      } finally {
        await page.keyboard.up("Control");
      }
      await page.waitForFunction(
        (zoom) =>
          Math.abs(
            new DOMMatrix(
              getComputedStyle(document.querySelector(".react-flow__viewport"))
                .transform,
            ).a - zoom,
          ) > 0.001,
        before.zoom,
      );
      const after = await metrics();
      assert.equal(after.width, before.width, name);
      assert.equal(after.ratio, before.ratio, name);
      assert.equal(after.scale, before.scale, name);
    }
    const blank = await page.evaluate(() => {
      for (const x of [180, 300, 1250, 1400])
        for (const y of [140, 240, 560]) {
          const element = document.elementFromPoint(x, y);
          if (
            element?.closest(".react-flow__pane") &&
            !element.closest(".react-flow__node,.nowheel")
          )
            return { x, y };
        }
      return null;
    });
    assert.ok(blank, "Need visible blank canvas");
    await canvasWheel(blank, "blank canvas");
    const box = await page.locator(".react-flow__node.selected").boundingBox();
    await canvasWheel(
      { x: box.x + box.width / 2, y: box.y + box.height / 2 },
      "canvas node",
    );
    assert.equal(
      (await call("/api/creation-test-health")).calls.length,
      health.calls.length,
    );
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        isolated: true,
        controlsZoomCanvasOnly: controls,
        outsideCanvasRetainsViewport: outsideCanvas,
        canvasAndNodeZoom: true,
        nativePageZoomPreventedOnCanvas: true,
        ordinaryEditorScroll: true,
        errors,
      }),
    );
  } finally {
    await browser.close();
  }
});

test("canvas_selection_history", async () => {
  /** Selection owns canvas shortcuts; only explicit editing owns text input. */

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
      viewport: { width: 1600, height: 1000 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    page.setDefaultTimeout(15000);
    const headers = { "X-OpenDirector-Request": "1" };
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const get = async (path) => {
      const response = await page.request.get(base + path, { headers });
      assert.equal(response.ok(), true, await response.text());
      return response.json();
    };
    assert.equal((await get("/api/creation-test-health")).isolated, true);
    async function until(read) {
      const deadline = Date.now() + 15000;
      while (Date.now() < deadline) {
        const result = await read();
        if (result) return result;
        await page.waitForTimeout(80);
      }
      throw new Error("Canvas selection state did not settle");
    }
    const checked = [];
    for (const kind of ["文本", "图片", "视频", "音频"]) {
      const projectId = crypto.randomUUID();
      const path = `/api/creation/projects/${projectId}`;
      const response = await page.request.post(base + path + "/commands", {
        headers,
        data: {
          type: "project.create",
          commandId: crypto.randomUUID(),
          projectId,
          payload: { name: `Selection ${projectId.slice(0, 8)}` },
        },
      });
      assert.equal(response.status(), 200);
      await page.goto(`${base}/ai-canvas/${projectId}`);
      const saved = () =>
        page.getByText("已保存到本机", { exact: true }).waitFor();
      await saved();
      const state = () => get(path);
      async function count(n) {
        const snapshot = await until(async () => {
          const snapshot = await state();
          return (
            snapshot.canvasItems.filter((item) => item.visible).length === n &&
            snapshot
          );
        });
        await until(
          async () => (await page.locator(".react-flow__node").count()) === n,
        );
        await saved();
        return snapshot;
      }
      await addCanvasNode(page, kind);
      const original = (await count(1)).canvasItems[0];
      const specId =
        original.binding.draftSpec?.id ?? original.binding.objectRef?.id;
      if (kind === "图片") {
        const model = (await get("/api/model-configs")).find(
          (model) => model.modelId === "Qwen/Qwen-Image-2.1",
        );
        assert.ok(model);
        await chooseGenerationModel(page, `config:${model.id}`);
        await until(async () =>
          (await state()).generationSpecs.some(
            (spec) => spec.id === specId && spec.modelConfigId === model.id,
          ),
        );
        await saved();
      }
      const node = page.locator(`.react-flow__node[data-id="${original.id}"]`);
      const body = node.locator(
        kind === "文本" ? ".cw-text-display" : ".cw-node-placeholder",
      );
      await body.click({ position: { x: 8, y: 8 } });
      await page.waitForTimeout(350);
      assert.equal(
        await page
          .locator(".cw-workspace")
          .evaluate((el) => document.activeElement === el),
        true,
      );
      await body.click({ position: { x: 8, y: 8 } });
      await page.waitForTimeout(350);
      assert.equal(
        await page.locator(".cw-text-editor").count(),
        0,
        "Repeated single clicks must not edit text",
      );
      assert.equal(
        await page
          .locator(".cw-workspace")
          .evaluate((el) => document.activeElement === el),
        true,
      );

      // No test-side focus() workaround: these keys follow the actual node click.
      await page.keyboard.press("ControlOrMeta+c");
      await page.keyboard.press("ControlOrMeta+v");
      await count(2);
      await page.keyboard.press("ControlOrMeta+d");
      await count(3);
      await page.keyboard.press("Backspace");
      await count(2);
      await until(() =>
        page.getByRole("button", { name: "撤销", exact: true }).isEnabled(),
      );
      await page.keyboard.press("ControlOrMeta+z");
      await count(3);
      await until(() =>
        page.getByRole("button", { name: "撤销", exact: true }).isEnabled(),
      );
      await body.click({ position: { x: 8, y: 8 } });
      await page.keyboard.press("Delete");
      await count(2);
      await until(() =>
        page.getByRole("button", { name: "撤销", exact: true }).isEnabled(),
      );
      await page.keyboard.press("ControlOrMeta+z");
      await count(3);
      await until(() =>
        page.getByRole("button", { name: "撤销", exact: true }).isEnabled(),
      );

      if (kind === "文本") {
        await body.click({ position: { x: 8, y: 8 } });
        await page.keyboard.press("Enter");
        const editor = node.locator(".cw-text-editor");
        await editor.waitFor();
        await editor.fill("ABC");
        await editor.press("End");
        await editor.press("Backspace");
        assert.equal(await editor.inputValue(), "AB");
        assert.equal(await page.locator(".react-flow__node").count(), 3);
        await page.locator("[data-pending-references]").waitFor();
        await editor.press("Escape");
        await editor.waitFor({ state: "detached" });
        assert.equal(
          await page
            .locator(".cw-workspace")
            .evaluate((el) => document.activeElement === el),
          true,
        );
        // The old saved label can still be visible before this edit is committed.
        const assetId = await until(async () => {
          const binding = (await state()).canvasItems.find(
            (item) => item.id === original.id,
          ).binding;
          return binding.materialOverride?.assetId ?? binding.objectRef?.assetId;
        });
        await saved();
        const content = await page.request.get(
          base + path + `/assets/${assetId}/content`,
          { headers },
        );
        assert.equal(content.status(), 200);
        assert.equal(await content.text(), "AB");
        await body.dblclick({ position: { x: 8, y: 8 } });
        await editor.waitFor();
        await editor.press("Escape");
        await page.getByRole("button", { name: "编辑文本", exact: true }).click();
        await editor.waitFor();
        await editor.press("Escape");
      }

      // Explicit expansion focuses the prompt; editing never deletes canvas nodes.
      await body.click({ position: { x: 8, y: 8 } });
      await page.getByRole("button", { name: "展开会话框", exact: true }).click();
      const dock = page.locator(".cw-composer-dock");
      await until(() =>
        dock.evaluate(
          (el) =>
            el.querySelector('[contenteditable="true"]') ===
            document.activeElement,
        ),
      );
      await page.keyboard.insertText("prompt");
      await page.keyboard.press("Backspace");
      assert.equal(await page.locator(".react-flow__node").count(), 3);
      await page.keyboard.press("Escape");
      assert.equal(await dock.getAttribute("data-expanded"), "false");
      await body.click({ position: { x: 8, y: 8 } });
      await until(async () =>
        (await state()).generationSpecs.some(
          (spec) => spec.id === specId && spec.prompt === "promp",
        ),
      );
      await saved();

      if (kind === "文本") {
        // Hold one save in flight while several debounce windows elapse.
        let release;
        const gate = new Promise((resolve) => {
          release = resolve;
        });
        const writes = [];
        const routePattern = `**${path}/commands`;
        await page.route(routePattern, async (route) => {
          writes.push(route.request().postDataJSON());
          if (writes.length === 1) {
            await gate;
          }
          await route.continue();
        });
        const x = (await state()).canvasItems.find(
          (item) => item.id === original.id,
        ).position.x;
        try {
          await page.keyboard.press("ArrowRight");
          await until(() => writes.length > 0);
          for (let i = 0; i < 4; i++) {
            await page.keyboard.press("ArrowRight");
            await page.waitForTimeout(600);
          }
        } finally {
          release();
        }
        await until(
          async () =>
            (await state()).canvasItems.find((item) => item.id === original.id)
              .position.x ===
            x + 5,
        );
        await saved();
        assert.equal(
          writes.length,
          2,
          "Only the active and latest queued automatic save should be sent",
        );
        await page.unroute(routePattern);

        // A definitive lock timeout retries the same command, then confirms save.
        const retries = [];
        await page.route(routePattern, async (route) => {
          retries.push(route.request().postData());
          if (retries.length === 1)
            await route.fulfill({
              status: 409,
              contentType: "application/json",
              body: JSON.stringify({
                detail: "项目存储正忙，请稍后重试。",
                code: "storage_busy",
              }),
            });
          else await route.continue();
        });
        await page.keyboard.press("ArrowRight");
        await until(
          async () =>
            (await state()).canvasItems.find((item) => item.id === original.id)
              .position.x ===
            x + 6,
        );
        await saved();
        assert.equal(retries.length, 2);
        assert.equal(retries[0], retries[1]);
        assert.equal(await page.getByText(/保存失败/).count(), 0);
        await page.unroute(routePattern);
      }
      checked.push(kind);
    }
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        checked,
        selectionShortcuts: true,
        explicitTextEditing: true,
        expandedPromptFocus: true,
        autosaveCoalesced: true,
        storageBusyRetry: true,
        errors,
      }),
    );
  } finally {
    await browser.close();
  }
});
