import assert from "node:assert/strict";
import { join } from "node:path";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
async function api(path, body) {
  const response = await fetch(base + "/api" + path, {
    headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  assert.ok(response.ok, await response.clone().text());
  return response.json();
}
const health = await api("/creation-test-health");
assert.ok(health.isolated && health.assistantFixture, "Requires --assistant-fixture");
const projectId = crypto.randomUUID();
const path = `/creation/projects/${projectId}`;
await api(path + "/commands", {
  type: "project.create", commandId: crypto.randomUUID(), projectId,
  payload: { name: "Codex setup " + projectId.slice(0, 8) },
});
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1280, height: 850 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let status = "needs_configuration";
  const runtime = () => ({
    id: "codex", label: "Codex", group: "harness", modelSource: "cli",
    available: true, modelOverride: true, status,
  });
  await page.route(/\/assistant\/runtimes(?:\?.*)?$/, route => route.fulfill({ json: [runtime()] }));
  await page.route("**/assistant/runtimes/codex/status*", route => route.fulfill({ json: runtime() }));
  await page.route("**/assistant/runtimes/codex/models*", route => route.fulfill({ json: [
    { id: "test-alt", label: "Alternate fixture", efforts: [] },
  ] }));
  await page.route(/\/api\/model-configs$/, async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: (await response.json()).filter(item => item.kind !== "agent") });
  });
  const url = `${base}/ai-tool/ai-canvas/${projectId}`;
  await page.goto(url + "?setup=welcome");
  const welcome = page.locator("dialog.cw-welcome");
  await welcome.getByRole("button", { name: "Get started" }).click();
  await welcome.getByRole("button", { name: "Use an existing harness" }).click();
  const row = welcome.getByRole("button", { name: /^Codex/ });
  await row.getByText(/config\.toml/).waitFor();
  assert.ok(await row.isDisabled());
  if (process.env.CREATION_SCREENSHOTS) await welcome.screenshot({
    animations: "disabled",
    path: join(process.env.CREATION_SCREENSHOTS, "codex-welcome-en-US.png"),
  });
  const reload = welcome.getByRole("button", { name: "Reload", exact: true });
  status = "needs_login";
  await reload.click();
  await row.getByText(/Run codex login in a terminal/).waitFor();
  assert.ok(await row.isDisabled());
  status = "ready";
  await reload.click();
  await row.click();
  await welcome.getByRole("button", { name: "Create with chat", exact: true }).click();
  const panel = page.locator("#canvas-assistant");
  const editor = panel.getByRole("textbox", { name: "Message content" });
  const last = panel.locator("article.is-assistant").last();
  const failure = last.locator(".cw-chat-progress.is-failed");
  const recovery = last.locator(".cw-codex-recovery");
  const saved = () => api(path + "/assistant");
  async function send(input, expected, pattern) {
    await editor.fill("Codex fixture: " + input);
    await panel.getByRole("button", { name: "Send message", exact: true }).click();
    await failure.filter({ hasText: pattern }).waitFor();
    const { messages } = await saved();
    assert.equal(messages.at(-1).errorCode, expected);
    assert.equal(messages.at(-1).runtime, "codex");
    assert.ok(!(await panel.innerText()).includes("private-fixture-diagnostic"));
    assert.equal(await panel.locator(".cw-assistant-error").count(), 0);
    const trace = new URL(await recovery.getByRole("link").getAttribute("href"), base);
    assert.equal(trace.searchParams.get("turn"), messages.at(-2).id);
    assert.equal(trace.searchParams.get("runtime"), "codex");
    return messages;
  }
  const first = await send("invalid_config", "agent_cli_configuration", /config\.toml/);
  assert.match(await last.innerText(), /Partial response/);
  if (process.env.CREATION_SCREENSHOTS) await page.screenshot({
    path: join(process.env.CREATION_SCREENSHOTS, "codex-configuration-en-US.png"),
  });
  await editor.fill("Keep this draft");
  const probe = page.waitForRequest("**/assistant/runtimes/codex/status*");
  await recovery.getByRole("button", { name: "Check Codex again" }).click();
  await probe;
  await recovery.getByRole("status").filter({ hasText: /sign-in check passed/ }).waitFor();
  assert.match(await editor.innerText(), /Keep this draft/);
  assert.equal((await saved()).messages.length, first.length);
  await send("invalid_api_key", "agent_cli_login", /Run codex login in a terminal/);
  await send("unclassified", "agent_cli_turn_failed", /could not finish/);
  assert.doesNotMatch(await failure.innerText(), /sign.in|log.in|credentials/i);
  const before = await send("model_not_found", "agent_cli_model", /selected model/);
  await recovery.getByRole("button", { name: "Choose Codex model" }).click();
  await page.getByRole("menuitemradio", { name: "Alternate fixture" }).click();
  await panel.locator(".cw-agent-picker .chat-picker-trigger").filter({ hasText: "Alternate fixture" }).waitFor();
  assert.equal((await saved()).messages.length, before.length);
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  await page.locator("#settings-language").selectOption("zh-CN");
  await page.locator(".cw-settings-close").click();
  await failure.filter({ hasText: "所选模型" }).waitFor();
  await page.setViewportSize({ width: 410, height: 840 });
  await page.goto(url);
  await failure.filter({ hasText: "所选模型" }).waitFor();
  await recovery.getByRole("button", { name: "重新检查 Codex" }).waitFor();
  assert.match(await panel.innerText(), /修正 config\.toml/);
  assert.equal(await panel.getByText(/Run codex login in a terminal/).count(), 0);
  assert.ok(await recovery.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
  if (process.env.CREATION_SCREENSHOTS) await page.screenshot({
    path: join(process.env.CREATION_SCREENSHOTS, "codex-reopened-zh-CN.png"),
  });
  assert.equal((await saved()).messages.length, before.length);
  assert.deepEqual(errors, []);
} finally {
  await browser.close();
}
