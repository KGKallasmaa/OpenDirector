import assert from "node:assert/strict";
import { createServer } from "node:http";
import { launchBrowser } from "../engine.mjs";
import { createRouteGuard, teardownRouteGuard } from "../support/routeGuard.ts";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const modelConfigsRoute = /\/api\/model-configs$/;
const defaultAgentRoute = "**/assistant/runtimes/default/status";
const discoverRoute = "**/api/model-configs/discover";
const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
const health = await fetch(base + "/api/creation-test-health", { headers });
assert.ok(health.ok && (await health.json()).isolated, "Requires an isolated creation API");

const projectId = crypto.randomUUID();
const projectPath = `/api/creation/projects/${projectId}`;
const create = await fetch(base + projectPath + "/commands", {
  method: "POST", headers,
  body: JSON.stringify({
    projectId, commandId: crypto.randomUUID(), type: "project.create",
    payload: { name: `First-run added models ${projectId.slice(0, 8)}` },
  }),
});
assert.ok(create.ok, await create.text());

async function verifyRouteTeardownBoundaries() {
  const server = createServer((request, response) => {
    if (request.url === "/api/model-configs") return;
    response.setHeader("content-type", "text/html");
    response.end("<!doctype html><title>route teardown probe</title>");
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const origin = `http://127.0.0.1:${server.address().port}`;
  try {
    const disposedBrowser = await launchBrowser();
    let disposedPage;
    let disposedGuard;
    try {
      disposedPage = await disposedBrowser.newPage({ locale: "en-US" });
      const entered = Promise.withResolvers();
      disposedGuard = createRouteGuard(async (route) => {
        entered.resolve();
        const response = await route.fetch();
        if (disposedGuard.isStopped()) return;
        await route.fulfill({ response });
      });
      await disposedPage.route(modelConfigsRoute, disposedGuard.handler);
      await disposedPage.goto(origin + "/");
      await disposedPage.evaluate(() => { void fetch("/api/model-configs").catch(() => {}); });
      await entered.promise;
    } finally {
      await assert.doesNotReject(
        teardownRouteGuard({
          page: disposedPage,
          pattern: modelConfigsRoute,
          guard: disposedGuard,
          close: () => disposedBrowser.close(),
        }),
        "disposed in-flight route.fetch during teardown must not fail",
      );
    }

    const delayedBrowser = await launchBrowser();
    let delayedPage;
    let delayedGuard;
    let delayedClosed = false;
    try {
      delayedPage = await delayedBrowser.newPage({ locale: "en-US" });
      const entered = Promise.withResolvers();
      const release = Promise.withResolvers();
      delayedGuard = createRouteGuard(async () => {
        entered.resolve();
        await release.promise;
        throw new Error("delayed route backend failure");
      });
      await delayedPage.route(modelConfigsRoute, delayedGuard.handler);
      await delayedPage.goto(origin + "/");
      await delayedPage.evaluate(() => { void fetch("/api/model-configs").catch(() => {}); });
      await entered.promise;
      await assert.rejects(
        teardownRouteGuard({
          page: delayedPage,
          pattern: modelConfigsRoute,
          guard: delayedGuard,
          close: async () => {
            release.resolve();
            await delayedBrowser.close();
            delayedClosed = true;
          },
        }),
        /delayed route backend failure/,
      );
    } finally {
      if (!delayedClosed) await delayedBrowser.close();
    }
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
}

const browser = await launchBrowser();
const configuredIds = [];
let page;
let modelConfigsGuard;
let unrouteAuxiliaryRoutes = async () => {};
let failure;
try {
  page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(() => {
    if (localStorage.getItem("opendirector.locale.v1") === null)
      localStorage.setItem("opendirector.locale.v1", "en-US");
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  const defaultAgent = {
    id: "default", label: "Default", group: "default", modelSource: "settings",
    modelOverride: false, available: true, status: "ready",
  };
  const defaultAgentHandler = (route) => route.fulfill({ json: defaultAgent });
  await page.route(defaultAgentRoute, defaultAgentHandler);
  const languageModel = `first-run-added-models-${projectId.slice(0, 8)}`;
  const addedLanguageModels = ["first-run-added-a", "first-run-added-b"].map((name) => `${name}-${projectId.slice(0, 8)}`);
  const freshLanguageModels = ["first-run-fresh-a", "first-run-fresh-b"].map((name) => `${name}-${projectId.slice(0, 8)}`);
  let discoveredModels = addedLanguageModels;
  let blockedModel;
  modelConfigsGuard = createRouteGuard(async (route) => {
    const response = await route.fetch();
    if (modelConfigsGuard.isStopped()) return;
    const configs = await response.json();
    const models = configs.filter((item) => item.modelId === languageModel || addedLanguageModels.includes(item.modelId) || freshLanguageModels.includes(item.modelId));
    if (blockedModel !== undefined) {
      const index = models.findIndex((item) => item.modelId === blockedModel);
      if (index >= 0) models[index] = {
        ...models[index],
        availability: {
          ...models[index].availability,
          operations: models[index].availability.operations.map((operation) => {
            if (operation.profile !== "text_response") return operation;
            const blocked = { ...operation, status: "unavailable", reasonCode: "execution_paused", checkedAt: null, expiresAt: null };
            delete blocked.declaration;
            delete blocked.execution;
            return blocked;
          }),
        },
      };
    }
    if (modelConfigsGuard.isStopped()) return;
    await route.fulfill({ response, json: models });
  });
  await page.route(modelConfigsRoute, modelConfigsGuard.handler);
  const discoverHandler = (route) => route.fulfill({ json: { models: discoveredModels } });
  await page.route(discoverRoute, discoverHandler);
  unrouteAuxiliaryRoutes = async () => {
    await page.unroute(defaultAgentRoute, defaultAgentHandler);
    await page.unroute(discoverRoute, discoverHandler);
  };

  const url = `${base}/ai-tool/ai-canvas/${projectId}`;
  const welcome = page.locator("dialog.cw-welcome");
  const welcomeTitle = welcome.getByRole("heading", { name: "Welcome to OpenDirector" });
  const assistantTitle = welcome.getByRole("heading", { name: "Connect an LLM" });
  const configureLanguage = welcome.getByRole("button", { name: "Set up a language model", exact: true });
  const serviceUrl = welcome.getByLabel("Service URL (Base URL)");
  const manualModelId = "Model ID (the service's served-model-name)";
  await page.goto(`${url}?setup=welcome&from=onboarding`);
  await welcomeTitle.waitFor();
  const assistantHeaders = {
    ...headers,
    "X-OpenDirector-Client-Partition": await page.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? ""),
  };
  await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await assistantTitle.waitFor();
  await configureLanguage.click();
  await serviceUrl.fill("http://127.0.0.1:12345/v1");
  await welcome.getByRole("button", { name: "Add manually" }).click();
  await welcome.getByLabel(manualModelId, { exact: true }).fill(languageModel);
  await welcome.getByRole("button", { name: "Add", exact: true }).click();
  const firstSave = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  const firstReceipt = await firstSave;
  assert.ok(firstReceipt.ok(), await firstReceipt.text());
  const [savedLanguage] = await firstReceipt.json();
  configuredIds.push(savedLanguage.id);
  await welcome.getByRole("heading", { name: "Choose how to create" }).waitFor();

  await welcome.getByRole("button", { name: "Back", exact: true }).click();
  await assistantTitle.waitFor();
  await configureLanguage.click();
  await welcome.getByRole("button", { name: "Add a language model", exact: true }).click();
  await serviceUrl.fill("http://127.0.0.1:12345/v1");
  await welcome.getByRole("button", { name: "Fetch models", exact: true }).click();
  for (const model of addedLanguageModels) await welcome.getByRole("checkbox", { name: model, exact: true }).check();
  await welcome.getByRole("radio", { name: `Use ${addedLanguageModels[1]} as the current model`, exact: true }).check();
  const addingLanguages = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  const addingReceipt = await addingLanguages;
  assert.ok(addingReceipt.ok(), await addingReceipt.text());
  const addedLanguages = await addingReceipt.json();
  assert.equal(addedLanguages.length, 2);
  configuredIds.push(...addedLanguages.map((item) => item.id));
  const chosenAdded = addedLanguages.find((item) => item.modelId === addedLanguageModels[1]);
  assert.ok(chosenAdded);
  await welcome.getByRole("heading", { name: "Choose how to create" }).waitFor();
  assert.equal(await welcome.getByText(/Added \d+ language models/).count(), 0);
  assert.equal(await welcome.getByText("New · pick to continue", { exact: true }).count(), 0);
  const afterAdding = await (await page.request.get(base + projectPath + "/assistant", { headers: assistantHeaders })).json();
  assert.equal(afterAdding.modelSelections.agent, chosenAdded.id);

  blockedModel = addedLanguages[1].modelId;
  await page.goto(`${url}?setup=welcome&from=onboarding`);
  await welcomeTitle.waitFor();
  await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await assistantTitle.waitFor();
  await configureLanguage.click();
  const blocked = welcome.getByRole("listitem").filter({ hasText: addedLanguages[1].modelId });
  await blocked.getByText("Service paused").waitFor();
  await blocked.getByRole("button", { name: "Edit service", exact: true }).click();
  await welcome.getByRole("form", { name: "Edit service" }).waitFor();
  blockedModel = undefined;
  const editingModels = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  const editingReceipt = await editingModels;
  assert.ok(editingReceipt.ok(), await editingReceipt.text());
  configuredIds.push(...(await editingReceipt.json()).map((model) => model.id));
  await welcome.getByRole("heading", { name: "Set up a language model" }).waitFor();
  assert.equal(await welcome.getByRole("heading", { name: "Choose how to create" }).count(), 0);
  assert.equal(await welcome.getByText(/Added \d+ language models/).count(), 0);
  assert.equal(await welcome.getByText("New · pick to continue", { exact: true }).count(), 0);
  const afterEdit = await (await page.request.get(base + projectPath + "/assistant", { headers: assistantHeaders })).json();
  assert.equal(afterEdit.modelSelections.agent, chosenAdded.id);

  blockedModel = addedLanguages[1].modelId;
  await page.goto(`${url}?setup=welcome&from=onboarding`);
  await welcomeTitle.waitFor();
  await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await assistantTitle.waitFor();
  await configureLanguage.click();
  const stillPaused = welcome.getByRole("listitem").filter({ hasText: addedLanguages[1].modelId });
  await stillPaused.getByText("Service paused").waitFor();
  await welcome.getByRole("button", { name: "Add a language model", exact: true }).click();
  discoveredModels = freshLanguageModels;
  await serviceUrl.fill("http://127.0.0.1:12345/v1");
  await welcome.getByRole("button", { name: "Fetch models", exact: true }).click();
  for (const model of freshLanguageModels) await welcome.getByRole("checkbox", { name: model, exact: true }).check();
  const freshSave = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  const freshReceipt = await freshSave;
  assert.ok(freshReceipt.ok(), await freshReceipt.text());
  const freshSaved = await freshReceipt.json();
  assert.equal(freshSaved.length, 2);
  configuredIds.push(...freshSaved.map((item) => item.id));
  const chosenFresh = freshSaved.find((item) => item.modelId === freshLanguageModels[0]);
  assert.ok(chosenFresh);
  await welcome.getByRole("heading", { name: "Choose how to create" }).waitFor();
  const afterFreshSave = await (await page.request.get(base + projectPath + "/assistant", { headers: assistantHeaders })).json();
  assert.equal(afterFreshSave.modelSelections.agent, chosenFresh.id);
  await welcome.getByRole("button", { name: "Back", exact: true }).click();
  await welcome.getByRole("heading", { name: "Set up a language model" }).waitFor();
  await stillPaused.getByText("Service paused").waitFor();
  await stillPaused.getByRole("button", { name: "Edit service", exact: true }).click();
  await welcome.getByRole("form", { name: "Edit service" }).waitFor();
  blockedModel = undefined;
  const staleEdit = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  assert.ok((await staleEdit).ok());
  await welcome.getByRole("heading", { name: "Set up a language model" }).waitFor();
  assert.equal(await welcome.getByRole("heading", { name: "Choose how to create" }).count(), 0);
  const afterStaleEdit = await (await page.request.get(base + projectPath + "/assistant", { headers: assistantHeaders })).json();
  assert.equal(afterStaleEdit.modelSelections.agent, chosenFresh.id);

  blockedModel = savedLanguage.modelId;
  await page.goto(`${url}?setup=welcome&from=onboarding`);
  await welcomeTitle.waitFor();
  await welcome.getByRole("button", { name: "Get started", exact: true }).click();
  await assistantTitle.waitFor();
  await configureLanguage.click();
  const singlePaused = welcome.getByRole("listitem").filter({ hasText: savedLanguage.modelId });
  await singlePaused.getByText("Service paused").waitFor();
  await singlePaused.getByRole("button", { name: "Edit service", exact: true }).click();
  await welcome.getByRole("form", { name: "Edit service" }).waitFor();
  blockedModel = undefined;
  const singleEdit = page.waitForResponse((response) => response.url().endsWith("/api/model-configs/batch"));
  await welcome.getByRole("button", { name: "Save and continue", exact: true }).click();
  assert.ok((await singleEdit).ok());
  await welcome.getByRole("heading", { name: "Set up a language model" }).waitFor();
  assert.equal(await welcome.getByRole("heading", { name: "Choose how to create" }).count(), 0);
  assert.equal(await welcome.getByText(/Added \d+ language models/).count(), 0);
  assert.equal(await welcome.getByText("New · pick to continue", { exact: true }).count(), 0);
  const afterSingleEdit = await (await page.request.get(base + projectPath + "/assistant", { headers: assistantHeaders })).json();
  assert.equal(afterSingleEdit.modelSelections.agent, chosenFresh.id);
  assert.deepEqual(errors, []);
  await verifyRouteTeardownBoundaries();
} catch (error) {
  failure = error;
} finally {
  let teardownFailure;
  try {
    await teardownRouteGuard({
      page,
      pattern: modelConfigsRoute,
      guard: modelConfigsGuard,
      unroute: unrouteAuxiliaryRoutes,
      close: () => browser.close(),
    });
  } catch (error) {
    teardownFailure = error;
  }
  let cleanupFailure;
  try {
    for (const id of configuredIds) await fetch(base + "/api/model-configs/" + id, { method: "DELETE", headers });
  } catch (error) {
    cleanupFailure = error;
  }
  const errors = [failure, teardownFailure, cleanupFailure].filter(Boolean);
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, "First-run cleanup failed");
}
console.log("First-run multi-model current selection and edit path passed");
