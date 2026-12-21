import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { launchBrowser } from "./engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const output = process.env.MODEL_CONNECTION_SCREENSHOT_DIR;
if (output) await mkdir(output, { recursive: true });
const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
const health = await fetch(base + "/api/creation-test-health", { headers });
assert.ok(health.ok && (await health.json()).isolated, "Requires an isolated creation API");

const projectId = crypto.randomUUID();
const projectPath = `/api/creation/projects/${projectId}`;
const create = await fetch(base + projectPath + "/commands", {
  method: "POST", headers,
  body: JSON.stringify({
    projectId, commandId: crypto.randomUUID(), type: "project.create",
    payload: { name: `Connection journey ${projectId.slice(0, 8)}` },
  }),
});
assert.ok(create.ok, await create.text());

const suffix = projectId.slice(0, 8);
const chatModels = [`connection-chat-a-${suffix}`, `connection-chat-b-${suffix}`];
const imageModel = `connection-image-${suffix}`;
const rejectedVideoModel = `cogvideox-unknown-${suffix}`;
const retriedVideoModel = "MiniMax-H3";
const ttsModel = `cosyvoice3-0.5b-${suffix}`;
const connectionUrl = `http://127.0.0.1:12345/v1/${suffix}`;
const ttsUrl = `http://127.0.0.1:12345/tts/${suffix}`;
const higgsfieldUrl = "https://api.higgsfield.ai";
const minimaxUrl = "https://api.minimax.cn/v1";
const openrouterUrl = "https://openrouter.ai/api/v1";
const optionUrl = `http://127.0.0.1:12345/options/${suffix}`;
const optionChatModel = `connection-chat-options-${suffix}`;
const rejectedSpeechModel = `speech-unknown-${suffix}`;
const before = await (await fetch(base + "/api/model-configs", { headers })).json();
const beforeIds = new Set(before.map((item) => item.id));
const createdIds = [];
const browser = await launchBrowser();
try {
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  await page.addInitScript(() => {
    try { localStorage.setItem("opendirector.modelSetup.v1", "dismissed"); } catch {}
  });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let discoveryCalls = 0;
  let imageDiscoveryOverride = null;
  await page.route("**/api/model-configs/discover-many", async (route) => {
    discoveryCalls += 1;
    const { kinds, url } = route.request().postDataJSON();
    return route.fulfill({
      json: {
        results: kinds.map(({ kind, protocol }) => kind === "video"
          ? { kind, protocol, error: null,
              models: protocol === "bigmodel_video"
                ? [rejectedVideoModel]
                : protocol === "openrouter"
                  ? ["meta/muse-video-2"]
                  : url.replace(/\/+$/, "") === higgsfieldUrl
                    ? [retriedVideoModel, "sand/magi-2"]
                    : [retriedVideoModel] }
          : { kind, protocol, error: null,
              models: kind === "agent"
                ? chatModels
                : kind === "audio"
                  ? url === minimaxUrl ? [rejectedSpeechModel] : [ttsModel]
                  : protocol === "openrouter"
                    ? ["meta/muse-image-2"]
                    : imageDiscoveryOverride ?? [imageModel] }),
      },
    });
  });

  await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?setup=models`);
  const dialog = page.locator("dialog");
  async function openConnectionForm(url, { connectionType, key, multi: openMulti = true } = {}) {
    const service = dialog.getByRole("form", { name: "Add service" });
    const add = dialog.getByRole("button", { name: "Add service", exact: true });
    const row = dialog.locator(".cw-model-setup-row").filter({ hasText: "Text model" });
    if (!(await service.count())) {
      await row.or(add).first().waitFor({ state: "visible" });
      if (await row.count()) await row.getByRole("button").first().click();
      await service.or(add).first().waitFor({ state: "visible" });
      if (!(await service.count())) await add.click();
    }
    const form = dialog.getByRole("form", { name: "Add service" });
    await form.getByLabel("Service URL (Base URL)").fill(url);
    if (key) {
      await form.getByRole("checkbox", { name: "No key required" }).uncheck();
      await form.getByLabel("API Key", { exact: true }).fill(key);
    } else {
      await form.getByRole("checkbox", { name: "No key required" }).check();
    }
    if (!openMulti) return form;
    await form.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
    const multi = dialog.getByRole("form", { name: "Add a connection" });
    if (connectionType)
      await multi.getByRole("combobox", { name: "Connection type" }).selectOption(connectionType);
    return multi;
  }
  async function uncheckModels(form, names) {
    for (const name of names) {
      const box = form.getByRole("checkbox", { name, exact: true });
      if (await box.count()) await box.uncheck();
    }
  }
  async function backToServiceList(url) {
    await dialog.getByRole("form", { name: "Add a connection" })
      .getByRole("button", { name: "Back to the service form", exact: true }).click();
    const service = dialog.getByRole("form", { name: "Add service" });
    assert.equal(await service.getByLabel("Service URL (Base URL)").inputValue(), url,
      "going back keeps the address entered for the service");
    await service.getByRole("button", { name: "Cancel", exact: true }).click();
  }
  const form = await openConnectionForm(connectionUrl);
  assert.equal(
    await form.getByRole("region", { name: "Chat agent" })
      .getByRole("combobox", { name: "Protocol" }).count(),
    0,
    "a modality with a single protocol shows no choice",
  );
  await form.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await form.getByRole("checkbox", { name: imageModel, exact: true }).waitFor();
  await form.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await form.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  const protocolLabels = (name) => form.getByRole("region", { name })
    .getByRole("combobox", { name: "Protocol" }).locator("option").allInnerTexts();
  assert.deepEqual(await protocolLabels("Image generation"), [
    "OpenAI-compatible API (including gpt-image and vLLM-Omni Z-Image-Turbo)",
    "OpenRouter image API",
    "Volcengine Ark / Agent Plan",
    "vLLM-Omni segmentation API (SAM 3)",
    "Local image (ComfyUI)",
  ]);
  const videoLabels = await protocolLabels("Video generation");
  assert.equal(new Set(videoLabels).size, videoLabels.length, "video protocol labels are distinct");
  assert.ok(videoLabels.includes("OpenRouter video API"));
  assert.ok(videoLabels.includes("vLLM-Omni 3D body API (SAM 3D Body)"));
  await form.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await form.getByRole("checkbox", { name: ttsModel, exact: true }).waitFor();
  assert.deepEqual(await protocolLabels("Audio generation"), [
    "OpenAI-compatible speech synthesis (including vLLM-Omni TTS)",
    "Volcengine Speech / Agent Plan",
    "vLLM-Omni music generation (MiniMax Music 3, YuE2)",
    "vLLM-Omni transcription API (SheetSage2)",
    "vLLM-Omni speech recognition API",
  ]);
  await form.getByRole("checkbox", { name: "Audio generation", exact: true }).uncheck();
  const videoRegion = form.getByRole("region", { name: "Video generation" });
  await videoRegion.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  await form.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).waitFor();
  await form.getByRole("button", { name: "Fetch models", exact: true }).click();
  await form.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  assert.ok(discoveryCalls > 1,
    "enabling a modality or switching its protocol fetches models without pressing Fetch");
  assert.equal(await form.getByRole("checkbox", { name: imageModel, exact: true }).count(), 1);
  assert.equal(await form.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).count(), 1);

  await form.getByRole("checkbox", { name: chatModels[0], exact: true }).check();
  await form.getByRole("checkbox", { name: chatModels[1], exact: true }).check();
  await form.getByRole("checkbox", { name: imageModel, exact: true }).check();
  await form.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).check();
  await form.getByRole("button", { name: "Save connection", exact: true }).click();
  await form.getByText("Saved 2 modalities", { exact: true }).waitFor();
  await form.getByText("Video generation was not saved", { exact: false }).waitFor();
  assert.ok(await form.getByRole("button", { name: "Retry failed modalities", exact: true }).isVisible());

  const partial = await (await fetch(base + "/api/model-configs", { headers })).json();
  const added = partial.filter((item) => chatModels.includes(item.modelId) || item.modelId === imageModel);
  assert.deepEqual([...new Set(added.map((item) => item.kind))].sort(), ["agent", "image"]);
  assert.equal(added.filter((item) => item.kind === "agent").length, 2);
  assert.equal(new Set(added.map((item) => item.providerId)).size, 1);
  assert.ok(added.every((item) => item.providerId));
  const providerId = added[0].providerId;
  for (const item of added.filter((row) => row.kind === "agent")) {
    assert.deepEqual(
      item.inputModalities,
      ["text", "image"],
      "a chat model saved through the connection form keeps image input",
    );
  }
  createdIds.push(...added.map((item) => item.id));

  await form.getByRole("button", { name: "Back to the service form", exact: true }).click();
  await dialog.getByRole("form", { name: "Add service" }).waitFor();
  await dialog.getByRole("form", { name: "Add service" })
    .getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  await form.getByText("Saved 2 modalities", { exact: true }).waitFor();
  await form.getByText("Video generation was not saved", { exact: false }).waitFor();
  await form.getByRole("checkbox", { name: "Video generation", exact: true }).check();

  await videoRegion.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "MiniMax official video V2" });
  await form.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await form.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const retryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await form.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const retried = (await retryRequest).postDataJSON();
  assert.deepEqual(retried.entries.map((entry) => entry.kind), ["video"]);
  assert.equal(retried.providerId, providerId);
  await form.waitFor({ state: "hidden" });

  const listed = await (await fetch(base + "/api/model-configs", { headers })).json();
  const connection = listed.filter((item) => item.providerId === providerId);
  assert.deepEqual([...new Set(connection.map((item) => item.kind))].sort(), ["agent", "image", "video"]);
  createdIds.push(...connection.map((item) => item.id));

  const savedForm = await openConnectionForm(connectionUrl);
  await savedForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  assert.equal(
    await savedForm.getByRole("region", { name: "Video generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "minimax_video_v2",
    "an existing service preselects the protocol already saved for that modality",
  );
  await backToServiceList(connectionUrl);

  const presetUrl = "https://open.bigmodel.cn/api/paas/v4";
  const presetForm = await openConnectionForm(presetUrl, { connectionType: "api" });
  await presetForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  assert.equal(
    await presetForm.getByRole("region", { name: "Video generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "bigmodel_video",
    "a known provider address preselects the protocol for the modality",
  );
  await presetForm.getByLabel("Service URL (Base URL)").fill("https://api.minimax.cn/v2");
  assert.equal(
    await presetForm.getByRole("region", { name: "Video generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "minimax_video_v2",
    "editing the address re-matches a protocol the user did not choose",
  );
  await presetForm.getByLabel("Service URL (Base URL)").fill("http://127.0.0.1:19876/v1/unmatched");
  assert.equal(
    await presetForm.getByRole("region", { name: "Video generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "comfyui",
    "an address with no match returns the modality to its default protocol",
  );
  const manualProtocol = presetForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" });
  const connectionType = presetForm.getByRole("combobox", { name: "Connection type" });
  await connectionType.selectOption("self_hosted");
  assert.equal(await manualProtocol.inputValue(), "vllm_omni", "self-hosted video defaults to /videos");
  await presetForm.getByLabel("Service URL (Base URL)").fill("https://video.example.org/v1");
  assert.equal(await manualProtocol.inputValue(), "vllm_omni", "an unknown server stays on /videos");
  await manualProtocol.selectOption("comfyui");
  await connectionType.selectOption("api");
  await connectionType.selectOption("self_hosted");
  assert.equal(await manualProtocol.inputValue(), "comfyui", "an explicit protocol wins");
  await manualProtocol.selectOption({ label: "Higgsfield Open API" });
  await presetForm.getByLabel("Service URL (Base URL)").fill("http://127.0.0.1:19877/v1");
  assert.equal(
    await manualProtocol.inputValue(),
    "higgsfield_open",
    "an explicitly chosen protocol survives an address edit",
  );
  await backToServiceList(presetUrl);

  imageDiscoveryOverride = ["MiniMax-H3-Image"];
  const refreshForm = await openConnectionForm(minimaxUrl, { connectionType: "api" });
  await refreshForm.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await refreshForm.getByRole("checkbox", { name: "MiniMax-H3-Image", exact: true }).waitFor();
  const firstImage = refreshForm.getByRole("checkbox", { name: "MiniMax-H3-Image", exact: true });
  const explicitImage = refreshForm.getByRole("checkbox", { name: "MiniMax-H3-Image-Highspeed", exact: true });
  assert.equal(await firstImage.isChecked(), true, "a newly discovered preset model is auto-selected");
  await explicitImage.check();
  imageDiscoveryOverride = [imageModel];
  await refreshForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await refreshForm.getByRole("checkbox", { name: imageModel, exact: true }).waitFor();
  assert.equal(await firstImage.isChecked(), false,
    "a refresh drops a model that was only auto-selected");
  assert.match(
    await refreshForm.locator('.cw-connection-model-row[data-model-id="MiniMax-H3-Image"]').innerText(),
    /Unverified/,
    "a dropped auto-selected model stays listed as unverified",
  );
  assert.equal(await explicitImage.isChecked(), true,
    "a refresh keeps an explicitly selected model that is no longer returned");
  await backToServiceList(minimaxUrl);
  imageDiscoveryOverride = null;

  const videoV2Url = "https://api.minimax.cn/v2";
  const splitForm = await openConnectionForm(minimaxUrl, { connectionType: "api" });
  await splitForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await splitForm.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await splitForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await splitForm.getByRole("checkbox", { name: imageModel, exact: true }).waitFor();
  await splitForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  const splitVideo = splitForm.getByRole("region", { name: "Video generation" });
  assert.equal(
    await splitVideo.getByRole("combobox", { name: "Protocol" }).inputValue(),
    "minimax_video_v2",
    "enabling video on a known provider address selects its protocol without a manual pick",
  );
  for (const id of [imageModel, retriedVideoModel])
    assert.ok(
      await splitForm.getByRole("checkbox", { name: id, exact: true }).isChecked(),
      `${id} returned by discovery is selected by default`,
    );
  for (const id of [
    "MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed",
    "MiniMax-H3-Highspeed", "MiniMax-H3-Lite", "MiniMax-H3-Max",
  ])
    assert.equal(
      await splitForm.getByRole("checkbox", { name: id, exact: true }).isChecked(),
      false,
      `${id} is listed from the preset without being selected`,
    );
  assert.match(
    await splitVideo.innerText(),
    /Saved as a separate service at https:\/\/api\.minimax\.cn\/v2/,
    "a modality that needs another address shows where it will be saved",
  );
  assert.doesNotMatch(
    await splitForm.getByRole("region", { name: "Image generation" }).innerText(),
    /Saved as a separate service/,
    "a modality that stays at the entered address shows no separate address",
  );
  await splitForm.getByRole("checkbox", { name: imageModel, exact: true }).check();
  await splitForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await splitForm.waitFor({ state: "hidden" });
  const splitRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && ((item.url === minimaxUrl && item.modelId === imageModel)
      || (item.url === videoV2Url && item.modelId === retriedVideoModel)));
  assert.equal(splitRows.length, 2, "one save pass stored each modality at its own address");
  assert.equal(new Set(splitRows.map((item) => item.providerId)).size, 2,
    "modalities at different addresses become separate connections");
  createdIds.push(...splitRows.map((item) => item.id));

  const retryBefore = new Set((await (await fetch(base + "/api/model-configs", { headers })).json())
    .map((item) => item.id));
  const retryForm = await openConnectionForm(minimaxUrl, { connectionType: "api", key: "fixture-key" });
  await retryForm.getByRole("checkbox", { name: "No key required" }).check();
  await retryForm.getByRole("combobox", { name: "Network connection mode" }).selectOption("system");
  await retryForm.getByRole("checkbox", { name: "Automatically check service capabilities" }).uncheck();
  await retryForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await retryForm.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await retryForm.getByRole("checkbox", { name: imageModel, exact: true }).waitFor();
  await uncheckModels(retryForm, ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"]);
  await retryForm.getByRole("checkbox", { name: imageModel, exact: true }).check();
  await retryForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await retryForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await page.route("**/api/model-configs/connections", (route) => {
    const { url } = route.request().postDataJSON();
    return url === videoV2Url
      ? route.fulfill({
        status: 503,
        json: { detail: "service unavailable" },
      })
      : route.continue();
  });
  const requestFailure = "the request failed or the service did not respond";
  await retryForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await retryForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await retryForm.getByText(
    `Video generation was not saved: ${requestFailure}`,
    { exact: false },
  ).waitFor();
  await retryForm.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const serviceAfterFailure = dialog.getByRole("form", { name: "Add service" });
  await serviceAfterFailure.waitFor();
  await serviceAfterFailure
    .getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  await retryForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await retryForm.getByText(
    `Video generation was not saved: ${requestFailure}`,
    { exact: false },
  ).waitFor();
  assert.equal(await retryForm.getByRole("combobox", { name: "Connection type" }).inputValue(), "api",
    "reopening keeps the connection type from the partial save");
  assert.equal(await retryForm.getByLabel("Service URL (Base URL)").inputValue(), minimaxUrl,
    "reopening keeps the connection address");
  assert.equal(await retryForm.getByRole("checkbox", { name: "No key required" }).isChecked(), true,
    "reopening keeps the authentication mode");
  assert.equal(await retryForm.getByRole("combobox", { name: "Network connection mode" }).inputValue(), "system",
    "reopening keeps the proxy mode");
  assert.equal(
    await retryForm.getByRole("checkbox", { name: "Automatically check service capabilities" }).isChecked(),
    false,
    "reopening keeps the capability auto-check setting",
  );
  await retryForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await retryForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await retryForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const failedRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  const failedRetry = page.waitForResponse(
    (response) => response.url().endsWith("/api/model-configs/connections")
      && response.request().method() === "POST" && response.status() === 503,
  );
  await retryForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const failedRetryBody = (await failedRetryRequest).postDataJSON();
  assert.equal(failedRetryBody.url, videoV2Url);
  assert.equal(failedRetryBody.connectionType, "api");
  assert.equal(failedRetryBody.authMode, "none");
  assert.equal(failedRetryBody.proxyMode, "system");
  assert.equal(failedRetryBody.capabilityAutoCheck, false);
  assert.equal(failedRetryBody.providerId, undefined,
    "a retry of an address that never saved sends no connection id");
  await failedRetry;
  await retryForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await retryForm.getByText(
    `Video generation was not saved: ${requestFailure}`,
    { exact: false },
  ).waitFor();
  const retryVideo = retryForm.getByRole("region", { name: "Video generation" });
  await retryVideo.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Local H3 (ComfyUI)" });
  await retryForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await retryForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const recoveredRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await retryForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const recoveredBody = (await recoveredRequest).postDataJSON();
  assert.equal(recoveredBody.url, minimaxUrl);
  assert.equal(recoveredBody.connectionType, "api");
  assert.equal(recoveredBody.authMode, "none");
  assert.equal(recoveredBody.proxyMode, "system");
  assert.equal(recoveredBody.capabilityAutoCheck, false);
  assert.ok(recoveredBody.providerId,
    "a retry that resolves to the saved address joins its connection");
  await retryForm.waitFor({ state: "hidden" });
  await page.unroute("**/api/model-configs/connections");
  const retryRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !retryBefore.has(item.id));
  assert.deepEqual(retryRows.map((item) => [item.url, item.modelId]),
    [[minimaxUrl, imageModel], [minimaxUrl, retriedVideoModel]],
    "a successful retry clears the rejection of the address that failed");
  assert.equal(new Set(retryRows.map((item) => item.providerId)).size, 1,
    "the retried modality joins the connection that already saved");
  assert.ok(retryRows.every((item) =>
    item.connectionType === "api" && item.authMode === "none"
    && item.proxyMode === "system" && item.capabilityAutoCheck === false),
  "the retry preserves the saved connection settings");
  createdIds.push(...retryRows.map((item) => item.id));

  const mergeBefore = new Set((await (await fetch(base + "/api/model-configs", { headers })).json())
    .map((item) => item.id));
  const mergeForm = await openConnectionForm(minimaxUrl, { connectionType: "api" });
  await mergeForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await mergeForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  await mergeForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await mergeForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await mergeForm.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: chatModels[0], exact: true }).check();
  await uncheckModels(mergeForm, [chatModels[1]]);
  await mergeForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).check();
  await mergeForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).check();
  await mergeForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await mergeForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await mergeForm.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  await mergeForm.getByText(
    "Audio generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  const mergeSaved = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !mergeBefore.has(item.id) && item.url === minimaxUrl);
  const mergeProviderId = mergeSaved.find((item) => item.kind === "agent")?.providerId;
  assert.ok(mergeProviderId, "the chat modality saved a connection receipt");
  createdIds.push(...mergeSaved.map((item) => item.id));
  await mergeForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Local H3 (ComfyUI)" });
  await mergeForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  await mergeForm.getByRole("checkbox", { name: "Audio generation", exact: true }).uncheck();
  const mergeRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await mergeForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const mergeRetryBody = (await mergeRetryRequest).postDataJSON();
  assert.deepEqual(mergeRetryBody.entries.map((entry) => entry.kind), ["video"],
    "only the corrected video modality is resent while audio stays rejected");
  assert.equal(mergeRetryBody.providerId, mergeProviderId);
  await mergeForm.getByText("Saved 2 modalities", { exact: true }).waitFor();
  await mergeForm.getByText(
    "Audio generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  assert.equal(
    await mergeForm.getByText(
      "Video generation was not saved: the configuration did not pass validation",
      { exact: false },
    ).count(),
    0,
    "a successful resend clears the previous rejection of that modality",
  );
  await mergeForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await mergeForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).uncheck();
  await mergeForm.getByRole("checkbox", { name: "speech-2.8-hd", exact: true }).waitFor();
  await mergeForm.getByRole("checkbox", { name: "speech-2.8-hd", exact: true }).check();
  const mergeFinalRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await mergeForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const mergeFinalBody = (await mergeFinalRequest).postDataJSON();
  assert.equal(mergeFinalBody.providerId, mergeProviderId);
  assert.deepEqual(mergeFinalBody.entries.map((entry) => entry.kind), ["audio"]);
  await mergeForm.waitFor({ state: "hidden" });
  const mergedRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !mergeBefore.has(item.id) && item.providerId === mergeProviderId);
  assert.deepEqual([...new Set(mergedRows.map((item) => item.kind))].sort(),
    ["agent", "audio", "video"],
    "the final retry receipt and saved rows keep the modalities saved by earlier passes");
  assert.ok(mergedRows.some((item) =>
    item.kind === "audio" && item.modelId === "speech-2.8-hd"));
  createdIds.push(...mergedRows.map((item) => item.id));

  const callbackPage = await browser.newPage({ locale: "en-US", viewport: { width: 1200, height: 900 } });
  try {
    await callbackPage.goto(`${base}/tests/browser/model_connection_fixture.html`);
    await callbackPage.evaluate(async () => {
      const { mountMergeCallbackFixture } = await import("/tests/browser/model_connection_fixture.tsx");
      window.callbackFixture = mountMergeCallbackFixture(document.getElementById("connection-fixture"));
    });
    const callbackForm = callbackPage.getByRole("form", { name: "Add a connection" });
    await callbackForm.getByRole("button", { name: "Save connection", exact: true }).click();
    await callbackForm.getByText("Saved 1 modality", { exact: true }).waitFor();
    await callbackForm.getByRole("checkbox", { name: "Audio generation", exact: true }).uncheck();
    await callbackForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
    await callbackForm.getByText("Saved 2 modalities", { exact: true }).waitFor();
    await callbackForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
    await callbackForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
    await callbackPage.waitForFunction(() => document.getElementById("fixture-saved")?.textContent);
    const callbackReceipt = JSON.parse(await callbackPage.locator("#fixture-saved").innerText());
    assert.deepEqual(callbackReceipt.saved.map((item) => item.kind), ["agent", "video", "audio"],
      "the final success callback keeps the Chat row saved by the first pass");
    assert.ok(callbackReceipt.saved.some((item) =>
      item.kind === "agent" && item.modelId === "chat-a"));
    assert.deepEqual(callbackReceipt.rejected, []);
    assert.deepEqual(callbackReceipt.kinds, ["agent", "video", "audio"]);
    const callbackBodies = await callbackPage.evaluate(() => window.callbackFixture.calls());
    assert.deepEqual(callbackBodies.map((body) => body.entries.map((entry) => entry.kind)),
      [["agent", "video", "audio"], ["video"], ["audio"]]);
  } finally {
    await callbackPage.close();
  }

  const parentRetryUrl = `http://127.0.0.1:12345/parent-retry/${suffix}`;
  const parentBefore = new Set((await (await fetch(base + "/api/model-configs", { headers })).json())
    .map((item) => item.id));
  const parentRetryForm = await openConnectionForm(parentRetryUrl, { connectionType: "api" });
  await parentRetryForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await parentRetryForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  await parentRetryForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await parentRetryForm.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  await parentRetryForm.getByRole("checkbox", { name: chatModels[0], exact: true }).check();
  await uncheckModels(parentRetryForm, [chatModels[1]]);
  await parentRetryForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).waitFor();
  await parentRetryForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).check();
  await parentRetryForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await parentRetryForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await parentRetryForm.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  const parentSaved = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !parentBefore.has(item.id) && item.url === parentRetryUrl);
  const parentProviderId = parentSaved.find((item) => item.kind === "agent")?.providerId;
  assert.ok(parentProviderId, "the partial save created a connection for its saved modality");
  createdIds.push(...parentSaved.map((item) => item.id));
  await parentRetryForm.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const parentService = dialog.getByRole("form", { name: "Add service" });
  await parentService.waitFor();
  const parentAutoCheck = parentService.getByRole("checkbox", {
    name: "Automatically check service capabilities",
  });
  const nextAutoCheck = !(await parentAutoCheck.isChecked());
  if (nextAutoCheck) await parentAutoCheck.check();
  else await parentAutoCheck.uncheck();
  await parentService.getByRole("combobox", { name: "Network connection mode" })
    .selectOption("system");
  await parentService
    .getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const parentMulti = dialog.getByRole("form", { name: "Add a connection" });
  await parentMulti.getByText("Saved 1 modality", { exact: true }).waitFor();
  await parentMulti.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  assert.equal(await parentMulti.getByRole("combobox", { name: "Network connection mode" }).inputValue(), "system",
    "reopening after a parent proxy edit uses the edited proxy mode");
  assert.equal(
    await parentMulti.getByRole("checkbox", { name: "Automatically check service capabilities" }).isChecked(),
    nextAutoCheck,
    "reopening after a parent auto-check edit uses the edited setting",
  );
  await parentMulti.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await parentMulti.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Local H3 (ComfyUI)" });
  await parentMulti.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await parentMulti.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const parentRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await parentMulti.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const parentRetryBody = (await parentRetryRequest).postDataJSON();
  assert.equal(parentRetryBody.url, parentRetryUrl);
  assert.equal(parentRetryBody.providerId, parentProviderId,
    "a retry after a parent proxy or auto-check edit still joins the saved connection");
  assert.equal(parentRetryBody.proxyMode, "system");
  assert.equal(parentRetryBody.capabilityAutoCheck, nextAutoCheck);
  await parentMulti.waitFor({ state: "hidden" });
  const parentRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !parentBefore.has(item.id) && item.providerId === parentProviderId);
  assert.deepEqual([...new Set(parentRows.map((item) => item.kind))].sort(), ["agent", "video"]);
  createdIds.push(...parentRows.map((item) => item.id));

  const modalIdentityUrl = `http://127.0.0.1:12345/modal-identity/${suffix}`;
  const modalEditedUrl = `http://127.0.0.1:12346/modal-identity-edited/${suffix}`;
  const modalIdentityBefore = new Set((await (await fetch(base + "/api/model-configs", { headers })).json())
    .map((item) => item.id));
  const modalIdentityForm = await openConnectionForm(modalIdentityUrl, { connectionType: "api" });
  await modalIdentityForm.getByLabel("Service URL (Base URL)").fill(modalEditedUrl);
  await modalIdentityForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await modalIdentityForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  await modalIdentityForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await modalIdentityForm.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  await uncheckModels(modalIdentityForm, [chatModels[1]]);
  await modalIdentityForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).waitFor();
  await modalIdentityForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).check();
  await modalIdentityForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await modalIdentityForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  await modalIdentityForm.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  const modalSaved = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !modalIdentityBefore.has(item.id) && item.url === modalEditedUrl);
  const modalProviderId = modalSaved.find((item) => item.kind === "agent")?.providerId;
  assert.ok(modalProviderId, "the modal-edited address saved its own connection");
  createdIds.push(...modalSaved.map((item) => item.id));
  await modalIdentityForm.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const modalIdentityService = dialog.getByRole("form", { name: "Add service" });
  await modalIdentityService.waitFor();
  assert.equal(
    await modalIdentityService.getByLabel("Service URL (Base URL)").inputValue(),
    modalIdentityUrl,
    "going back leaves the parent service address unchanged",
  );
  const modalAutoCheck = modalIdentityService.getByRole("checkbox", {
    name: "Automatically check service capabilities",
  });
  const nextModalAutoCheck = !(await modalAutoCheck.isChecked());
  if (nextModalAutoCheck) await modalAutoCheck.check();
  else await modalAutoCheck.uncheck();
  await modalIdentityService.getByRole("combobox", { name: "Network connection mode" })
    .selectOption("system");
  await modalIdentityService
    .getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const modalIdentityReopened = dialog.getByRole("form", { name: "Add a connection" });
  await modalIdentityReopened.getByText("Saved 1 modality", { exact: true }).waitFor();
  await modalIdentityReopened.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  assert.equal(
    await modalIdentityReopened.getByLabel("Service URL (Base URL)").inputValue(),
    modalEditedUrl,
    "the partial receipt reopens with the address that saved it",
  );
  assert.equal(
    await modalIdentityReopened.getByRole("combobox", { name: "Connection type" }).inputValue(),
    "api",
  );
  assert.equal(
    await modalIdentityReopened.getByRole("combobox", { name: "Network connection mode" }).inputValue(),
    "system",
    "a parent proxy edit still applies to the retained modal connection",
  );
  assert.equal(
    await modalIdentityReopened.getByRole("checkbox", {
      name: "Automatically check service capabilities",
    }).isChecked(),
    nextModalAutoCheck,
    "a parent auto-check edit still applies to the retained modal connection",
  );
  await modalIdentityReopened.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await modalIdentityReopened.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Local H3 (ComfyUI)" });
  await modalIdentityReopened.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await modalIdentityReopened.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const modalRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await modalIdentityReopened.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const modalRetryBody = (await modalRetryRequest).postDataJSON();
  assert.equal(modalRetryBody.url, modalEditedUrl);
  assert.equal(modalRetryBody.providerId, modalProviderId,
    "retrying after a parent non-identity edit still joins the modal-edited connection");
  assert.equal(modalRetryBody.proxyMode, "system");
  assert.equal(modalRetryBody.capabilityAutoCheck, nextModalAutoCheck);
  await modalIdentityReopened.waitFor({ state: "hidden" });
  const modalRetryRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !modalIdentityBefore.has(item.id) && item.url === modalEditedUrl);
  assert.deepEqual([...new Set(modalRetryRows.map((item) => item.kind))].sort(), ["agent", "video"]);
  assert.ok(modalRetryRows.every((item) => item.providerId === modalProviderId));
  const modalParentRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !modalIdentityBefore.has(item.id) && item.url === modalIdentityUrl);
  assert.deepEqual(modalParentRows, [],
    "the retry does not create a second connection at the parent service address");
  createdIds.push(...modalRetryRows.map((item) => item.id));

  const modalClearUrl = `http://127.0.0.1:12345/modal-clear/${suffix}`;
  const modalClearEditedUrl = `http://127.0.0.1:12346/modal-clear-edited/${suffix}`;
  const modalClearBefore = new Set((await (await fetch(base + "/api/model-configs", { headers })).json())
    .map((item) => item.id));
  const modalClearForm = await openConnectionForm(modalClearUrl, { connectionType: "api" });
  await modalClearForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await modalClearForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  await modalClearForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await modalClearForm.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  await uncheckModels(modalClearForm, [chatModels[1]]);
  await modalClearForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).waitFor();
  await modalClearForm.getByRole("checkbox", { name: rejectedVideoModel, exact: true }).check();
  await modalClearForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await modalClearForm.getByText("Saved 1 modality", { exact: true }).waitFor();
  const modalClearSaved = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !modalClearBefore.has(item.id) && item.url === modalClearUrl);
  createdIds.push(...modalClearSaved.map((item) => item.id));
  await modalClearForm.getByLabel("Service URL (Base URL)").fill(modalClearEditedUrl);
  await modalClearForm.getByText("Saved 1 modality", { exact: true }).waitFor({ state: "detached" });
  assert.equal(await modalClearForm.getByRole("button", { name: "Retry failed modalities", exact: true }).count(), 0);
  assert.equal(await modalClearForm.getByRole("button", { name: "Save connection", exact: true }).count(), 1);
  await modalClearForm.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const modalClearService = dialog.getByRole("form", { name: "Add service" });
  await modalClearService.waitFor();
  await modalClearService.getByRole("button", { name: "Cancel", exact: true }).click();

  const resumeUrl = `http://127.0.0.1:12345/resume/${suffix}`;
  const editedResumeUrl = `http://127.0.0.1:12345/resume-edited/${suffix}`;
  const resumeForm = await openConnectionForm(resumeUrl, { connectionType: "api", key: "fixture-key" });
  await resumeForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await resumeForm.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await resumeForm.getByRole("checkbox", { name: imageModel, exact: true }).waitFor();
  await resumeForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await resumeForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await resumeForm.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const editedService = dialog.getByRole("form", { name: "Add service" });
  await editedService.getByLabel("Service URL (Base URL)").fill(editedResumeUrl);
  await editedService.getByRole("checkbox", { name: "No key required" }).check();
  await editedService.getByRole("combobox", { name: "Network connection mode" }).selectOption("direct");
  await editedService.getByRole("checkbox", { name: "Automatically check service capabilities" }).check();
  const editedDiscover = "**/api/model-configs/discover";
  await page.route(editedDiscover, (route) => {
    const { url } = route.request().postDataJSON();
    return url === editedResumeUrl
      ? route.fulfill({ json: { models: chatModels } })
      : route.fallback();
  });
  await editedService.getByRole("button", { name: "Fetch models", exact: true }).click();
  await editedService.getByRole("checkbox", { name: chatModels[0], exact: true }).waitFor();
  await uncheckModels(editedService, [chatModels[1]]);
  await page.unroute(editedDiscover);
  await editedService
    .getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const editedMulti = dialog.getByRole("form", { name: "Add a connection" });
  await editedMulti.waitFor();
  assert.equal(await editedMulti.getByLabel("Service URL (Base URL)").inputValue(), editedResumeUrl,
    "reopening after a parent edit uses the edited address");
  assert.equal(await editedMulti.getByRole("combobox", { name: "Connection type" }).inputValue(), "api",
    "reopening after a parent edit keeps a connection type the parent form does not edit");
  assert.equal(await editedMulti.getByRole("checkbox", { name: "No key required" }).isChecked(), true,
    "reopening after a parent edit uses the edited authentication mode");
  assert.equal(await editedMulti.getByRole("combobox", { name: "Network connection mode" }).inputValue(), "direct",
    "reopening after a parent edit uses the edited proxy mode");
  assert.equal(
    await editedMulti.getByRole("checkbox", { name: "Automatically check service capabilities" }).isChecked(),
    true,
    "reopening after a parent edit uses the edited capability auto-check setting",
  );
  assert.equal(await editedMulti.getByRole("checkbox", { name: "Chat agent", exact: true }).isChecked(), true,
    "the parent modality stays enabled");
  assert.equal(await editedMulti.getByRole("checkbox", { name: chatModels[0], exact: true }).isChecked(), true,
    "reopening after a parent model edit uses the parent selection");
  assert.equal(await editedMulti.getByRole("checkbox", { name: chatModels[1], exact: true }).isChecked(), false,
    "the parent selection is not merged with the stale draft");
  assert.equal(await editedMulti.getByRole("checkbox", { name: "Image generation", exact: true }).isChecked(), false,
    "a stale modality selection from before the edit is discarded");
  assert.equal(await editedMulti.getByRole("checkbox", { name: "Video generation", exact: true }).isChecked(), false,
    "all stale modality selections from before the edit are discarded");
  await backToServiceList(editedResumeUrl);

  const rejectedForm = await openConnectionForm(higgsfieldUrl, { connectionType: "api" });
  await rejectedForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  const rejectedVideoRegion = rejectedForm.getByRole("region", { name: "Video generation" });
  await rejectedVideoRegion.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Higgsfield Open API" });
  await rejectedForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await rejectedForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await rejectedForm.getByRole("checkbox", { name: chatModels[0], exact: true }).check();
  await rejectedForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  await rejectedForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await rejectedForm.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  const higgsfieldRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && item.url === higgsfieldUrl);
  createdIds.push(...higgsfieldRows.map((item) => item.id));
  await backToServiceList(higgsfieldUrl);

  const speechForm = await openConnectionForm(minimaxUrl, { connectionType: "api" });
  await speechForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await speechForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await speechForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).waitFor();
  await uncheckModels(speechForm, [
    "MiniMax-M4", "MiniMax-M3.1-Flash", "speech-2.8-hd", "speech-2.8-turbo",
  ]);
  await speechForm.getByRole("checkbox", { name: chatModels[0], exact: true }).check();
  await speechForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).check();
  await speechForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await speechForm.getByText(
    "Audio generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  assert.doesNotMatch(await speechForm.locator(".cw-connection-receipt").innerText(),
    /[㐀-鿿]/, "an English receipt does not leak the server's Chinese diagnostic");
  if (output) {
    const receipt = speechForm.locator(".cw-connection-receipt");
    await receipt.scrollIntoViewIfNeeded();
    await receipt.screenshot({ path: `${output}/mapped-rejection-en.png` });
  }
  await backToServiceList(minimaxUrl);

  const genericForm = await openConnectionForm(minimaxUrl, { connectionType: "api" });
  await genericForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await genericForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await genericForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).waitFor();
  await uncheckModels(genericForm, ["MiniMax-M4", "MiniMax-M3.1-Flash", "speech-2.8-hd", "speech-2.8-turbo"]);
  await genericForm.getByRole("checkbox", { name: rejectedSpeechModel, exact: true }).check();
  await page.route("**/api/model-configs/connections", (route) => route.fulfill({
    json: { providerId: "unmapped-provider", saved: [], rejected: [
      { kind: "audio", code: "provider_code_from_the_future", message: "服务端的中文诊断" },
    ] },
  }));
  await genericForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await genericForm.getByText(
    "Audio generation was not saved: the service rejected the configuration",
    { exact: false },
  ).waitFor();
  assert.doesNotMatch(await genericForm.locator(".cw-connection-receipt").innerText(),
    /[㐀-鿿]/, "an unmapped code falls back to the localized generic reason");
  if (output) {
    const receipt = genericForm.locator(".cw-connection-receipt");
    await receipt.scrollIntoViewIfNeeded();
    await receipt.screenshot({ path: `${output}/unmapped-rejection-en.png` });
  }
  await page.unroute("**/api/model-configs/connections");
  await backToServiceList(minimaxUrl);

  const presetMergeForm = await openConnectionForm(minimaxUrl);
  const chatToggle = presetMergeForm.getByRole("checkbox", { name: "Chat agent", exact: true });
  await chatToggle.uncheck();
  await chatToggle.check();
  for (const name of ["Image generation", "Audio generation"]) {
    const kind = presetMergeForm.getByRole("checkbox", { name, exact: true });
    assert.equal(await kind.isChecked(), false, `${name} starts unchecked`);
    await kind.check();
  }
  await presetMergeForm.getByRole("checkbox", { name: "MiniMax-M4", exact: true }).waitFor();
  await presetMergeForm.getByRole("checkbox", { name: "speech-2.8-hd", exact: true }).waitFor();
  for (const name of [
    "MiniMax-M4", "MiniMax-M3.1-Flash",
    "MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed",
    "speech-2.8-hd", "speech-2.8-turbo",
  ]) {
    const presetModel = presetMergeForm.getByRole("checkbox", { name, exact: true });
    assert.equal(
      await presetModel.isChecked(),
      false,
      `${name} is listed from the provider preset without being selected`,
    );
    assert.match(
      await presetMergeForm.locator(`.cw-connection-model-row[data-model-id="${name}"]`).innerText(),
      /Unverified/,
      `${name} is marked as not returned by this discovery`,
    );
  }
  for (const id of [...chatModels, imageModel, rejectedSpeechModel]) {
    const discovered = presetMergeForm.getByRole("checkbox", { name: id, exact: true });
    assert.ok(await discovered.count(), `${id} from discovery stays listed`);
    assert.ok(await discovered.isChecked(), `${id} returned by this discovery is selected by default`);
    assert.doesNotMatch(
      await presetMergeForm.locator(`.cw-connection-model-row[data-model-id="${id}"]`).innerText(),
      /Unverified/,
      `${id} returned by this discovery is not marked unverified`,
    );
  }
  await backToServiceList(minimaxUrl);

  const soleForm = await openConnectionForm(higgsfieldUrl, {
    connectionType: "api",
    key: "fixture-only",
  });
  await soleForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await soleForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  await soleForm.getByRole("region", { name: "Video generation" })
    .getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Higgsfield Open API" });
  await soleForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await soleForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  const soleSave = page.waitForResponse(
    (response) => response.url().endsWith("/api/model-configs/connections")
      && response.request().method() === "POST",
  );
  await soleForm.getByRole("button", { name: "Save connection", exact: true }).click();
  assert.equal((await soleSave).status(), 400, "a group with no saved entry answers with an error");
  await soleForm.getByText(
    "Video generation was not saved: the configuration did not pass validation",
    { exact: false },
  ).waitFor();
  assert.ok(await soleForm.getByRole("button", { name: "Retry failed modalities", exact: true }).isVisible(),
    "a fully rejected group stays retryable without a server receipt");
  assert.equal(await soleForm.getByText(/^Saved \d+ modalit/, { exact: false }).count(), 0,
    "a pass that saved nothing does not claim saved modalities");
  assert.doesNotMatch(await soleForm.locator(".cw-connection-receipt").innerText(), /[㐀-鿿]/);
  await soleForm.getByRole("checkbox", { name: retriedVideoModel, exact: true }).uncheck();
  await soleForm.getByRole("checkbox", { name: "sand/magi-2", exact: true }).check();
  const soleRetry = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await soleForm.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const soleRetryBody = (await soleRetry).postDataJSON();
  assert.equal(soleRetryBody.providerId, undefined,
    "a retry of an unsaved address omits the connection id");
  assert.deepEqual(soleRetryBody.entries.map((entry) => entry.kind), ["video"]);
  await soleForm.waitFor({ state: "hidden" });
  const soleRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id)
      && item.url === higgsfieldUrl && item.modelId === "sand/magi-2");
  assert.equal(soleRows.length, 1, "the corrected model saves under the rejected address");
  createdIds.push(...soleRows.map((item) => item.id));

  const openrouterForm = await openConnectionForm(openrouterUrl, {
    connectionType: "api",
    key: "fixture-only",
  });
  await openrouterForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await openrouterForm.getByRole("checkbox", { name: "Image generation", exact: true }).check();
  await openrouterForm.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  assert.equal(
    await openrouterForm.getByRole("region", { name: "Image generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "openrouter",
    "OpenRouter address preselects the OpenRouter image protocol",
  );
  assert.equal(
    await openrouterForm.getByRole("region", { name: "Video generation" })
      .getByRole("combobox", { name: "Protocol" }).inputValue(),
    "openrouter",
    "OpenRouter address preselects the OpenRouter video protocol",
  );
  await openrouterForm.getByRole("checkbox", { name: "meta/muse-image-2", exact: true }).waitFor();
  await openrouterForm.getByRole("checkbox", { name: "meta/muse-video-2", exact: true }).waitFor();
  await openrouterForm.getByRole("checkbox", { name: "meta/muse-image-2", exact: true }).check();
  await openrouterForm.getByRole("checkbox", { name: "meta/muse-video-2", exact: true }).check();
  await openrouterForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await openrouterForm.waitFor({ state: "hidden" });
  const openrouterRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && item.url === openrouterUrl);
  assert.deepEqual(
    openrouterRows.map((item) => [item.kind, item.protocol, item.modelId]).sort(),
    [
      ["image", "openrouter", "meta/muse-image-2"],
      ["video", "openrouter", "meta/muse-video-2"],
    ],
    "OpenRouter image and video save together under protocol openrouter",
  );
  assert.equal(new Set(openrouterRows.map((item) => item.providerId)).size, 1);
  createdIds.push(...openrouterRows.map((item) => item.id));

  const ttsForm = await openConnectionForm(ttsUrl, { connectionType: "self_hosted" });
  await ttsForm.getByRole("checkbox", { name: "Chat agent", exact: true }).uncheck();
  await ttsForm.getByRole("checkbox", { name: "Audio generation", exact: true }).check();
  await ttsForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await ttsForm.getByRole("checkbox", { name: ttsModel, exact: true }).waitFor();
  await ttsForm.getByRole("combobox", { name: "Network connection mode", exact: true })
    .selectOption("system");
  assert.equal(await ttsForm.getByRole("checkbox", { name: ttsModel, exact: true }).count(), 0,
    "changing the proxy clears results fetched over another route");
  await ttsForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  await ttsForm.getByRole("checkbox", { name: ttsModel, exact: true }).waitFor();
  await ttsForm.getByRole("checkbox", { name: ttsModel, exact: true }).check();
  await ttsForm.getByRole("button", { name: "Save connection", exact: true }).click();
  await ttsForm.waitFor({ state: "hidden" });
  const ttsRow = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .find((item) => item.url === ttsUrl);
  assert.ok(ttsRow, "the TTS connection saved");
  assert.equal(ttsRow.connectionType, "self_hosted");
  assert.ok(ttsRow.inputRules.voiceLibrary, "a self-hosted vLLM TTS model exposes the voice library");
  createdIds.push(ttsRow.id);

  const optionDiscover = "**/api/model-configs/discover";
  await page.route(optionDiscover, (route) => route.fulfill({
    json: { models: [optionChatModel] },
  }));
  const optionService = await openConnectionForm(optionUrl, { multi: false });
  await optionService.getByRole("button", { name: "Fetch models", exact: true }).click();
  const optionModel = optionService.getByRole("checkbox", { name: optionChatModel, exact: true });
  await optionModel.waitFor();
  assert.equal(await optionModel.isChecked(), true, "a newly discovered model is selected");
  await optionService.locator(".cw-model-option")
    .filter({ hasText: optionChatModel }).locator(".cw-model-row-toggle").click();
  await optionService.getByRole("checkbox", { name: "Image understanding", exact: true }).uncheck();
  await optionService.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const optionMulti = dialog.getByRole("form", { name: "Add a connection" });
  const optionSaveRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await optionMulti.getByRole("button", { name: "Save connection", exact: true }).click();
  const optionBody = (await optionSaveRequest).postDataJSON();
  assert.deepEqual(
    optionBody.entries.find((entry) => entry.kind === "agent")
      .modelOptions[optionChatModel].inputModalities,
    ["text"],
    "per-model options configured before opening the connection form survive the save payload",
  );
  await optionMulti.waitFor({ state: "hidden" });
  await page.unroute(optionDiscover);
  const optionRow = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .find((item) => item.modelId === optionChatModel);
  assert.ok(optionRow, "the configured model saved through the connection form");
  assert.deepEqual(optionRow.inputModalities, ["text"],
    "the text-only model persists its modalities after the connection save");
  createdIds.push(optionRow.id);

  const reuseBefore = await (await fetch(base + "/api/model-configs", { headers })).json();
  const reuseBeforeUrlIds = reuseBefore
    .filter((item) => item.url === connectionUrl).map((item) => item.id).sort();
  const reuseService = await openConnectionForm(connectionUrl, { multi: false });
  const reuseButton = reuseService.getByRole("button", { name: /Reuse saved connection/ });
  await reuseButton.waitFor();
  await reuseButton.click();
  assert.equal(
    await reuseService.getByRole("button", { name: "Configure other modalities too", exact: true }).count(),
    0,
    "reusing a saved connection hides the multi-modal step",
  );
  await reuseService.getByRole("button", { name: "Save service", exact: true }).click();
  await reuseService.waitFor({ state: "hidden" });
  const reuseAfter = await (await fetch(base + "/api/model-configs", { headers })).json();
  const reusedRows = reuseAfter.filter((item) => item.url === connectionUrl);
  assert.deepEqual(reusedRows.map((item) => item.id).sort(), reuseBeforeUrlIds,
    "keyless connection reuse creates no new rows or provider");
  assert.equal(reuseAfter.length, reuseBefore.length,
    "keyless connection reuse keeps the stored row count unchanged");
  assert.equal(new Set(reusedRows.map((item) => item.providerId)).size, 1,
    "keyless connection reuse keeps the existing provider id");

  const staleParentUrl = `http://127.0.0.1:12345/stale-parent/${suffix}`;
  const staleModalUrl = `http://127.0.0.1:12346/stale-modal/${suffix}`;
  const staleParentModel = `stale-parent-chat-${suffix}`;
  const staleModalModel = `stale-modal-chat-${suffix}`;
  const staleParentDiscover = "**/api/model-configs/discover";
  await page.route(staleParentDiscover, (route) => route.fulfill({
    json: { models: [staleParentModel] },
  }));
  const staleParentForm = await openConnectionForm(staleParentUrl, { multi: false });
  await staleParentForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  const staleParentCheckbox = staleParentForm.getByRole("checkbox", { name: staleParentModel, exact: true });
  await staleParentCheckbox.waitFor();
  assert.equal(await staleParentCheckbox.isChecked(), true,
    "the parent form selects a model at its own address before opening the modal");
  await staleParentForm.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const staleModal = dialog.getByRole("form", { name: "Add a connection" });
  await staleModal.getByLabel("Service URL (Base URL)").fill(staleModalUrl);
  const staleModalDiscover = "**/api/model-configs/discover-many";
  await page.route(staleModalDiscover, (route) => {
    const { kinds, url } = route.request().postDataJSON();
    if (url !== staleModalUrl) return route.fallback();
    return route.fulfill({
      json: {
        results: kinds.map(({ kind, protocol }) => ({
          kind, protocol, error: null, models: kind === "agent" ? [staleModalModel] : [],
        })),
      },
    });
  });
  await staleModal.getByRole("button", { name: "Fetch models", exact: true }).click();
  const staleModalCheckbox = staleModal.getByRole("checkbox", { name: staleModalModel, exact: true });
  await staleModalCheckbox.waitFor();
  assert.equal(await staleModalCheckbox.isChecked(), true,
    "the modal selects a model discovered at its edited address");
  const staleConnections = "**/api/model-configs/connections";
  await page.route(staleConnections, (route) => route.fulfill({
    status: 503,
    json: { detail: "rejected for test" },
  }));
  await staleModal.getByRole("button", { name: "Save connection", exact: true }).click();
  await staleModal.getByRole("button", { name: "Retry failed modalities", exact: true }).waitFor();
  await page.unroute(staleConnections);
  await staleModal.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const staleService = dialog.getByRole("form", { name: "Add service" });
  await staleService.waitFor();
  await staleService.locator("details.cw-model-connection-details summary").click();
  const staleAutoCheck = staleService.getByRole("checkbox", {
    name: "Automatically check service capabilities",
  });
  const staleNextAutoCheck = !(await staleAutoCheck.isChecked());
  if (staleNextAutoCheck) await staleAutoCheck.check();
  else await staleAutoCheck.uncheck();
  await staleService.getByRole("combobox", { name: "Network connection mode" }).selectOption("system");
  await staleService.getByRole("button", { name: "Fetch models", exact: true }).click();
  await staleService.getByRole("checkbox", { name: staleParentModel, exact: true }).waitFor();
  await staleService.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const staleReopened = dialog.getByRole("form", { name: "Add a connection" });
  await staleReopened.waitFor();
  assert.equal(await staleReopened.getByLabel("Service URL (Base URL)").inputValue(), staleModalUrl,
    "the modal keeps the address that owns its rejected attempt");
  assert.equal(
    await staleReopened.getByRole("combobox", { name: "Network connection mode" }).inputValue(),
    "system",
    "a parent proxy edit still applies when the modal retains its own kinds",
  );
  assert.equal(
    await staleReopened.getByRole("checkbox", { name: "Automatically check service capabilities" }).isChecked(),
    staleNextAutoCheck,
    "a parent auto-check edit still applies when the modal retains its own kinds",
  );
  assert.equal(
    await staleReopened.getByRole("checkbox", { name: staleParentModel, exact: true }).count(),
    0,
    "models selected at the parent address are not shown under the retained modal address",
  );
  const staleReopenedCheckbox = staleReopened.getByRole("checkbox", { name: staleModalModel, exact: true });
  assert.equal(await staleReopenedCheckbox.isChecked(), true,
    "the modal keeps its own selected model at the retained modal address");
  await page.unroute(staleModalDiscover);
  await page.unroute(staleParentDiscover);
  const staleRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await staleReopened.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const staleRetryBody = (await staleRetryRequest).postDataJSON();
  assert.equal(staleRetryBody.url, staleModalUrl);
  assert.deepEqual(staleRetryBody.entries.map((entry) => entry.kind), ["agent"]);
  assert.deepEqual(staleRetryBody.entries[0].modelIds, [staleModalModel],
    "retrying after parent non-identity edits submits the modal address's own model selection");
  assert.equal(
    staleRetryBody.entries.some((entry) => entry.modelIds.includes(staleParentModel)),
    false,
    "the parent address's model is never submitted to the retained modal address",
  );
  await staleReopened.waitFor({ state: "hidden" });
  const staleRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && item.url === staleModalUrl);
  assert.equal(staleRows.length, 1, "the retried modal model saves under the modal address");
  assert.equal(staleRows[0].modelId, staleModalModel);
  createdIds.push(...staleRows.map((item) => item.id));

  const staleSavedParentUrl = `http://127.0.0.1:12345/stale-saved-parent/${suffix}`;
  const staleSavedModalUrl = `http://127.0.0.1:12346/stale-saved-modal/${suffix}`;
  const staleSavedParentModel = `stale-saved-parent-chat-${suffix}`;
  const staleSavedModalModel = `stale-saved-modal-chat-${suffix}`;
  const staleSavedParentDiscover = "**/api/model-configs/discover";
  await page.route(staleSavedParentDiscover, (route) => {
    const { url } = route.request().postDataJSON();
    if (url !== staleSavedParentUrl) return route.fallback();
    return route.fulfill({ json: { models: [staleSavedParentModel] } });
  });
  const staleSavedParentForm = await openConnectionForm(staleSavedParentUrl, { multi: false });
  await staleSavedParentForm.getByRole("button", { name: "Fetch models", exact: true }).click();
  const staleSavedParentCheckbox = staleSavedParentForm.getByRole("checkbox", { name: staleSavedParentModel, exact: true });
  await staleSavedParentCheckbox.waitFor();
  assert.equal(await staleSavedParentCheckbox.isChecked(), true,
    "the parent form selects a model at its own address before opening the saved-receipt modal");
  await staleSavedParentForm.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const staleSavedModal = dialog.getByRole("form", { name: "Add a connection" });
  await staleSavedModal.getByLabel("Service URL (Base URL)").fill(staleSavedModalUrl);
  const staleSavedModalDiscover = "**/api/model-configs/discover-many";
  await page.route(staleSavedModalDiscover, (route) => {
    const { kinds, url } = route.request().postDataJSON();
    if (url !== staleSavedModalUrl) return route.fallback();
    return route.fulfill({
      json: {
        results: kinds.map(({ kind, protocol }) => ({
          kind, protocol, error: null,
          models: kind === "agent"
            ? [staleSavedModalModel]
            : kind === "video"
              ? (protocol === "bigmodel_video" ? [rejectedVideoModel] : [retriedVideoModel])
              : [],
        })),
      },
    });
  });
  await staleSavedModal.getByRole("button", { name: "Fetch models", exact: true }).click();
  const staleSavedModalCheckbox = staleSavedModal.getByRole("checkbox", { name: staleSavedModalModel, exact: true });
  await staleSavedModalCheckbox.waitFor();
  assert.equal(await staleSavedModalCheckbox.isChecked(), true,
    "the modal selects an agent model discovered at its edited address");
  await staleSavedModal.getByRole("checkbox", { name: "Video generation", exact: true }).check();
  const staleSavedVideoRegion = staleSavedModal.getByRole("region", { name: "Video generation" });
  await staleSavedVideoRegion.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "Zhipu BigModel video API (CogVideoX-3)" });
  const staleSavedRejectedVideo = staleSavedModal.getByRole("checkbox", { name: rejectedVideoModel, exact: true });
  await staleSavedRejectedVideo.waitFor();
  await staleSavedRejectedVideo.check();
  await staleSavedModal.getByRole("button", { name: "Save connection", exact: true }).click();
  await staleSavedModal.getByText("Saved 1 modality", { exact: true }).waitFor();
  await staleSavedModal.getByText("Video generation was not saved", { exact: false }).waitFor();
  const staleSavedRows = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && item.url === staleSavedModalUrl);
  createdIds.push(...staleSavedRows.map((item) => item.id));
  assert.deepEqual(staleSavedRows.map((item) => [item.kind, item.modelId]),
    [["agent", staleSavedModalModel]],
    "the partial receipt saved the modal's agent model and rejected its video modality");
  const staleSavedProviderId = staleSavedRows[0].providerId;
  await staleSavedModal.getByRole("button", { name: "Back to the service form", exact: true }).click();
  const staleSavedService = dialog.getByRole("form", { name: "Add service" });
  await staleSavedService.waitFor();
  await staleSavedService.locator("details.cw-model-connection-details summary").click();
  const staleSavedAutoCheck = staleSavedService.getByRole("checkbox", {
    name: "Automatically check service capabilities",
  });
  const staleSavedNextAutoCheck = !(await staleSavedAutoCheck.isChecked());
  if (staleSavedNextAutoCheck) await staleSavedAutoCheck.check();
  else await staleSavedAutoCheck.uncheck();
  await staleSavedService.getByRole("combobox", { name: "Network connection mode" }).selectOption("system");
  await staleSavedService.getByRole("button", { name: "Fetch models", exact: true }).click();
  await staleSavedService.getByRole("checkbox", { name: staleSavedParentModel, exact: true }).waitFor();
  await staleSavedService.getByRole("button", { name: "Configure other modalities too", exact: true }).click();
  const staleSavedReopened = dialog.getByRole("form", { name: "Add a connection" });
  await staleSavedReopened.waitFor();
  await staleSavedReopened.getByText("Saved 1 modality", { exact: true }).waitFor();
  await staleSavedReopened.getByText("Video generation was not saved", { exact: false }).waitFor();
  assert.equal(await staleSavedReopened.getByLabel("Service URL (Base URL)").inputValue(), staleSavedModalUrl,
    "the modal keeps the address that owns its partial saved receipt");
  assert.equal(
    await staleSavedReopened.getByRole("combobox", { name: "Network connection mode" }).inputValue(),
    "system",
    "a parent proxy edit still applies when the modal retains its saved-receipt kinds",
  );
  assert.equal(
    await staleSavedReopened.getByRole("checkbox", { name: "Automatically check service capabilities" }).isChecked(),
    staleSavedNextAutoCheck,
    "a parent auto-check edit still applies when the modal retains its saved-receipt kinds",
  );
  assert.equal(
    await staleSavedReopened.getByRole("checkbox", { name: staleSavedParentModel, exact: true }).count(),
    0,
    "models selected at the parent address are not shown under the saved-receipt modal address",
  );
  assert.equal(
    await staleSavedReopened.getByRole("checkbox", { name: staleSavedModalModel, exact: true }).isChecked(),
    true,
    "the modal keeps its own saved agent model at the retained modal address",
  );
  const staleSavedVideo = staleSavedReopened.getByRole("region", { name: "Video generation" });
  await staleSavedVideo.getByRole("combobox", { name: "Protocol" })
    .selectOption({ label: "MiniMax official video V2" });
  await staleSavedReopened.getByRole("checkbox", { name: retriedVideoModel, exact: true }).waitFor();
  await staleSavedReopened.getByRole("checkbox", { name: retriedVideoModel, exact: true }).check();
  await page.unroute(staleSavedModalDiscover);
  await page.unroute(staleSavedParentDiscover);
  const staleSavedRetryRequest = page.waitForRequest(
    (request) =>
      request.method() === "POST" &&
      request.url().endsWith("/api/model-configs/connections"),
  );
  await staleSavedReopened.getByRole("button", { name: "Retry failed modalities", exact: true }).click();
  const staleSavedRetryBody = (await staleSavedRetryRequest).postDataJSON();
  assert.equal(staleSavedRetryBody.url, staleSavedModalUrl);
  assert.equal(staleSavedRetryBody.providerId, staleSavedProviderId,
    "a saved-receipt retry joins the connection stored at the modal address");
  assert.deepEqual(staleSavedRetryBody.entries.map((entry) => entry.kind), ["video"]);
  assert.deepEqual(staleSavedRetryBody.entries[0].modelIds, [retriedVideoModel],
    "retrying after parent non-identity edits submits the modal address's own rejected-modality selection");
  await staleSavedReopened.waitFor({ state: "hidden" });
  const staleSavedAfter = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => !beforeIds.has(item.id) && item.url === staleSavedModalUrl);
  createdIds.push(...staleSavedAfter.map((item) => item.id));
  assert.deepEqual(staleSavedAfter.map((item) => [item.providerId, item.kind, item.modelId]).sort(),
    [
      [staleSavedProviderId, "agent", staleSavedModalModel],
      [staleSavedProviderId, "video", retriedVideoModel],
    ],
    "the saved-receipt retry stores the corrected modality under the retained modal connection");
  assert.equal(staleSavedAfter.some((item) => item.modelId === staleSavedParentModel), false,
    "the parent address's model is never stored under the saved-receipt modal address");

  assert.deepEqual(errors, []);

  await dialog.getByRole("button", { name: "Overview", exact: true }).click();
  const videoRow = dialog.locator(".cw-model-setup-row").filter({ hasText: "Video model" });
  await videoRow.getByRole("button").first().click();
  const service = dialog.locator(".cw-model-service").filter({ hasText: connectionUrl });
  for (const [category, modelId] of [["Video", retriedVideoModel], ["Chat", chatModels[0]], ["Image", imageModel]]) {
    await dialog.getByRole("button", { name: category, exact: true }).click();
    await service.first().waitFor();
    assert.equal(await service.count(), 1);
    const row = await service.first().innerText();
    assert.ok(row.includes(modelId), row);
  }
  const legacyUrl = `https://video.example.org/${suffix}/v1`;
  const legacyResponse = await fetch(base + "/api/model-configs", {
    method: "POST", headers,
    body: JSON.stringify({
      kind: "video", modelId: retriedVideoModel, url: legacyUrl, connectionType: "self_hosted",
      protocol: "comfyui", authMode: "bearer", apiKey: "fixture-key", capabilityAutoCheck: false,
    }),
  });
  assert.ok(legacyResponse.ok);
  const legacy = await legacyResponse.json();
  createdIds.push(legacy.id);
  await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?setup=models`);
  await videoRow.getByRole("button").first().click();
  const legacyService = dialog.locator(".cw-model-service").filter({ hasText: legacyUrl });
  await legacyService.getByRole("button", { name: "Manage" }).click();
  const editService = dialog.getByRole("form", { name: "Edit service" });
  await editService.getByRole("combobox", { name: "Provider" }).click();
  await page.getByRole("option", { name: /vLLM-Omni video API/ }).click();
  await editService.getByRole("button", { name: "Save service" }).click();
  await legacyService.waitFor();
  const repaired = (await (await fetch(base + "/api/model-configs", { headers })).json())
    .filter((item) => item.url === legacyUrl);
  assert.deepEqual(repaired.map((item) => [item.id, item.modelId, item.protocol, item.authMode]),
    [[legacy.id, retriedVideoModel, "vllm_omni", "bearer"]]);
  assert.notEqual(repaired[0].localRuntimeRunning, false);

  const wizardProjectId = crypto.randomUUID();
  const wizardCreate = await fetch(`${base}/api/creation/projects/${wizardProjectId}/commands`, {
    method: "POST", headers,
    body: JSON.stringify({
      projectId: wizardProjectId, commandId: crypto.randomUUID(), type: "project.create",
      payload: { name: `Wizard journey ${wizardProjectId.slice(0, 8)}` },
    }),
  });
  assert.ok(wizardCreate.ok, await wizardCreate.text());
  const firstRun = await browser.newPage({ locale: "en-US", viewport: { width: 1440, height: 1000 } });
  try {
    const wizard = firstRun.locator("dialog");
    await firstRun.goto(`${base}/ai-tool/ai-canvas/${wizardProjectId}`);
    await wizard.getByRole("button", { name: "Get started", exact: true }).click();
    await wizard.getByRole("button", { name: "Set up a language model", exact: true }).click();
    await wizard.getByRole("button", { name: "Add a language model", exact: true }).click();
    await wizard.getByRole("button", { name: "Save and continue", exact: true }).waitFor();
    assert.equal(
      await wizard.getByRole("button", { name: "Configure other modalities too", exact: true }).count(),
      0,
      "the first-run wizard keeps its single-kind form",
    );
  } finally {
    await firstRun.close();
  }

  console.log("Multimodal connection saved two modalities, then retried only the rejected one");
} finally {
  await browser.close();
  for (const id of createdIds) await fetch(base + "/api/model-configs/" + id, { method: "DELETE", headers });
  const urls = [connectionUrl, ttsUrl, higgsfieldUrl, minimaxUrl, openrouterUrl, "https://api.minimax.cn/v2", optionUrl, `http://127.0.0.1:12345/parent-retry/${suffix}`, `http://127.0.0.1:12345/modal-identity/${suffix}`, `http://127.0.0.1:12346/modal-identity-edited/${suffix}`, `http://127.0.0.1:12345/modal-clear/${suffix}`, `http://127.0.0.1:12346/modal-clear-edited/${suffix}`, `http://127.0.0.1:12345/stale-parent/${suffix}`, `http://127.0.0.1:12346/stale-modal/${suffix}`, `http://127.0.0.1:12345/stale-saved-parent/${suffix}`, `http://127.0.0.1:12346/stale-saved-modal/${suffix}`];
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const after = await (await fetch(base + "/api/model-configs", { headers })).json();
    const ours = after.filter((row) => urls.includes(row.url) && !beforeIds.has(row.id));
    if (!ours.length) break;
    for (const item of ours) await fetch(base + "/api/model-configs/" + item.id, { method: "DELETE", headers });
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  const remaining = await (await fetch(base + "/api/model-configs", { headers })).json();
  assert.deepEqual(remaining.filter((item) => urls.includes(item.url) && !beforeIds.has(item.id)), []);
}
