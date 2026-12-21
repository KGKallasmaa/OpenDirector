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
  const claude = { ...codex, id: "claude", label: "Claude Code", status: "needs_login" };
  await page.route(/\/assistant\/runtimes\/(codex|claude)\/status$/, (route) =>
    route.fulfill({ json: route.request().url().includes("codex") ? codex : claude }));
  await page.route(/\/assistant\/runtimes\?probe=false$/, (route) =>
    route.fulfill({ json: [codex, claude] }));
  await page.route("**/assistant/runtimes/default/status", (route) =>
    route.fulfill({
      json: { ...codex, id: "default", label: "Default", group: "default", modelSource: "settings", modelOverride: false },
    }));
  await page.route(/\/api\/model-configs$/, async (route) => {
    const response = await route.fetch();
    const configs = await response.json();
    await route.fulfill({ response, json: configs.filter((item) => item.kind !== "agent") });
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
  await codexRow.click();
  await welcome.getByRole("heading", { name: "Choose how to create", exact: true }).waitFor();
  assert.equal(await welcome.getByRole("searchbox", { name: "Search language models" }).count(), 0);

  const assistant = await page.request.get(base + projectPath + "/assistant", { headers });
  assert.ok(assistant.ok(), await assistant.text());
  const draft = await assistant.json();
  assert.equal(draft.runtime, "codex");
  assert.equal(draft.modelSelections.agent, undefined);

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

  const preservedRes = await pageWithModel.request.get(base + projectWithModelPath + "/assistant", { headers });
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
  const unchangedRes = await pageWithModel.request.get(base + projectWithModelPath + "/assistant", { headers });
  assert.ok(unchangedRes.ok(), await unchangedRes.text());
  assert.equal((await unchangedRes.json()).runtime, "codex", "Unavailable preserved harness must report an error instead of switching to default (#556)");
} finally {
  await browser.close();
}
