import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
const health = await fetch(base + "/api/creation-test-health", { headers });
assert.ok(health.ok && (await health.json()).isolated, "Requires an isolated creation API");

const projectId = crypto.randomUUID();
const projectPath = `/api/creation/projects/${projectId}`;
const create = await fetch(base + projectPath + "/commands", {
  method: "POST",
  headers,
  body: JSON.stringify({
    projectId,
    commandId: crypto.randomUUID(),
    type: "project.create",
    payload: { name: `First-run harness ${projectId.slice(0, 8)}` },
  }),
});
assert.ok(create.ok, await create.text());

const browser = await launchBrowser();
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    if (localStorage.getItem("opendirector.locale.v1") === null)
      localStorage.setItem("opendirector.locale.v1", "en-US");
  });
  page.setDefaultTimeout(15000);

  const codex = {
    id: "codex",
    label: "Codex",
    group: "harness",
    modelSource: "cli",
    modelOverride: true,
    available: true,
    status: "ready",
  };
  const missing = { ...codex, id: "deepseek", label: "DeepSeek Harness", available: false, status: "not_installed" };
  let dsh = missing;
  let probes = 0;
  await page.route("**/assistant/runtimes/deepseek/status", route => {
    probes++;
    return route.fulfill({ json: dsh });
  });
  const claude = { ...codex, id: "claude", label: "Claude Code", status: "needs_login" };
  await page.route(/\/assistant\/runtimes\/(codex|claude)\/status$/, (route) =>
    route.fulfill({ json: route.request().url().includes("codex") ? codex : claude }));
  await page.route(/\/assistant\/runtimes\?probe=false$/, (route) =>
    route.fulfill({ json: [codex, claude, missing] }));
  await page.route("**/assistant/runtimes/default/status", (route) =>
    route.fulfill({
      json: { ...codex, id: "default", label: "Default", group: "default", modelSource: "settings", modelOverride: false },
    }));
  await page.route(/\/api\/model-configs$/, async (route) => {
    const response = await route.fetch();
    const configs = await response.json();
    await route.fulfill({ response, json: configs.filter((item) => !["agent", "image", "audio"].includes(item.kind)) });
  });

  const url = `${base}/ai-tool/ai-canvas/${projectId}`;
  const welcome = page.locator("dialog.cw-welcome");
  await page.goto(`${url}?setup=welcome`, { waitUntil: "domcontentloaded" });
  await welcome.waitFor({ timeout: 30000 });
  await welcome.getByRole("button", { name: "Get started" }).click();
  await welcome.getByRole("button", { name: "Use an existing harness", exact: true }).click();
  const codexRow = welcome.getByRole("button", { name: /^Codex/ });
  await codexRow.waitFor();
  assert.doesNotMatch(
    (await codexRow.innerText()).replace(/\s+/g, " "),
    /needs a language model/,
    "A ready CLI harness must not be marked as needing an in-app language model",
  );
  const deepseek = welcome.getByRole("button", { name: /^DeepSeek Harness/ });
  assert.ok(await deepseek.isDisabled());
  await welcome.getByText(/Apps → Manage dsh command → Install/).waitFor();
  dsh = { ...missing, available: true, status: "needs_login" };
  await welcome.getByRole("button", { name: "Check again" }).click();
  await welcome.getByText(/Sign in to DeepSeek Harness/).waitFor();
  dsh = { ...dsh, status: "unknown" };
  await welcome.getByRole("button", { name: "Check again" }).click();
  await welcome.getByText(/Found dsh but could not verify/).waitFor();
  dsh = { ...dsh, status: "ready" };
  const beforeFocus = probes;
  await page.evaluate(() => {
    window.dispatchEvent(new Event("focus"));
    window.dispatchEvent(new Event("focus"));
  });
  await deepseek.and(page.locator(":enabled")).waitFor();
  assert.equal(probes, beforeFocus + 1);
  assert.doesNotMatch(await welcome.innerText(), /Manage dsh command/);
  await codexRow.click();
  await welcome.getByRole("heading", { name: "Choose how to create", exact: true }).waitFor();
  assert.equal(await welcome.getByRole("searchbox", { name: "Search language models" }).count(), 0);

  const assistant = await page.request.get(base + projectPath + "/assistant", {
    headers: {
      ...headers,
      "X-OpenDirector-Client-Partition": await page.evaluate(() =>
        localStorage.getItem("opendirector.clientPartition.v1") ?? ""),
    },
  });
  assert.ok(assistant.ok(), await assistant.text());
  const draft = await assistant.json();
  assert.equal(draft.runtime, "codex");
  assert.equal(draft.modelSelections.agent, undefined);


  await page.evaluate(() => localStorage.setItem("opendirector.locale.v1", "zh-CN"));
  dsh = missing;
  await page.reload();
  await welcome.getByRole("button", { name: "开始设置" }).click();
  await welcome.getByRole("button", { name: "使用已有Harness" }).click();
  await welcome.getByText(/应用 → 管理 dsh 命令 → 安装/).waitFor();
  await welcome.getByText("已安装，仍然找不到？").click();
  await welcome.getByText(/运行 OpenDirector 服务的电脑/).waitFor();
  dsh = { ...missing, available: true, status: "ready" };
  await welcome.getByRole("button", { name: "重新检测" }).click();
  await deepseek.click();
  await welcome.getByRole("heading", { name: "选择创作方式" }).waitFor();
  await welcome.getByRole("button", { name: "画布创作", exact: true }).click();
  await welcome.getByRole("checkbox", { name: "生成一张图片" }).check();
  await welcome.getByText(/对话由 DeepSeek Harness/).waitFor();
  await welcome.getByText(/在线生图使用图片服务商/).waitFor();
  await welcome.getByRole("button", { name: "部署本地图片模型" }).click();
  const localImages = page.getByRole("dialog", { name: "本地图片模型", exact: true });
  await localImages.locator(".cw-local-card").first().waitFor();
  await localImages.getByRole("button", { name: "返回图片设置" }).click();
  await welcome.getByRole("checkbox", { name: "生成配音" }).check();
  await welcome.getByText(/在线配音使用语音服务商/).waitFor();
  assert.equal(await welcome.locator("[data-first-run-configuration]").count(), 2);
  await page.reload();
  const saved = await page.request.get(base + projectPath + "/assistant", {
    headers: {
      ...headers,
      "X-OpenDirector-Client-Partition": await page.evaluate(() =>
        localStorage.getItem("opendirector.clientPartition.v1") ?? ""),
    },
  });
  assert.ok(saved.ok(), await saved.text());
  assert.equal((await saved.json()).runtime, "deepseek");

  const pageWithModel = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await pageWithModel.addInitScript(() => {
    if (localStorage.getItem("opendirector.locale.v1") === null)
      localStorage.setItem("opendirector.locale.v1", "en-US");
  });
  pageWithModel.setDefaultTimeout(15000);
  let codexStatus = codex;
  await pageWithModel.route(/\/assistant\/runtimes\/(codex|claude)\/status$/, (route) =>
    route.fulfill({ json: route.request().url().includes("codex") ? codexStatus : claude }));
  await pageWithModel.route(/\/assistant\/runtimes\?probe=false$/, (route) =>
    route.fulfill({ json: [codexStatus, claude] }));
  await pageWithModel.route("**/assistant/runtimes/default/status", (route) =>
    route.fulfill({
      json: { ...codex, id: "default", label: "Default", group: "default", modelSource: "settings", modelOverride: false },
    }));
  const projectWithModelId = crypto.randomUUID();
  const projectWithModelPath = `/api/creation/projects/${projectWithModelId}`;
  const createWithModel = await fetch(base + projectWithModelPath + "/commands", {
    method: "POST",
    headers,
    body: JSON.stringify({
      projectId: projectWithModelId,
      commandId: crypto.randomUUID(),
      type: "project.create",
      payload: { name: `First-run harness with model ${projectWithModelId.slice(0, 8)}` },
    }),
  });
  assert.ok(createWithModel.ok, await createWithModel.text());
  const configsRes = await fetch(base + "/api/model-configs", { headers });
  if (!configsRes.ok) assert.fail(await configsRes.text());
  const existingAgents = (await configsRes.json()).filter((item) => item.kind === "agent");
  let savedAgent = existingAgents[0];
  if (!savedAgent) {
    const batch = await fetch(base + "/api/model-configs/batch", {
      method: "POST",
      headers,
      body: JSON.stringify({
        kind: "agent",
        provider: "openai",
        baseUrl: "http://127.0.0.1:12345/v1",
        apiKey: "",
        models: [`harness-regression-${projectWithModelId.slice(0, 8)}`],
      }),
    });
    if (!batch.ok) assert.fail(await batch.text());
    [savedAgent] = await batch.json();
  }
  const welcomeWithModel = pageWithModel.locator("dialog.cw-welcome");
  const modelAssistantHeaders = async () => ({
    ...headers,
    "X-OpenDirector-Client-Partition": await pageWithModel.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? ""),
  });
  await pageWithModel.goto(`${base}/ai-tool/ai-canvas/${projectWithModelId}?setup=welcome`, { waitUntil: "domcontentloaded" });
  await welcomeWithModel.waitFor({ timeout: 30000 });
  await welcomeWithModel.getByRole("button", { name: "Get started" }).click();
  await welcomeWithModel.getByRole("button", { name: "Use an existing harness", exact: true }).click();
  const codexRowWithModel = welcomeWithModel.getByRole("button", { name: /^Codex/ });
  await codexRowWithModel.waitFor();
  assert.doesNotMatch(
    (await codexRowWithModel.innerText()).replace(/\s+/g, " "),
    /needs a language model/,
    "A ready CLI harness must not ask for an in-app language model even when text models exist (#937)",
  );
  await codexRowWithModel.click();
  await welcomeWithModel.getByRole("heading", { name: "Choose how to create", exact: true }).waitFor();
  assert.equal(await welcomeWithModel.getByRole("searchbox", { name: "Search language models" }).count(), 0);

  await welcomeWithModel.getByRole("button", { name: "Back", exact: true }).click();
  await welcomeWithModel.getByRole("button", { name: "Back", exact: true }).click();
  await welcomeWithModel.getByRole("button", { name: "Set up a language model", exact: true }).click();
  await welcomeWithModel.getByRole("button", { name: new RegExp(`^${savedAgent.modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).click();
  await welcomeWithModel.getByRole("heading", { name: "Choose how to create", exact: true }).waitFor();

  const preservedRes = await pageWithModel.request.get(base + projectWithModelPath + "/assistant", { headers: await modelAssistantHeaders() });
  assert.ok(preservedRes.ok(), await preservedRes.text());
  const preservedDraft = await preservedRes.json();
  assert.equal(preservedDraft.runtime, "codex", "Selecting a language model must preserve the chosen harness (#556)");
  assert.equal(preservedDraft.modelSelections.agent, savedAgent.id);

  codexStatus = { ...codex, status: "needs_login" };
  await pageWithModel.goto(`${base}/ai-tool/ai-canvas/${projectWithModelId}?setup=welcome`, { waitUntil: "domcontentloaded" });
  await welcomeWithModel.waitFor({ timeout: 30000 });
  await welcomeWithModel.getByRole("button", { name: "Get started" }).click();
  await welcomeWithModel.getByRole("button", { name: "Set up a language model", exact: true }).click();
  await welcomeWithModel.getByRole("button", { name: new RegExp(`^${savedAgent.modelId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`) }).click();
  await welcomeWithModel.getByRole("alert").waitFor();
  const unchangedRes = await pageWithModel.request.get(base + projectWithModelPath + "/assistant", { headers: await modelAssistantHeaders() });
  assert.ok(unchangedRes.ok(), await unchangedRes.text());
  assert.equal((await unchangedRes.json()).runtime, "codex", "Unavailable preserved harness must report an error instead of switching to default (#556)");
} finally {
  await browser.close();
}
