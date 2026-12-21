import test from "node:test";
import assert from "node:assert/strict";
import { addCanvasNode } from "../canvas_creation.mjs";
import { launchBrowser } from "../engine.mjs";
import { checkBadge } from "../brand_badge.mjs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";

test("composer_configure_model", async () => {
  /** Isolated API only: an empty model selector offers a way to configure that model type. */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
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
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const configs = await call("/api/model-configs");
  assert.equal(
    configs.some((item) => item.kind === "image"),
    true,
    "needs a fixture API with an image model",
  );
  assert.ok(configs.some((item) => item.kind === "agent"), "needs a fixture chat model");
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    commandId: crypto.randomUUID(),
    projectId,
    type: "project.create",
    payload: { name: "Configure model " + projectId.slice(0, 8) },
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1600, height: 1000 },
    });
    await page.addInitScript(() => {
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      localStorage.setItem("opendirector.locale.v1", "zh-CN");
    });
    // The shared fixture may already contain video models from other tests.
    // Scope the empty video catalog to this page and keep the real image models.
    let onlyChatModel = false;
    await page.route("**/api/model-configs", async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      const response = await route.fetch();
      if (!response.ok()) return route.fulfill({ response });
      const models = await response.json();
      await route.fulfill({
        response,
        json: models.filter((item) => onlyChatModel ? item.kind === "agent" : item.kind !== "video"),
      });
    });
    await page.route("**/api/tools", async (route) => {
      const response = await route.fetch();
      const catalog = await response.json();
      for (const item of catalog.modelSetup) {
        if (item.kind === "video") item.available = false;
      }
      await route.fulfill({response, json: catalog});
    });
    page.setDefaultTimeout(15000);
    const errors = [];
    const generation = [];
    page.on("pageerror", (error) => errors.push(error.message));
    page.on("request", (request) => {
      if (request.method() === "POST" && /generat|jobs/i.test(request.url()))
        generation.push(request.url());
    });
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}`);
    await page
      .getByText("已保存到本机", { exact: true })
      .waitFor()
      .catch(async (error) => {
        console.error(
          "Canvas did not open",
          page.url(),
          errors,
          await page.locator("body").innerText(),
        );
        throw error;
      });
    headers["X-OpenDirector-Client-Partition"] = await page.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? "");

    // Another category being configured must not hide the action.
    await addCanvasNode(page, "图片");
    await page.getByRole("textbox", { name: "生成提示词", exact: true }).waitFor();
    assert.equal(
      await page.getByRole("button", { name: "配置图片模型", exact: true }).count(),
      0,
    );

    await addCanvasNode(page, "视频");
    const prompt = page.getByRole("textbox", { name: "生成提示词", exact: true });
    await prompt.fill("保留这段提示词");
    const action = page.getByRole("button", { name: "配置视频模型", exact: true });
    await action.focus();
    await page.keyboard.press("Enter");

    const dialog = page.locator("dialog#settings-dialog");
    const setup = page.locator(".cw-tool-model-setup");
    await setup.waitFor();
    const recommended = setup.getByRole("group", { name: "MiniMax H3", exact: true });
    await recommended.getByRole("button", { name: "接入模型", exact: true }).waitFor();
    assert.equal(await setup.getByLabel("模型 ID", { exact: true }).count(), 0);
    await setup.getByRole("button", { name: "高级设置" }).click();
    await dialog.waitFor();
    assert.equal(
      await dialog
        .getByRole("button", { name: "视频", exact: true })
        .getAttribute("aria-pressed"),
      "true",
    );

    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await setup.getByRole("button", { name: "返回" }).click();
    assert.equal((await prompt.innerText()).trim(), "保留这段提示词");
    await action.waitFor();
    // Reopen the same project with only its chat model exposed to this page.
    await page.getByTestId("workspace-mode-agent").click();
    onlyChatModel = true;
    await page.reload();
    const chat = page.locator("#canvas-assistant");
    const draft = chat.getByRole("textbox", { name: "消息内容", exact: true });
    const unsent = "等配置好模型后再发送";
    const draftSaved = page.waitForResponse((response) =>
      response.url().endsWith(`/creation/projects/${projectId}/assistant/draft`) &&
      response.request().method() === "PUT" && response.request().postDataJSON().draft === unsent);
    await draft.fill(unsent);
    for (const category of ["视频", "图片", "音频"]) {
      await chat.getByRole("button", { name: "模型配置：媒体模型", exact: true }).click();
      await chat.getByRole("tab", { name: new RegExp("^" + category) }).click();
      await chat.getByRole("button", { name: "添加模型", exact: true }).click();
      await dialog.getByRole("button", { name: category, exact: true, pressed: true }).waitFor();
      await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
      assert.equal(await draft.innerText(), unsent);
    }

    await chat.getByRole("button", { name: /^Agent：/ }).click();
    await chat.getByRole("button", { name: "管理模型", exact: true }).click();
    await dialog.getByRole("button", { name: "对话", exact: true, pressed: true }).waitFor();
    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();

    await page.getByRole("button", { name: "设置", exact: true }).click();
    assert.equal(await dialog.getByRole("button", { name: "模型接入", exact: true }).getAttribute("aria-current"), "page");
    await dialog.locator(".cw-model-setup").waitFor();
    await dialog.getByRole("button", { name: "关闭设置", exact: true }).click();
    assert.ok((await draftSaved).ok());
    const saved = await call(`/api/creation/projects/${projectId}/assistant`);
    assert.equal(saved.draft, unsent);
    assert.deepEqual(saved.messages, []);
    assert.deepEqual(generation, []);
    assert.deepEqual(errors, []);
  } finally {
    for (const page of browser.contexts().flatMap((context) => context.pages())) {
      await page.unrouteAll({ behavior: "wait" });
    }
    await browser.close();
  }
  console.log("composer configure model ok");
});

test("moss_provider", async () => {
  /** Isolated provider UI proof. Saves a fixture key; never calls a model service.
   * Start creation_server.py on 8029 and Vite on 5189 with its API proxy on 8029.
   * CREATION_WEB_URL, CREATION_API_URL and MOSS_SCREENSHOT_DIR override defaults.
   */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5189";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8029";
  const output = process.env.MOSS_SCREENSHOT_DIR ?? "/tmp/opendirector-moss-evidence";
  const modelIds = ["moss-image-sft-1.0", "moss-image-base-1.0"];
  const speechModelIds = ["moss-tts-1.5-flash", "moss-tts-1.0-pro",
    "moss-tts-1.5-flash-2026-06-26", "moss-tts-1.0-pro-2026-02-07"];
  const canonicalURL = "https://api.mosi.cn/v1";
  const fixtureKey = "moss-browser-fixture-only-no-real-service";
  const discoveryPath = "/api/model-configs/discover";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  async function call(path, { method = "GET", body } = {}) {
    const response = await fetch(api + path, {
      method,
      headers,
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    assert.ok(response.ok, `Fixture API ${method} ${path}: ${response.status}`);
    return response.status === 204 ? null : response.json();
  }
  const health = await call("/api/creation-test-health");
  assert.equal(health.isolated, true, "Run only against creation_server.py");
  assert.equal(health.provider, "fixture");
  const webHealth = await (await fetch(base + "/api/creation-test-health", { headers })).json();
  assert.equal(webHealth.root, health.root, "Web proxy must use the same isolated API");
  const removedServices = new Set();
  for (const config of await call("/api/model-configs")) {
    const serviceId = config.providerId ?? config.id;
    if (config.url.replace(/\/+$/, "") === canonicalURL && [...modelIds, ...speechModelIds].includes(config.modelId) && !removedServices.has(serviceId)) {
      await call(`/api/model-services/${config.id}`, { method: "DELETE" });
      removedServices.add(serviceId);
    }
  }
  await mkdir(output, { recursive: true });
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    method: "POST",
    body: { commandId: crypto.randomUUID(), projectId, type: "project.create",
      payload: { name: `MOSS provider UI fixture ${projectId.slice(0, 8)}` } },
  });

  const copy = {
    "zh-CN": {
      settings: "设置", models: "模型接入", imageOverview: "图片模型", image: "图片", audio: "音频",
      add: "添加服务", provider: "提供商", moss: "MOSS 开放平台", url: "服务地址（Base URL）",
      reload: "载入支持的模型", presetLoaded: count => `已载入 ${count} 个预设模型`,
      save: "保存服务", cancel: "取消", manage: "管理", close: "关闭设置",
      general: "通用", language: "语言", defaultImage: "vLLM-Omni 图片接口", defaultAudio: "vLLM-Omni 语音合成接口",
      custom: "OpenAI 兼容", fetch: "获取模型", discoveryError: "服务返回 HTTP 401，请检查 API Key。",
    },
    "en-US": {
      settings: "Settings", models: "Model connections", imageOverview: "Image model", image: "Image", audio: "Audio",
      add: "Add service", provider: "Provider", moss: "MOSS Open Platform", url: "Service URL (Base URL)",
      reload: "Load supported models", presetLoaded: count => `${count} preset models loaded`,
      save: "Save service", cancel: "Cancel", manage: "Manage", close: "Close settings",
      general: "General", language: "Language", defaultImage: "vLLM-Omni image API", defaultAudio: "vLLM-Omni speech synthesis API",
      custom: "OpenAI compatible", fetch: "Fetch models", discoveryError: "Service returned HTTP 401. Check the API Key.",
    },
  };
  const browser = await launchBrowser();
  const page = await browser.newPage({ viewport: { width: 1500, height: 1000 } });
  page.setDefaultTimeout(15000);
  await page.addInitScript(() => {
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
    localStorage.setItem("opendirector.locale.v1", "zh-CN");
  });
  const requests = [];
  const errors = [];
  page.on("request", request => requests.push(request.url()));
  page.on("pageerror", error => errors.push(error.message));
  const shot = name => page.screenshot({ path: join(output, name), fullPage: true });
  const provider = labels => page.getByRole("combobox", { name: labels.provider, exact: true });
  const checkPresetBadge = locator => checkBadge(locator, "MO");
  async function openImageCategory(labels) {
    await page.locator(".cw-model-setup-row")
      .filter({ has: page.locator("strong", { hasText: new RegExp(`^${labels.imageOverview}$`) }) })
      .getByRole("button").click();
  }
  async function provePreset(labels, locale, kind = "image") {
    const expectedModels = kind === "image" ? modelIds : speechModelIds;
    await page.getByRole("button", { name: labels.add, exact: true }).click();
    assert.equal(await provider(labels).innerText(), kind === "image" ? labels.defaultImage : labels.defaultAudio, "Existing default provider is unchanged");
    const start = requests.length;
    await provider(labels).click();
    const option = page.getByRole("option", { name: labels.moss, exact: true });
    await checkPresetBadge(option.locator(".cw-model-logo[data-badge]"));
    await option.click();
    assert.equal(await provider(labels).innerText(), labels.moss);
    assert.equal(await page.getByLabel(labels.url, { exact: true }).inputValue(), canonicalURL);
    assert.equal(await page.locator(".cw-model-option").count(), expectedModels.length);
    await checkPresetBadge(provider(labels).locator(".cw-model-logo[data-badge]"));
    for (const modelId of expectedModels) {
      assert.equal(await page.getByRole("checkbox", { name: modelId, exact: true }).isChecked(), true);
      await checkPresetBadge(page.locator(".cw-model-option").filter({ has: page.getByRole("checkbox", { name: modelId, exact: true }) }).locator(".cw-model-logo[data-badge]"));
    }
    await page.getByLabel("API Key", { exact: true }).fill(fixtureKey);
    const endpoint = `**${discoveryPath}`;
    await page.route(endpoint, route => route.fulfill({ json: { models: ["fixture-text-only"] } }));
    try {
      await page.getByRole("button", { name: labels.reload, exact: true }).click();
      await page.getByRole("status").getByText(labels.presetLoaded(expectedModels.length), { exact: true }).waitFor();
      assert.ok(!requests.slice(start).some(url => url.endsWith(discoveryPath)), "Selecting or loading a media preset must not discover remote models");
      assert.equal(await page.locator(".cw-model-option").count(), expectedModels.length);
    } finally {
      await page.unroute(endpoint);
    }
    for (const modelId of expectedModels)
      assert.equal(await page.getByRole("checkbox", { name: modelId, exact: true }).isChecked(), true);
    await shot(`${locale}-mock-moss-${kind}-provider.png`);
  }
  async function proveReopen(labels, locale, kind = "image") {
    const service = page.locator(".cw-model-service").filter({ hasText: canonicalURL });
    assert.equal(await service.count(), 1);
    assert.ok((await service.innerText()).includes(labels.moss));
    for (const logo of await service.locator(".cw-model-logo[data-badge]").all())
      await checkPresetBadge(logo);
    await service.getByRole("button", { name: labels.manage, exact: true }).click();
    assert.equal(await provider(labels).innerText(), labels.moss);
    for (const modelId of kind === "image" ? modelIds : speechModelIds)
      assert.equal(await page.getByRole("checkbox", { name: modelId, exact: true }).isChecked(), true);
    assert.equal(await page.getByLabel("API Key", { exact: true }).inputValue(), "", "Saved key stays private");
    await checkPresetBadge(provider(labels).locator(".cw-model-logo[data-badge]"));
    await shot(`${locale}-mock-moss-${kind}-reopened.png`);
    await page.getByRole("button", { name: labels.cancel, exact: true }).click();
  }
  async function proveAudio(labels, locale, save = false) {
    await page.getByRole("button", { name: labels.audio, exact: true }).click();
    await provePreset(labels, locale, "audio");
    await page.getByRole("button", { name: save ? labels.save : labels.cancel, exact: true }).click();
    await page.getByRole("button", { name: labels.add, exact: true }).waitFor();
    const audio = (await call("/api/model-configs")).filter(config => config.url === canonicalURL && config.kind === "audio");
    assert.deepEqual(audio.map(config => config.modelId), speechModelIds);
    for (const model of audio) {
      assert.equal(model.inputRules.voiceRequired, true);
      assert.equal(model.inputRules.referencesAllowed, false);
      assert.equal(model.inputRules.voiceLibrary.provider, "moss");
      assert.equal(Object.hasOwn(model.inputRules, "maxPromptCharacters"), false);
    }
    assert.equal(new Set(audio.map(model => model.inputRules.voiceLibrary.connectionId)).size, 1);
    assert.ok(!JSON.stringify(audio).includes(fixtureKey));
    await proveReopen(labels, locale, "audio");
  }
  async function proveDiscoveryError(labels) {
    await page.getByRole("button", { name: labels.add, exact: true }).click();
    await provider(labels).click();
    await page.getByRole("option", { name: labels.custom, exact: true }).click();
    await page.getByLabel(labels.url, { exact: true }).fill("http://127.0.0.1:12345/v1");
    await page.getByLabel("API Key", { exact: true }).fill(fixtureKey);
    const endpoint = `**${discoveryPath}`;
    await page.route(endpoint, route => route.fulfill({
      status: 401, contentType: "application/json",
      body: JSON.stringify({ detail: labels.discoveryError }),
    }));
    try {
      await page.getByRole("button", { name: labels.fetch, exact: true }).click();
      const alert = page.locator('.cw-model-picker [role="alert"]');
      await alert.waitFor();
      const text = await alert.innerText();
      assert.ok(text.includes(labels.discoveryError), `Actual discovery cause missing: ${text}`);
      assert.ok(!text.includes("{error}"));
    } finally {
      await page.unroute(endpoint);
      await page.getByRole("button", { name: labels.cancel, exact: true }).click();
    }
  }

  try {
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
    const zh = copy["zh-CN"];
    await page.getByRole("button", { name: zh.settings, exact: true }).click();
    await page.getByRole("button", { name: zh.models, exact: true }).click();
    await openImageCategory(zh);
    await provePreset(zh, "zh-CN");
    await page.getByRole("button", { name: zh.save, exact: true }).click();
    await page.getByRole("button", { name: zh.add, exact: true }).waitFor();
    const saved = (await call("/api/model-configs")).filter(config => config.url === canonicalURL && modelIds.includes(config.modelId));
    assert.deepEqual(saved.map(config => config.modelId).sort(), [...modelIds].sort());
    assert.equal(new Set(saved.map(config => config.providerId)).size, 1);
    for (const model of saved) {
      assert.equal(model.kind, "image");
      assert.equal(model.inputRules.maxImages, 0);
      assert.equal(model.inputRules.maxPromptCharacters, 4000);
      assert.ok(!JSON.stringify(model).includes(fixtureKey));
      assert.equal(Object.hasOwn(model, "apiKey"), false);
    }
    await proveReopen(zh, "zh-CN");
    await proveAudio(zh, "zh-CN", true);
    await proveDiscoveryError(zh);

    await page.getByRole("button", { name: zh.general, exact: true }).click();
    await page.locator("#settings-language").selectOption("en-US");
    const en = copy["en-US"];
    await page.getByRole("button", { name: en.models, exact: true }).click();
    await openImageCategory(en);
    await provePreset(en, "en-US");
    await page.getByRole("button", { name: en.cancel, exact: true }).click();
    await proveReopen(en, "en-US");
    await proveAudio(en, "en-US");
    await proveDiscoveryError(en);
    assert.ok(!requests.some(url => new URL(url).hostname === "api.mosi.cn"), "Browser must not contact the model provider");
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, fixture: true, generation: "not submitted", base, api,
      projectURL: `${base}/ai-tool/ai-canvas/${projectId}?creation=unified`, screenshotDirectory: output,
      modelConfigIds: saved.map(config => config.id), checks: ["Chinese and English", "project MOSS badge",
        "canonical URL", "image and audio presets load only their own models without discovery", "preset load feedback in both languages", "save and reopen image and audio", "public models have no key", "custom discovery failure cause in both languages"] }));
  } catch (error) {
    await shot("mock-moss-provider-failure.png").catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
});
