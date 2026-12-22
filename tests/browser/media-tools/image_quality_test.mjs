import test from "node:test";
import { addCanvasNode } from "../canvas_creation.mjs";
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchBrowser } from "../engine.mjs";
import { chooseGenerationModel } from "../providers/model_picker.mjs";
import { execFileSync } from "node:child_process";

test("image_quality_test", async () => {
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  const output = process.env.CREATION_SCREENSHOTS ?? "output/playwright";
  async function call(path, body) {
    const response = await fetch(api + path, {
      headers: { "X-OpenDirector-Request": "1", "Content-Type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  async function until(check) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const result = await check();
      if (result) return result;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error("Expected quality, frozen job, or result was not observed");
  }
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  await call("/api/creation-test-gate", { open: true });
  await mkdir(output, { recursive: true });
  const browser = await launchBrowser();
  const errors = [];
  try {
    for (const locale of ["zh-CN", "en-US"]) {
      const labels = locale === "zh-CN" ? {
        saved: "已保存到本机", nodeType: "图片",
        prompt: "生成提示词", parameters: "生成参数", panel: "生成参数设置",
        close: "关闭参数", quality: "图片质量", values: ["自动", "低", "中", "高"],
        generate: "提交生成",
      } : {
        saved: "Saved on this device", nodeType: "Image",
        prompt: "Prompt", parameters: "Generation settings", panel: "Generation settings",
        close: "Close settings", quality: "Image quality", values: ["Auto", "Low", "Medium", "High"],
        generate: "Generate",
      };
      const models = [];
      for (const modelId of ["gpt-image-2", "quality-compatible-fixture"]) {
        models.push(await call("/api/model-configs", {
          kind: "image", modelId, url: "http://127.0.0.1:12345/v1",
          apiKey: "", connectionType: "self_hosted", authMode: "none", protocol: "openai",
        }));
      }
      const id = crypto.randomUUID();
      await call(`/api/creation/projects/${id}/commands`, {
        commandId: crypto.randomUUID(), projectId: id,
        type: "project.create", payload: { name: `Image quality ${locale} ${id.slice(0, 8)}` },
      });
      const state = () => call(`/api/creation/projects/${id}`);
      const page = await browser.newPage({ locale, viewport: { width: 1600, height: 1100 } });
      await page.addInitScript((locale) => {
        localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
        localStorage.setItem("opendirector.locale.v1", locale);
      }, locale);
      page.on("pageerror", (error) => errors.push(error.message));
      page.setDefaultTimeout(15000);
      try {
        await page.goto(`${base}/ai-tool/ai-canvas/${id}`);
        await page.getByText(labels.saved, { exact: true }).waitFor();
        await addCanvasNode(page, labels.nodeType);
        await chooseGenerationModel(page, `config:${models[0].id}`);
        await page.getByRole("textbox", { name: labels.prompt, exact: true }).fill("A lighthouse by the sea");
        const open = () => page.getByRole("button", { name: labels.parameters, exact: true }).click();
        const panel = page.getByRole("dialog", { name: labels.panel });
        const qualityButton = (value) => panel.getByRole("button", { name: `${labels.quality} ${value}`, exact: true });
        const close = () => page.getByRole("button", { name: labels.close, exact: true }).click();
        await open();
        for (const value of labels.values) await qualityButton(value).waitFor();
        assert.equal(await qualityButton(labels.values[0]).getAttribute("aria-pressed"), "true");
        await qualityButton(labels.values[3]).click();
        await until(async () => (await state()).generationSpecs[0]?.parameters.quality === "high");
        await page.screenshot({ path: `${output}/image-quality-${locale}.png` });
        if (locale === "zh-CN") {
          await page.getByRole("button", { name: "EN", exact: true }).click();
          if (!(await page.getByRole("dialog", { name: "Generation settings", exact: true }).isVisible()))
            await page.getByRole("button", { name: "Generation settings", exact: true }).click();
          await page.getByRole("button", { name: "Image quality High", exact: true }).waitFor();
          assert.equal(await page.getByRole("button", { name: "Image quality High", exact: true }).getAttribute("aria-pressed"), "true");
          await page.getByRole("button", { name: "中文", exact: true }).click();
          if (!(await panel.isVisible())) await open();
          await qualityButton(labels.values[3]).waitFor();
        }
        await close();
        await page.reload();
        await page.getByText(labels.saved, { exact: true }).waitFor();
        await page.locator(".react-flow__node").first().click();
        await open();
        assert.equal(await qualityButton(labels.values[3]).getAttribute("aria-pressed"), "true");
        await close();
        await page.getByRole("button", { name: labels.generate, exact: true }).click();
        await until(async () => (await state()).jobs[0]?.status === "succeeded");
        const snapshot = await state();
        const job = snapshot.jobs[0];
        assert.equal(job.inputSnapshot.spec.parameters.quality, "high");
        assert.equal(job.execution.quality, "high");
        assert.equal(job.adapterParameters.quality, "high");
        assert.equal(job.adopted, true);
        const sent = (await call("/api/creation-test-health")).calls.find((call) => call.id === job.id);
        assert.equal(sent.parameters.quality, "high");
        const asset = snapshot.assets.find((asset) => asset.id === job.asset.assetId);
        assert.equal(asset.metadata.mimeType, "image/png");
        assert.ok(asset.metadata.width > 0 && asset.metadata.height > 0);
        await page.locator(".react-flow__node img").first().evaluate((image) => image.decode());
        await chooseGenerationModel(page, `config:${models[1].id}`);
        await until(async () => {
          const spec = (await state()).generationSpecs[0];
          return spec.modelConfigId === models[1].id && spec.parameters.quality === undefined;
        });
        await open();
        assert.equal(await panel.getByRole("button", { name: new RegExp(`^${labels.quality} `) }).count(), 0);
        await close();
        await chooseGenerationModel(page, `config:${models[0].id}`);
        await open();
        assert.equal(await qualityButton(labels.values[0]).getAttribute("aria-pressed"), "true");
        await qualityButton(labels.values[3]).click();
        await until(async () => (await state()).generationSpecs[0]?.parameters.quality === "high");
        await qualityButton(labels.values[0]).click();
        await until(async () => (await state()).generationSpecs[0]?.parameters.quality === undefined);
        await close();
        await chooseGenerationModel(page, `config:${models[1].id}`);
        await until(async () => (await state()).generationSpecs[0]?.modelConfigId === models[1].id);
        await open();
        assert.equal(await panel.getByRole("button", { name: new RegExp(`^${labels.quality} `) }).count(), 0);
        await close();
        await page.getByRole("button", { name: labels.generate, exact: true }).click();
        await until(async () => (await state()).jobs.length === 2 && (await state()).jobs[1]?.status === "succeeded");
        const after = await state();
        assert.equal(after.jobs[0].inputSnapshot.spec.parameters.quality, "high");
        assert.equal(after.jobs[1].adapterParameters.quality, undefined);
        await page.reload();
        await page.getByText(labels.saved, { exact: true }).waitFor();
        assert.equal((await state()).jobs.length, 2);
        console.log(`PASS ${locale}: quality controls, save/reopen, frozen request, real PNG, Auto and compatible model`);
      } catch (error) {
        await page.screenshot({ path: `${output}/image-quality-${locale}-failure.png`, fullPage: true }).catch(() => {});
        throw error;
      } finally {
        await page.close();
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
});

test("image_model_setup", async () => {
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = { "X-OpenDirector-Request": "1" };
  const browser = await launchBrowser();
  const page = await browser.newPage({
    locale: "en-US",
    viewport: { width: 1440, height: 1000 },
  });
  page.setDefaultTimeout(10000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const selectImage = () =>
    page.locator(".react-flow__node").click({ position: { x: 50, y: 60 } });

  try {
    const health = await page.request.get(base + "/api/creation-test-health", {
      headers,
    });
    assert.equal((await health.json()).isolated, true);
    const projectId = crypto.randomUUID();
    const project = base + "/api/creation/projects/" + projectId;
    const create = await page.request.post(project + "/commands", {
      headers,
      data: {
        projectId,
        commandId: crypto.randomUUID(),
        type: "project.create",
        payload: { name: "Image model setup " + projectId },
      },
    });
    assert.ok(create.ok(), await create.text());
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    const connected = new Map();
    await page.route("**/api/model-configs", (route) =>
      route.fulfill({ json: [] }),
    );
    await page.route("**/api/tools", async (route) => {
      const response = await route.fetch();
      const catalog = await response.json();
      for (const preset of catalog.modelSetup) {
        preset.available = connected.has(preset.capability);
        catalog.capabilities[preset.capability] = preset.available
          ? [connected.get(preset.capability)]
          : [];
      }
      catalog.selectionPreview = { available: connected.has("image.segment") };
      for (const tool of catalog.tools) {
        if (!["smart-edit", "layer-decompose"].includes(tool.id)) continue;
        for (const key of Object.keys(tool.models)) {
          tool.models[key] = connected.has(key) ? [connected.get(key)] : [];
          tool.available = connected.has(key);
        }
      }
      await route.fulfill({ response, json: catalog });
    });
    const models = {
      "image.segment": "facebook/sam3",
      "image.edit": "Qwen/Qwen-Image-2.1",
    };
    await page.route("**/api/model-configs/discover-tool", (route) => {
      const {
        capabilities: [capability],
      } = route.request().postDataJSON();
      return route.fulfill({
        json: {
          models: Object.values(models),
          compatible: { [capability]: [models[capability]] },
        },
      });
    });
    await page.route("**/api/model-configs/connect-tool", async (route) => {
      const { capability, modelId } = route.request().postDataJSON();
      const model = { id: crypto.randomUUID(), label: modelId };
      connected.set(capability, model);
      await route.fulfill({ json: model });
    });
    await page.goto(base + "/ai-tool/ai-canvas/" + projectId);
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    const buffer = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=navy:s=320x240",
      "-frames:v",
      "1",
      "-f",
      "image2pipe",
      "-c:v",
      "png",
      "pipe:1",
    ]);
    await page
      .getByLabel("Choose local asset files", { exact: true })
      .setInputFiles({
        name: "source.png",
        mimeType: "image/png",
        buffer,
      });
    const image = page.locator(".react-flow__node img");
    await image.waitFor();
    await image.evaluate((element) => element.decode());
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    const edit = button("Connect image model");
    const segment = button("Connect selection model");
    const connectModel = button("Connect model");
    const generate = button("Generate");
    await selectImage();
    await button("Tools").click();
    await page.getByRole("menuitem", { name: "Smart upscale" }).click();
    await edit.waitFor();
    assert.ok(await generate.isDisabled());
    await button("Upscale").click();
    await edit.waitFor({ state: "hidden" });
    await page.locator(".iae-generate:enabled").waitFor();
    assert.ok(await page.locator(".iae-generate").isEnabled());
    await button("Close editor").click();
    await page.waitForFunction(async ({ project, headers }) => {
      const response = await fetch(project, { headers });
      if (!response.ok) return false;
      const state = await response.json();
      const source = state.canvasItems.find((item) => item.kind === "image");
      const attached = source?.editors?.find((item) => item.kind === "media_edit");
      const draft = state.editorDocuments.find((item) => item.id === attached?.id);
      return draft?.data.tool === "image-hd" && draft.data.parameters.kind === "normal";
    }, { project, headers });
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await selectImage();
    await button("Tools").click();
    await page.getByRole("menuitem", { name: "Smart upscale" }).click();
    await button("Upscale").waitFor();
    assert.equal(await button("Upscale").getAttribute("aria-pressed"), "true");
    await button("Close editor").click();

    await selectImage();
    await button("Tools").click();
    await page.getByRole("menuitem", { name: "Split layers" }).click();
    await edit.click();
    await page.getByRole("group", { name: "SAM 3", exact: true }).waitFor();
    await button("Back").click();
    await edit.waitFor();
    await edit.press("Escape");

    await selectImage();
    await button("Smart edit").click();
    const prompt = page.getByPlaceholder("Describe how this image should change");
    await prompt.fill("Turn the selected area green");
    await button("Selection").click();
    const mask = page.getByLabel("Paint a selection mask on the source image");
    await mask.hover();
    const rect = await mask.boundingBox();
    await page.mouse.move(rect.x + rect.width * 0.2, rect.y + rect.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width * 0.5, rect.y + rect.height * 0.6, {
      steps: 8,
    });
    await page.mouse.up();
    await button("Selection · selected").waitFor();
    const pixels = () => mask.evaluate((canvas) => canvas.toDataURL());
    const before = await pixels();
    async function connect(entry, modelId) {
      await entry.click();
      await connectModel.click();
      await page
        .getByLabel("Service URL", { exact: true })
        .fill("http://127.0.0.1:19101/v1");
      await button("Check service").click();
      const compatible = page.getByRole("combobox", {
        name: "Compatible models",
        exact: true,
      });
      assert.equal(await compatible.inputValue(), modelId);
      await button("Connect and continue").click();
      await prompt.waitFor();
      assert.equal(await prompt.inputValue(), "Turn the selected area green");
      assert.equal(await pixels(), before);
    }
    await connect(segment, "facebook/sam3");
    assert.ok(await generate.isDisabled());
    assert.ok(
      await button("Detect and box the subject automatically").isEnabled(),
    );
    await connect(edit, "Qwen/Qwen-Image-2.1");
    assert.ok(await page.locator(".iae-generate").isEnabled());
    assert.deepEqual([...connected.keys()], ["image.segment", "image.edit"]);
    const tasks = await page.request.get(project + "/tool-tasks", { headers });
    assert.deepEqual((await tasks.json()).tasks, []);
  } catch (error) {
    console.error((await page.locator("body").innerText()).slice(-850));
    throw error;
  } finally {
    await browser.close();
  }
});

test("video_model_guide", async () => {
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = { "X-OpenDirector-Request": "1" };
  const browser = await launchBrowser();
  const page = await browser.newPage({
    locale: "zh-CN",
    viewport: { width: 1800, height: 900 },
  });
  page.setDefaultTimeout(6000);
  const button = (name) => page.getByRole("button", { name, exact: true });
  try {
    const health = await page.request.get(base + "/api/creation-test-health", {
      headers,
    });
    assert.equal((await health.json()).isolated, true);
    const projectId = crypto.randomUUID();
    const project = base + "/api/creation/projects/" + projectId;
    const create = await page.request.post(project + "/commands", {
      headers,
      data: {
        projectId,
        commandId: crypto.randomUUID(),
        type: "project.create",
        payload: { name: "Video model guide " + projectId },
      },
    });
    assert.ok(create.ok(), await create.text());
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    const connected = new Set();
    const capabilities = {
      "video.edit": "视频局部重绘",
      "video.matting": "视频抠像",
      "video.motion_capture": "深度动作捕捉",
      "video.camera": "相机与场景估计",
      "video.body_capture": "三维人体重建",
    };
    await page.route("**/api/tools", async (route) => {
      const response = await route.fetch();
      const catalog = await response.json();
      for (const tool of catalog.tools) {
        if (
          ![
            "video-edit",
            "video-partial-reshoot",
            "video-subtitle-erasure",
            "video-matting",
            "video-depth-capture",
            "video-structure-reference",
            "video-blockout",
          ].includes(tool.id)
        )
          continue;
        const missing = [];
        for (const key of Object.keys(tool.models)) {
          tool.models[key] = connected.has(key) ? [{ id: key, label: key }] : [];
          if (!connected.has(key)) missing.push(capabilities[key]);
        }
        tool.available = missing.length === 0;
        tool.reason = tool.available
          ? undefined
          : `需要接入具备「${missing.join("、")}」能力的模型。`;
      }
      await route.fulfill({ response, json: catalog });
    });
    const samService = {
      id: crypto.randomUUID(),
      kind: "video",
      modelId: "facebook/sam3",
      url: "http://127.0.0.1:18631/v1",
      protocol: "vllm_omni_segmentation",
      connectionType: "api",
      authMode: "none",
      proxyMode: "direct",
    };
    await page.route("**/api/model-configs", (route) =>
      route.fulfill({ json: [samService] }),
    );
    const offered = {
      "video.matting": ["facebook/sam3", "sam-alias"],
      "video.camera": ["depth-anything/DA3-LARGE-1.1"],
      "video.body_capture": ["jetjodh/sam-3d-body-dinov3"],
    };
    const probes = [];
    await page.route("**/api/model-configs/discover-tool", async (route) => {
      const data = route.request().postDataJSON();
      probes.push(data);
      if (data.url?.endsWith("/offline")) {
        await route.fulfill({ status: 400, json: { detail: "Service offline" } });
        return;
      }
      const compatible = Object.fromEntries(
        data.capabilities.map((key) => [key, offered[key] ?? []]),
      );
      const models = [
        ...new Set(["facebook/sam3", ...Object.values(compatible).flat()]),
      ];
      await route.fulfill({ json: { models, compatible } });
    });
    const attempts = [];
    await page.route("**/api/model-configs/connect-tool", async (route) => {
      const data = route.request().postDataJSON();
      attempts.push(data.capability);
      if (
        data.capability === "video.body_capture" &&
        attempts.filter((id) => id === data.capability).length === 1
      ) {
        await route.fulfill({
          status: 400,
          json: { detail: "Model not listed" },
        });
      } else {
        connected.add(data.capability);
        await route.fulfill({ json: { id: data.capability } });
      }
    });
    await page.goto(base + "/ai-tool/ai-canvas/" + projectId);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const buffer = execFileSync("ffmpeg", [
      "-v",
      "error",
      "-f",
      "lavfi",
      "-i",
      "color=c=blue:s=160x96:r=10:d=1",
      "-c:v",
      "libx264",
      "-movflags",
      "frag_keyframe+empty_moov",
      "-f",
      "mp4",
      "pipe:1",
    ]);
    await page
      .getByLabel("选择本地素材文件", { exact: true })
      .setInputFiles({
        name: "source.mp4",
        mimeType: "video/mp4",
        buffer,
      });
    const selectVideo = () =>
      page.locator(".react-flow__node").click({ position: { x: 40, y: 60 } });
    const guide = button("Connect video model");
    const group = (name) => page.getByRole("group", { name, exact: true });
    const url = "http://127.0.0.1:19097/v1";
    const check = button("Connect and continue");
    const probe = button("Check service");
    const choices = (parent) =>
      parent.getByRole("combobox", { name: "Compatible models", exact: true });
    async function newService(parent) {
      const service = parent.getByRole("combobox", {
        name: "Service",
        exact: true,
      });
      if (await service.count()) await service.selectOption("");
      await parent.getByLabel("Service URL", { exact: true }).fill(url);
    }
    const closeEditor = () =>
      page
        .locator(".cw-video-action-editor")
        .getByRole("button", { name: /^Close / })
        .click();
    async function startSetup() {
      await guide.waitFor();
      assert.ok(await button("Generate").isDisabled());
      await page
        .getByRole("status")
        .filter({ hasText: "Setup needed" })
        .waitFor();
      await guide.click();
      await button("Connect model").first().waitFor();
      assert.equal(await button("Add service").count(), 0);
    }
    async function ready() {
      await page
        .getByRole("status")
        .filter({ hasText: "Ready to submit" })
        .waitFor();
      assert.ok(await button("Generate").isEnabled());
      assert.equal(await guide.count(), 0);
    }

    const toolbar = page.locator(".cw-selection-toolbar");
    const category = (name) => toolbar.getByRole("button", { name, exact: true });
    const item = (name) => page.getByRole("menuitem", { name, exact: true });
    async function pending(section, title) {
      await category(section).click();
      await item(title).getByText("Setup needed", { exact: true }).waitFor();
      await item(title).click();
      await button("Connect model").first().waitFor();
    }

    await selectVideo();
    await category("增强与音频").press("ArrowDown");
    await item("补帧").waitFor();
    await page.keyboard.press("Escape");
    await category("增强与音频").click();
    assert.equal(await item("应用遮罩").count(), 0);
    await item("结构参考与主体深度").click();
    await button("返回").click();
    await page.getByLabel("输出类型", { exact: true }).selectOption("subject-depth");
    assert.equal(await page.getByLabel("输出类型", { exact: true }).inputValue(), "subject-depth");
    await page
      .locator(".cw-video-action-editor")
      .getByRole("button", { name: /^关闭/ })
      .click();
    await selectVideo();
    await category("增强与音频").click();
    await item("局部重拍").getByText("待接入", { exact: true }).waitFor();
    await item("局部重拍").click();
    await button("接入模型").click();
    await page.getByLabel("服务地址", { exact: true }).fill(url);
    await button("检测服务").click();
    await page.getByText(/未找到兼容模型/).waitFor();
    await button("返回").click();
    await page
      .locator(".cw-video-action-editor")
      .getByRole("button", { name: /^关闭/ })
      .click();
    await selectVideo();
    await button("EN").click();
    await category("Cut & crop").waitFor();
    assert.equal(await category("Tools").count(), 0);
    const sections = {
      "Cut & crop": [
        "Trim duration",
        "Crop video frame",
        "Capture first frame",
        "Capture last frame",
        "Capture custom frame",
      ],
      "Enhance & audio": [
        "Smart upscale",
        "Frame interpolation",
        "Compress Video",
        "Extend video",
        "Partial reshoot",
        "Video edit",
        "Erase subtitles",
        "Video matting",
        "Depth video",
        "Structure & subject depth",
        "3D blockout",
        "Extract audio",
        "Separate tracks",
        "Transcribe speech",
      ],
    };
    for (const [section, titles] of Object.entries(sections)) {
      await category(section).click();
      await item(titles[0]).waitFor();
      assert.equal(await page.getByRole("menuitem").count(), titles.length);
      for (const title of titles)
        assert.equal(await item(title).count(), 1, title);
      await page.keyboard.press("Escape");
    }
    await page.setViewportSize({ width: 480, height: 760 });
    await button("Show canvas").click();
    await category("Enhance & audio").press("ArrowDown");
    await item("Extract audio").waitFor();
    await item("Transcribe speech").waitFor();
    assert.ok(
      await toolbar.evaluate((bar) => bar.scrollWidth <= bar.clientWidth),
    );
    await page.keyboard.press("Escape");
    await page.setViewportSize({ width: 1800, height: 900 });
    await category("Enhance & audio").waitFor();
    for (const title of ["Video edit", "Partial reshoot", "Erase subtitles"]) {
      await pending("Enhance & audio", title);
      await group("MiniMax H3").waitFor();
      assert.equal(await page.getByLabel("Model ID", { exact: true }).count(), 0);
      assert.equal(await button("Fetch models").count(), 0);
      assert.equal(
        await page.getByLabel("Service URL", { exact: true }).count(),
        0,
      );
      if (title === "Partial reshoot") {
        await button("Connect model").click();
        const service = page.getByRole("combobox", {
          name: "Service",
          exact: true,
        });
        assert.equal(await service.inputValue(), "");
        await service.selectOption(samService.id);
        await page.getByText(/No compatible models/).waitFor();
        assert.deepEqual(probes.at(-1), {
          capabilities: ["video.edit"],
          configId: samService.id,
        });
        assert.equal(await choices(page).count(), 0);
        assert.equal(await check.and(page.locator(":enabled")).count(), 0);
        assert.deepEqual(attempts, []);
      }
      await button("Back").click();
      await closeEditor();
      await selectVideo();
    }
    await pending("Enhance & audio", "Depth video");
    await group("Video Depth Anything Small").waitFor();
    await button("Advanced settings").click();
    await button("Add service").waitFor();
    assert.equal(await button("Video").getAttribute("aria-pressed"), "true");
    await button("Close settings").click();
    await button("Back").click();
    await closeEditor();

    await selectVideo();
    await pending("Enhance & audio", "Video matting");
    await button("Back").click();
    const subject = page.getByRole("textbox", { name: "Subjects to matte" });
    await subject.fill("runner");
    await startSetup();
    await button("Connect model").click();
    await newService(page);
    const key = page.getByLabel("API key (optional)", { exact: true });
    const address = page.getByLabel("Service URL", { exact: true });
    await address.fill(url + "/offline");
    await probe.click();
    await page
      .getByRole("alert")
      .filter({ hasText: "Service offline" })
      .waitFor();
    await address.fill(url);
    await key.fill("draft-key");
    await probe.click();
    await choices(page).selectOption("sam-alias");
    await address.fill(url + "/other");
    assert.equal(await key.inputValue(), "");
    assert.equal(await choices(page).count(), 0);
    await probe.click();
    await choices(page).selectOption("facebook/sam3");
    await check.click();
    await ready();
    assert.equal(await subject.inputValue(), "runner");
    await closeEditor();
    await selectVideo();
    await pending("Enhance & audio", "Structure & subject depth");
    assert.equal(await group("SAM 3").count(), 0);
    await group("Video Depth Anything Small").waitFor();
    await button("Back").click();
    await page.getByLabel("Output", { exact: true }).selectOption("subject-depth");
    assert.equal(await page.getByLabel("Output", { exact: true }).inputValue(), "subject-depth");
    await closeEditor();

    await selectVideo();
    await pending("Enhance & audio", "3D blockout");
    assert.equal(await group("SAM 3").count(), 0);
    const camera = group("Depth Anything 3");
    const body = group("SAM 3D Body");
    await page.getByLabel("Use one service for all models").check();
    await newService(camera);
    await key.fill("shared-key");
    await probe.click();
    await choices(body).waitFor();
    assert.equal(await choices(camera).inputValue(), offered["video.camera"][0]);
    assert.equal(
      await choices(body).inputValue(),
      offered["video.body_capture"][0],
    );
    assert.equal(
      await choices(camera).locator('option[value="facebook/sam3"]').count(),
      0,
    );
    assert.deepEqual(probes.at(-1).capabilities.sort(), [
      "video.body_capture",
      "video.camera",
    ]);
    await check.click();
    await page.getByRole("alert").first().waitFor();
    await camera.waitFor({ state: "hidden" });

    assert.equal(
      await body.getByLabel("Service URL", { exact: true }).inputValue(),
      url,
    );
    assert.equal(await key.inputValue(), "shared-key");
    await body.getByLabel("Service URL", { exact: true }).fill(url + "/retry");
    assert.equal(await key.inputValue(), "");
    assert.equal(await choices(body).count(), 0);
    await probe.click();
    await check.click();
    await ready();
    await closeEditor();
    await selectVideo();
    await category("Enhance & audio").click();
    await item("3D blockout").waitFor();
    assert.equal(await item("3D blockout").getByText("Setup needed").count(), 0);
    await page.keyboard.press("Escape");
    await pending("Enhance & audio", "Video edit");
    assert.deepEqual(attempts, [
      "video.matting",
      "video.camera",
      "video.body_capture",
      "video.body_capture",
    ]);
    const tasks = await page.request.get(project + "/tool-tasks", { headers });
    assert.deepEqual((await tasks.json()).tasks, []);
  } catch (error) {
    console.error((await page.locator("body").innerText()).slice(-650));
    throw error;
  } finally {
    await browser.close();
  }
});

test("tool_drafts", async () => {
  /** Saved parameters and real PNG mask -> fixed tool input -> editable output. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  async function call(path, body) {
    const response = await fetch(api + path, {
      headers: {
        "X-OpenDirector-Request": "1",
        "Content-Type": "application/json",
      },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    projectId,
    commandId: crypto.randomUUID(),
    type: "project.create",
    payload: { name: "Tool draft " + projectId.slice(0, 8) },
  });
  const state = () => call(`/api/creation/projects/${projectId}`);
  const tasks = async () =>
    (await call(`/api/creation/projects/${projectId}/tool-tasks`)).tasks;
  async function until(read, predicate, label) {
    const deadline = Date.now() + 20000;
    while (Date.now() < deadline) {
      const value = await read();
      if (predicate(value)) return value;
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    throw new Error("Timed out: " + label);
  }
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1100 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() =>
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
  );
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const saved = () => page.getByText("已保存到本机", { exact: true }).waitFor();
  const prompt = () => page.getByPlaceholder("描述希望怎样修改这张图片");
  async function open(id) {
    await page.locator(".cw-workspace").focus();
    await page.keyboard.press("Shift+1");
    await page.waitForTimeout(300);
    const node = page.locator(`.react-flow__node[data-id="${id}"]`);
    const rect = await node.boundingBox();
    await node.click({ position: { x: rect.width * 0.4, y: rect.height * 0.4 } });
    await page.getByRole("button", { name: "智能改图", exact: true }).click();
    await prompt().waitFor();
  }
  try {
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}`);
    await saved();
    await addCanvasNode(page, "图片");
    await chooseGenerationModel(page, { label: "fixture-image" });
    await page
      .getByRole("textbox", { name: "生成提示词", exact: true })
      .fill("Source pixels for selection");
    await page.getByRole("button", { name: "提交生成", exact: true }).click();
    let snapshot = await until(
      state,
      (s) => s.jobs[0]?.status === "succeeded",
      "source generation",
    );
    const source = snapshot.canvasItems[0];
    await page.waitForFunction((id) => {
      const img = document.querySelector(
        `.react-flow__node[data-id="${id}"] img.cw-image-preview`,
      );
      return img?.complete && img.naturalWidth === 320;
    }, source.id);
    await saved();
    await open(source.id);
    await prompt().fill("Make the selected region green");
    await page.getByRole("button", { name: "局部选区", exact: true }).click();
    const drawing = page.locator("canvas.iae-ink-mask");
    await drawing.waitFor();
    const rect = await drawing.boundingBox();
    await page.mouse.move(rect.x + rect.width * 0.25, rect.y + rect.height * 0.4);
    await page.mouse.down();
    await page.mouse.move(rect.x + rect.width * 0.5, rect.y + rect.height * 0.6, {
      steps: 12,
    });
    await page.mouse.up();
    snapshot = await until(
      state,
      (s) =>
        s.editorDocuments.some(
          (d) => d.kind === "media_edit" && d.data.selection?.mask,
        ),
      "saved mask",
    );
    const draft = snapshot.editorDocuments.find((d) => d.kind === "media_edit");
    assert.equal(draft.data.parameters.prompt, "Make the selected region green");
    assert.deepEqual(draft.data.sourceItems, [source.id]);
    assert.deepEqual(
      [draft.data.selection.width, draft.data.selection.height],
      [320, 240],
    );
    const maskId = draft.data.selection.mask.assetId;
    const maskPixels = await page.evaluate(
      async ({ projectId, maskId }) => {
        const { creationClient } = await import("/src/backend/creationClient.ts");
        const src = await creationClient(projectId).mediaUrl(maskId);
        const img = new Image();
        img.src = src;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width;
        canvas.height = img.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(img, 0, 0);
        const pixels = ctx.getImageData(0, 0, img.width, img.height).data;
        return {
          width: img.width,
          height: img.height,
          selected: Array.from(pixels).filter((v, i) => i % 4 === 0 && v > 128)
            .length,
        };
      },
      { projectId, maskId },
    );
    assert.equal(maskPixels.width, 320);
    assert.equal(maskPixels.height, 240);
    assert.ok(maskPixels.selected > 0 && maskPixels.selected < 320 * 240);
    await page.getByRole("button", { name: "关闭编辑", exact: true }).click();
    await saved();
    await page.reload();
    await saved();
    await open(source.id);
    assert.equal(await prompt().inputValue(), "Make the selected region green");
    await page
      .getByRole("button", { name: "局部选区 · 已选", exact: true })
      .waitFor();
    await page.locator(".iae-generate").click();
    const accepted = (
      await until(
        tasks,
        (rows) => rows.length === 1 && rows[0].status === "succeeded",
        "tool result",
      )
    )[0];
    assert.equal(accepted.draftSnapshot.data.selection.mask.assetId, maskId);
    assert.deepEqual(
      accepted.sourceAssetIds,
      draft.data.sources.map((r) => r.assetId),
    );
    await until(
      tasks,
      (rows) => rows[0].placement === "placed",
      "automatic adoption",
    );
    snapshot = await state();
    assert.equal(
      snapshot.jobs.length,
      1,
      "tools do not fabricate generation jobs",
    );
    assert.equal(
      snapshot.references.length,
      0,
      "tool provenance is not generation reference",
    );
    const output = accepted.outputs[0];
    const asset = snapshot.assets.find((a) => a.id === output.id);
    assert.equal(asset.provenance.toolTaskId, accepted.id);
    assert.ok(asset.provenance.sources.some((r) => r.assetId === maskId));
    await page.reload();
    await saved();
    await open(output.canvasItemId);
    assert.equal(await prompt().inputValue(), "Make the selected region green");
    await page.getByRole("button", { name: "局部选区", exact: true }).waitFor();
    await prompt().fill("Continue editing the actual output");
    await page.getByRole("button", { name: "关闭编辑", exact: true }).click();
    await saved();
    snapshot = await until(
      state,
      (s) =>
        s.editorDocuments.some(
          (d) =>
            d.kind === "media_edit" &&
            d.data.parameters.prompt === "Continue editing the actual output",
        ),
      "continued draft",
    );
    const next = snapshot.editorDocuments.find(
      (d) =>
        d.kind === "media_edit" && d.data.sourceItems[0] === output.canvasItemId,
    );
    assert.equal(next.data.sources[0].assetId, output.id);
    assert.equal(next.data.selection?.mask ?? null, null);
    assert.equal(
      (await tasks())[0].draftSnapshot.data.parameters.prompt,
      "Make the selected region green",
    );
    await page.reload();
    await saved();
    await open(output.canvasItemId);
    assert.equal(
      await prompt().inputValue(),
      "Continue editing the actual output",
    );
    // Continuing a result retains selection mode, but never reuses the old mask.
    await page
      .getByText("请先涂抹或识别需要修改的区域", { exact: true })
      .waitFor();
    assert.equal(await page.locator(".iae-generate").isDisabled(), true);
    assert.equal((await tasks()).length, 1);
    const continuedDrawing = page.locator("canvas.iae-ink-mask");
    await continuedDrawing.waitFor();
    const continuedRect = await continuedDrawing.boundingBox();
    await page.mouse.move(
      continuedRect.x + continuedRect.width * 0.55,
      continuedRect.y + continuedRect.height * 0.3,
    );
    await page.mouse.down();
    await page.mouse.move(
      continuedRect.x + continuedRect.width * 0.7,
      continuedRect.y + continuedRect.height * 0.55,
      { steps: 12 },
    );
    await page.mouse.up();
    snapshot = await until(
      state,
      (s) => s.editorDocuments.some((d) => d.id === next.id && d.data.selection?.mask),
      "saved selection for continued output",
    );
    const continued = snapshot.editorDocuments.find((d) => d.id === next.id);
    const continuedMaskId = continued.data.selection.mask.assetId;
    assert.equal(continued.data.selection.source.assetId, output.id);
    assert.notEqual(continuedMaskId, maskId);
    await until(
      () => page.locator(".iae-generate").isEnabled(),
      Boolean,
      "continued selection ready",
    );
    // Lose both acceptance and immediate lookup; reload and explicitly retry.
    // The browser must resend the original intent, not create another paid task.
    const sent = [];
    let lookupLost = false;
    const path = `**/creation/projects/${projectId}/tool-tasks`;
    const lookupPath = path + "/*";
    await page.route(path, async (route) => {
      if (route.request().method() !== "POST") return route.continue();
      sent.push(route.request().postDataJSON());
      if (sent.length === 1) {
        await route.fetch();
        await route.abort("failed");
      } else await route.continue();
    });
    await page.route(lookupPath, async (route) => {
      if (route.request().method() === "GET") {
        lookupLost = true;
        await route.abort("failed");
      } else await route.continue();
    });
    // The continued draft keeps selection mode and no mask, which disables
    // generate. Mark mode is the whole-image edit this retry is asserting.
    await page
      .locator(".iae-segment")
      .getByRole("button", { name: "标记", exact: true })
      .click();
    const annotation = page.locator("canvas.iae-ink");
    await annotation.waitFor();
    const mark = await annotation.boundingBox();
    await page.mouse.move(mark.x + mark.width * 0.35, mark.y + mark.height * 0.45);
    await page.mouse.down();
    await page.mouse.move(mark.x + mark.width * 0.55, mark.y + mark.height * 0.55, { steps: 6 });
    await page.mouse.up();
    await page.locator(".iae-generate").click();
    await until(async () => lookupLost, Boolean, "lost task lookup");
    await page.reload();
    await saved();
    await page.unroute(lookupPath);
    await until(
      tasks,
      (rows) =>
        rows.length === 2 && rows.every((row) => row.status === "succeeded"),
      "accepted original attempt",
    );
    const annotationId = sent[0].annotationAssetId;
    assert.ok(annotationId, "painted annotation was uploaded before submission");
    const annotationAsset = (await state()).assets.find((asset) => asset.id === annotationId);
    assert.equal(annotationAsset?.metadata.mimeType, "image/png");
    const annotationResponse = await fetch(
      `${api}/api/creation/projects/${projectId}/assets/${annotationId}/content`,
      { headers: { "X-OpenDirector-Request": "1" } },
    );
    assert.ok(annotationResponse.ok);
    const bytes = await annotationResponse.arrayBuffer();
    assert.equal(bytes.byteLength, annotationAsset.metadata.size);
    const digest = Buffer.from(await crypto.subtle.digest("SHA-256", bytes)).toString("hex");
    assert.equal(annotationAsset.fingerprint, `sha256:${digest}`);
    assert.equal(sent[0].maskAssetId, continuedMaskId);
    await open(output.canvasItemId);
    await prompt().fill("New edits must not replace the unknown request");
    await page
      .locator(".iae-segment")
      .getByRole("button", { name: "标记", exact: true })
      .click();
    await page.locator(".iae-generate").click();
    await until(
      async () => sent.length,
      (count) => count === 2,
      "original intent retry",
    );
    assert.deepEqual(sent[1], sent[0]);
    assert.equal((await tasks()).length, 2);
    await page.waitForFunction(
      () =>
        !Object.keys(sessionStorage).some((key) =>
          key.startsWith("opendirector.creation.tool-delivery:"),
        ),
    );
    await page.unroute(path);
    assert.deepEqual(errors, []);
    console.log(
      "PASS tool draft: real painted mask and annotation upload, saved parameters, reload, frozen input, source provenance, adopted output, independent continued editing and unknown submission replay after reload.",
    );
  } finally {
    await browser.close();
  }
});
