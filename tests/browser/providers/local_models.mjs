import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5182";
const headers = {
  "X-OpenDirector-Request": "1",
  "Content-Type": "application/json",
};
const browser = await launchBrowser();
const evidence = process.env.OPENDIRECTOR_LOCAL_EVIDENCE;
if (evidence) await mkdir(evidence, { recursive: true });

async function waitState(id, state) {
  const deadline = Date.now() + 10000;
  while (Date.now() < deadline) {
    const snapshot = await fetch(base + "/api/local-models", { headers }).then(
      (result) => result.json(),
    );
    if (snapshot.deployments.find((item) => item.id === id)?.state === state)
      return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Deployment did not reach ${state}`);
}

async function installRoute(page, url, handler) {
  const active = new Set();
  let closed = false;
  const wrapped = async (route) => {
    if (closed) {
      await route.continue().catch(() => {});
      return;
    }
    const task = Promise.resolve().then(() => handler(route));
    active.add(task);
    try {
      await task;
    } catch (error) {
      if (!closed) throw error;
    } finally {
      active.delete(task);
    }
  };
  await page.route(url, wrapped);
  return async () => {
    closed = true;
    await page.unroute(url, wrapped);
    await Promise.allSettled([...active]);
  };
}

async function installSnapshotRoute(page, snapshotUrl, transform) {
  return installRoute(page, snapshotUrl, async (route) => {
    const response = await fetch(base + "/api/local-models?library=true", {
      headers,
      cache: "no-store",
    });
    if (!response.ok)
      throw new Error(`Snapshot fixture request failed: ${response.status}`);
    const result = await transform(await response.json());
    if (result && typeof result === "object" && "fixtureStatus" in result)
      await route
        .fulfill({ status: result.fixtureStatus, json: result.fixtureBody })
        .catch(() => {});
    else await route.fulfill({ json: result }).catch(() => {});
  });
}

async function waitEnabled(locator, timeout = 5000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await locator.isEnabled()) return;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.ok(await locator.isEnabled());
}

async function checkTranscription(page, projectId, zh) {
  const models = base + "/api/local-models";
  const deploy = async (recipeId) => {
    const response = await fetch(models, { method: "POST", headers, body: JSON.stringify({ recipeId }) });
    assert.equal(response.status, 202);
    const deployment = await response.json();
    await waitState(deployment.id, "ready");
    return deployment;
  };
  const stop = async ({ id }) => {
    const response = await fetch(models + "/" + id + "/stop", { method: "POST", headers });
    assert.equal(response.status, 204);
  };
  const moss = await deploy("moss-transcribe-diarize");
  const qwen = await deploy("qwen3-asr-0.6b");
  const panel = page.locator(".cw-node-task-panel");
  const audioTools = page.getByRole("button", { name: zh ? "音频工具" : "Audio tools", exact: true });
  const transcribeItem = page.getByRole("menuitem", { name: zh ? "语音转录" : "Transcribe speech", exact: true });
  const clickTranscribe = async () => {
    await audioTools.click();
    await transcribeItem.click();
  };
  const audio = page.locator(".react-flow__node").filter({ hasText: "demo.wav" });
  const tasksUrl = base + "/api/creation/projects/" + projectId + "/tool-tasks";
  await page.setViewportSize({ width: 1490, height: 900 });
  await page.getByLabel(zh ? "选择本地素材文件" : "Choose local asset files", { exact: true }).setInputFiles({
    name: "demo.wav",
    mimeType: "audio/wav",
    buffer: execFileSync("ffmpeg", ["-v", "error", "-f", "lavfi", "-i", "sine=440", "-t", "1", "-f", "wav", "pipe:1"]),
  });
  await audio.click({ position: { x: 20, y: 20 } });
  await clickTranscribe();
  const picker = panel.getByRole("combobox");
  await picker.waitFor();
  assert.deepEqual(await picker.locator("option").evaluateAll(items => items.map(item => item.value)), [moss.configId, qwen.configId]);
  assert.equal(await picker.inputValue(), moss.configId);
  await picker.press("Escape");
  await panel.waitFor({ state: "hidden" });

  await stop(moss);
  const accepted = page.waitForResponse(r => r.url() === tasksUrl && r.request().method() === "POST");
  await clickTranscribe();
  const response = await accepted;
  assert.equal(response.status(), 202);
  assert.equal((await response.json()).modelConfigIds["audio.transcribe"], qwen.configId);
  assert.equal(await panel.count(), 0);
  const result = page.locator(".react-flow__node").filter({ hasText: "Welcome to OpenDirector." });
  await result.waitFor();
  await page.reload();
  await result.waitFor();

  await stop(qwen);
  await audio.click({ position: { x: 20, y: 20 } });
  await clickTranscribe();
  await panel.getByText(zh ? /暂无可用的转录模型/ : /No transcription model is available/).waitFor();
  await panel.getByRole("button", { name: zh ? "模型设置" : "Model settings" }).waitFor();
  const { tasks } = await fetch(tasksUrl, { headers }).then(r => r.json());
  assert.equal(tasks.length, 1);
  assert.equal(tasks[0].status, "succeeded");
  assert.equal(tasks[0].outputs.length, 1);
  for (const { id } of [moss, qwen])
    assert.equal((await fetch(models + "/" + id, { method: "DELETE", headers })).status, 204);
}

async function checkCudaSetup(page, dialog, locale, zh) {
  const snapshotUrl = "**/api/local-models?library=true";
  const recipeId = "moss-image-sft-cuda-4step";
  const actionUrl = "**/api/local-models/recipes/" + recipeId + "/actions";
  let submitted;
  await page.route(snapshotUrl, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    Object.assign(json.device, { supported: true, gpuName: "Fixture GPU", vramBytes: 24 * 2 ** 30, weightsFreeBytes: 100 * 2 ** 30 });
    for (const model of json.library) {
      for (const recipe of model.recipes)
        recipe.platformSupported = recipe.engine === "vllm-omni" && recipe.backend === "cuda";
    }
    if (submitted) json.deployments.push({
      id: "fixture-cuda", recipeId, state: "downloading", installed: false,
      attempt: 1, statusRevision: 1,
      progress: { phase: "merging_adapter", completed: 126, total: 252 },
    });
    await route.fulfill({ response, json });
  });
  await page.route(actionUrl, (route) => {
    submitted = route.request().postDataJSON();
    return route.fulfill({ json: {} });
  });
  await page.locator(".cw-library-reload").click();
  await dialog.getByText("Fixture GPU", { exact: true }).waitFor();
  const image = page.locator(".cw-local-card").filter({ hasText: "MOSS-Image-SFT" });
  await image.getByRole("button", { name: zh ? "部署模型" : "Set up model", exact: true }).click();
  const turbo = dialog.getByRole("switch");
  assert.ok(await turbo.isChecked() && await turbo.isDisabled());
  await dialog.getByText(zh ? /独立的模型副本/ : /a separate copy/).waitFor();
  await dialog.getByText(zh ? "下载模型权重" : "Download model weights", { exact: true }).waitFor();
  if (evidence) await dialog.screenshot({ path: evidence + "/cuda-setup-" + locale + ".png" });
  await dialog.getByRole("button", { name: zh ? "下载并启动" : "Download and start", exact: true }).click();
  await dialog.getByText(zh ? "正在合并 LoRA 权重" : "Merging LoRA weights", { exact: true }).waitFor();
  await dialog.getByText("126 / 252", { exact: true }).waitFor();
  assert.equal(await dialog.locator("progress").evaluate((bar) => bar.position), 0.5);
  await dialog.locator(".cw-local-wizard-actions button:enabled").waitFor();
  assert.deepEqual(submitted, { action: "deploy" });
  assert.equal(await dialog.locator(".cw-local-transfer").count(), 0);
  if (evidence) await dialog.screenshot({ path: evidence + "/cuda-merge-" + locale + ".png" });
  await dialog.locator(".cw-local-back").click();
  await page.unroute(snapshotUrl);
  await page.unroute(actionUrl);
}

async function checkScrolling(page, section) {
  const region = page.locator(".cw-omni-models");
  for (const viewport of [
    { width: 998, height: 774 },
    { width: 900, height: 600 },
    { width: 560, height: 700 },
  ]) {
    await page.setViewportSize(viewport);
    await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    const bounds = await region.boundingBox();
    assert.ok(bounds, `${section}: local model panel is visible`);
    const size = await region.evaluate((element) => ({
      height: element.clientHeight,
      content: element.scrollHeight,
    }));
    const host = await page.locator(".cw-settings-body").boundingBox();
    await page.mouse.move(
      bounds.x + bounds.width - 20,
      bounds.y + Math.min(bounds.height, host.height) / 2,
    );
    await page.mouse.wheel(0, 10000);
    await page.waitForFunction(
      () => {
        const panel = document.querySelector(".cw-omni-models");
        const footer = Array.from(panel.querySelectorAll(".cw-local-note, .cw-local-storage summary")).at(-1);
        const bounds = panel.getBoundingClientRect();
        const bottom = footer.getBoundingClientRect();
        return panel.scrollHeight - panel.clientHeight - panel.scrollTop < 2 &&
          bottom.top >= bounds.top && bottom.bottom <= bounds.bottom + 1;
      },
      null,
      { timeout: 3000 },
    );
    assert.ok(
      viewport.width !== 560 || size.content > size.height,
      `${section}: narrow fixture exercises overflow`,
    );
    if (evidence && viewport.width === 998)
      await page.screenshot({
        path: `${evidence}/${section.replaceAll(" ", "-")}-bottom.png`,
      });
    await page.mouse.wheel(0, -10000);
    await page.waitForFunction(
      () => document.querySelector(".cw-omni-models").scrollTop === 0,
    );
  }
  await page.setViewportSize({ width: 998, height: 774 });
}

async function checkH3DeployBlockers(page, locale, zh, evidence) {
  const copy = zh ? {
    license: "我已了解并接受 ComfyUI（GPL-3.0）与 MiniMax H3 社区许可",
    licenseBlocker: "请先勾选上方许可声明以启用下载。",
    noCapability: "请先选择至少一项要下载的能力。",
    busy: "当前有本地模型操作正在处理，请等待完成后再下载。",
    installing: "正在安装，安装完成后可继续下载。",
    installButton: "下载所选能力",
    installingButton: "正在安装…",
    close: "关闭",
  } : {
    license: "I understand and accept the ComfyUI (GPL-3.0) and MiniMax H3 community licenses",
    licenseBlocker: "Accept the license above to enable downloading.",
    noCapability: "Select at least one capability before downloading.",
    busy: "Wait for the current local model operation to finish before downloading.",
    installing: "Installation is in progress. Download is available again when it finishes.",
    installButton: "Download selected",
    installingButton: "Installing…",
    close: "Close",
  };
  const blockerId = "cw-local-install-blocker";
  const h3 = page.locator(".cw-local-dialog");
  const license = h3.locator(".cw-local-license input");
  const download = h3.locator(".cw-local-dialog-actions .cw-settings-button-primary");
  const reason = h3.locator("#" + blockerId);
  const snap = async (state) => {
    if (!evidence) return;
    await page.screenshot({ path: `${evidence}/h3-blocker-${state}-${locale}-page.png` });
    await h3.screenshot({ path: `${evidence}/h3-blocker-${state}-${locale}-dialog.png` });
  };
  const waitReason = async (text) => {
    await page.waitForFunction(({ id, expected }) => document.getElementById(id)?.innerText.trim() === expected,
      { id: blockerId, expected: text });
    assert.equal(await reason.getAttribute("role"), "status");
    assert.equal(await reason.getAttribute("aria-live"), "polite");
    assert.equal(await reason.getAttribute("aria-atomic"), "true");
    assert.equal(await download.isDisabled(), true);
    assert.equal(await download.getAttribute("aria-describedby"), blockerId);
    assert.equal(await license.getAttribute("aria-describedby"), blockerId);
  };
  await page.setViewportSize({ width: 1440, height: 900 });
  await h3.locator(".cw-local-hardware table tbody tr").first().waitFor();
  assert.equal(await h3.locator(".cw-local-hardware tbody td.cw-check-ok").count(), 6);
  assert.equal(await h3.getByRole("checkbox", { name: copy.license, exact: true }).count(), 1);
  assert.equal(await license.isChecked(), false);
  assert.equal(await h3.locator(".cw-local-ability input:checked").count(), 4);
  assert.equal((await download.innerText()).trim(), copy.installButton);
  await waitReason(copy.licenseBlocker);
  await snap("license");
  await h3.getByRole("button", { name: copy.close, exact: true }).focus();
  for (let index = 0; index < 12; index += 1) {
    if (await license.evaluate((element) => element === document.activeElement)) break;
    await page.keyboard.press("Tab");
  }
  assert.equal(await license.evaluate((element) => element === document.activeElement), true);
  const focus = await license.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: style.outlineWidth };
  });
  assert.notEqual(focus.style, "none");
  assert.notEqual(focus.width, "0px");
  await page.keyboard.press("Space");
  await h3.locator(".cw-local-license input:checked").waitFor();
  await reason.waitFor({ state: "detached" });
  assert.equal(await download.isEnabled(), true);
  assert.equal(await download.getAttribute("aria-describedby"), null);
  await page.keyboard.press("Space");
  await h3.locator(".cw-local-license input:not(:checked)").waitFor();
  await waitReason(copy.licenseBlocker);
  await license.focus();
  await page.keyboard.press("Space");
  await h3.locator(".cw-local-license input:checked").waitFor();
  const abilities = h3.locator(".cw-local-ability input");
  for (let index = 0; index < 4; index += 1) await abilities.nth(index).uncheck();
  await waitReason(copy.noCapability);
  await snap("no-capability");
  for (let index = 0; index < 4; index += 1) await abilities.nth(index).check();
  await reason.waitFor({ state: "detached" });
  assert.equal(await download.isEnabled(), true);
  let installing = false;
  let installBody;
  const submitted = Promise.withResolvers();
  const release = Promise.withResolvers();
  await page.route("**/api/local-h3/status*", async (route) => {
    const response = await route.fetch();
    const value = await response.json();
    if (installing) value.install = { running: true, error: null, progress: { step: "weights", percent: 42 } };
    await route.fulfill({ response, json: value });
  });
  await page.route("**/api/local-h3/install", async (route) => {
    installBody = route.request().postDataJSON();
    submitted.resolve();
    await release.promise;
    installing = true;
    await route.fulfill({ json: { started: true } });
  });
  await download.click();
  await submitted.promise;
  assert.deepEqual(installBody, { acceptLicense: true, capabilities: ["t2v", "i2v", "flf2v", "r2v"] });
  await waitReason(copy.busy);
  await snap("busy");
  installing = true;
  release.resolve();
  await waitReason(copy.installing);
  await page.waitForFunction(({ expected }) =>
    document.querySelector(".cw-local-dialog-actions .cw-settings-button-primary")?.innerText.trim() === expected,
  { expected: copy.installingButton });
  await snap("installing");
  await page.unroute("**/api/local-h3/status*");
  await page.unroute("**/api/local-h3/install");
  await h3.getByRole("button", { name: copy.close, exact: true }).click();
  await h3.waitFor({ state: "detached" });
}

try {
  for (const locale of ["zh-CN", "en-US"]) {
    const zh = locale === "zh-CN";
    await fetch(base + "/api/local-model-test/release", {
      method: "POST",
      headers,
    });
    await fetch(base + "/api/local-model-test/release-startup", {
      method: "POST",
      headers,
    });
    const initial = await fetch(base + "/api/local-models", { headers }).then(
      (result) => result.json(),
    );
    const previous = initial.deployments.find(
      (item) => item.recipeId === "moss-image-base",
    );
    if (previous)
      assert.equal(
        (
          await fetch(base + `/api/local-models/${previous.id}`, {
            method: "DELETE",
            headers,
          })
        ).status,
        204,
      );
    const nanoResponse = await fetch(base + "/api/local-models", {
      method: "POST",
      headers,
      body: JSON.stringify({ recipeId: "moss-tts-nano" }),
    });
    assert.equal(nanoResponse.status, 202);
    const nano = await nanoResponse.json();
    await waitState(nano.id, "ready");
    assert.equal(
      (
        await fetch(base + `/api/local-models/${nano.id}/stop`, {
          method: "POST",
          headers,
        })
      ).status,
      204,
    );
    const page = await browser.newPage({
      locale,
      viewport: { width: 998, height: 774 },
    });
    page.setDefaultTimeout(15000);
    await page.addInitScript(
      ({ locale }) => {
        localStorage.setItem("opendirector.locale.v1", locale);
        localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      },
      { locale },
    );
    const projectId = crypto.randomUUID();
    const response = await fetch(
      base + `/api/creation/projects/${projectId}/commands`,
      {
        method: "POST",
        headers,
        body: JSON.stringify({
          projectId,
          commandId: crypto.randomUUID(),
          type: "project.create",
          payload: { name: `Local model UI ${projectId.slice(0, 8)}` },
        }),
      },
    );
    assert.ok(response.ok, await response.text());
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
    await page
      .getByRole("button", { name: zh ? "设置" : "Settings", exact: true })
      .first()
      .click();
    await page
      .getByRole("button", {
        name: zh ? "模型接入" : "Model connections",
        exact: true,
      })
      .first()
      .click();
    await page.setViewportSize({ width: 2560, height: 1323 });
    const dialog = page.locator("#settings-dialog");
    const bounds = await dialog.boundingBox();
    const navigation = dialog.locator(".cw-settings-navigation");
    for (const name of zh ? ["通用", "关于", "模型接入"] : ["General", "About", "Model connections"]) {
      await navigation.getByRole("button", { name, exact: true }).click();
      if (name === (zh ? "通用" : "General")) {
        const fields = dialog.locator(".cw-workspace-field");
        await fields.first().waitFor();
        assert.equal(await fields.locator(".cw-disk-track:visible").count(), 2);
        for (const text of await fields.locator(".cw-folder-disk").allTextContents()) {
          assert.match(text, zh ? /磁盘可用 .+共 .+已用 \d+%/ : /free of .+\d+% used/);
        }
        assert.deepEqual(await fields.locator("summary strong").allTextContents(),
          zh ? ["工程数据目录", "本地模型目录"] : ["Project data folder", "Local models folder"]);
      }
      assert.deepEqual(await dialog.boundingBox(), bounds);
    }
    const libraryGate = Promise.withResolvers();
    await page.route("**/api/local-models?library=true", async (route) => {
      await libraryGate.promise;
      await route.continue();
    });
    await page
      .getByRole("tab", {
        name: zh ? "本地模型" : "Local models",
        exact: true,
      })
      .first()
      .click();
    const loading = dialog.getByRole("status").filter({ hasText: zh ? "正在读取本地模型" : "Loading local models" });
    try {
      const wave = loading.locator(".cw-local-wave");
      await wave.waitFor({ state: "visible" });
      assert.equal(await wave.evaluate(el => getComputedStyle(el, "::after").animationName), "cw-local-scan");
      if (evidence) await dialog.screenshot({ path: evidence + "/loading-" + locale + ".png" });
    } finally {
      libraryGate.resolve();
    }
    await loading.waitFor({ state: "detached" });
    await page.unroute("**/api/local-models?library=true");
    assert.equal(await page.locator(".cw-local-runtime").count(), 0);
    await page.locator(".cw-local-card").first().waitFor();
    const unifiedMeter = dialog.getByRole("meter", { name: zh ? /统一内存/ : /unified memory/ });
    await unifiedMeter.waitFor();
    assert.equal(await unifiedMeter.getAttribute("aria-valuenow"), "38");
    assert.match(await dialog.locator(".cw-memory dd").innerText(), /6\.0 \/ 16\.0 GiB/);
    assert.equal(await page.locator(".cw-local-card").count(), 7);
    assert.deepEqual(await dialog.boundingBox(), bounds);
    const cards = page.locator(".cw-local-card");
    const filter = page.getByRole("checkbox", {
      name: zh ? "支持加速 LoRA" : "Supports LoRA acceleration",
    });
    const sft = cards.filter({ hasText: "MOSS-Image-SFT" });
    const card = cards.filter({ hasText: "MOSS-Image-Base" });
    const logo = (row) => row.locator(".cw-omni-model-icon img");
    assert.equal(await logo(sft).count(), 1);
    await logo(sft).evaluate((image) => image.decode());
    assert.equal(await logo(sft).getAttribute("src"), await logo(card).getAttribute("src"));
    const mossLogo = await logo(sft).getAttribute("src");
    const modelLink = sft.getByRole("link", { name: /Hugging Face/ });
    assert.equal(await modelLink.count(), 1);
    assert.equal(await modelLink.innerText(), "MOSS-Image-SFT");
    assert.equal(await modelLink.getAttribute("href"), "https://huggingface.co/OpenMOSS-Team/MOSS-Image-SFT");
    assert.equal(await modelLink.getAttribute("target"), "_blank");
    const switchName = { name: zh ? "加速 LoRA" : "Turbo LoRA" };
    const sftTurbo = sft.getByRole("switch", switchName);
    const baseTurbo = card.getByRole("switch", switchName);
    if (zh) {
      const reload = page.locator(".cw-library-reload");
      await fetch(base + "/api/local-model-test/adapter/false", { method: "POST", headers });
      await reload.click();
      await sft.getByText("4 步 · 启动时下载").waitFor();
      assert.ok(await sftTurbo.isEnabled());
      assert.ok(await sftTurbo.isChecked());
      assert.ok(await baseTurbo.isChecked());
      await filter.check();
      await sft.getByRole("button", { name: "部署模型", exact: true }).click();
      const missingTurbo = dialog.getByRole("switch", switchName);
      assert.ok(await missingTurbo.isChecked());
      await missingTurbo.uncheck();
      await dialog.getByText("50 步", { exact: true }).waitFor();
      await missingTurbo.check();
      const submitted = page.waitForRequest(r => r.url().endsWith("/moss-image-sft/actions"));
      await dialog.getByRole("button", {name:"下载并启动",exact:true}).click();
      assert.equal((await submitted).postDataJSON().accelerated, true);
      await dialog.getByRole("button", {name:"完成",exact:true}).click();
      await sft.getByRole("button", {name:"停止模型",exact:true}).click();
      await sft.getByRole("button", {name:"启动模型",exact:true}).waitFor();
      await fetch(base + "/api/local-model-test/adapter/true", { method: "POST", headers });
      await reload.click();
      await sft.locator('.cw-lora input:enabled').waitFor();
      assert.ok(await sftTurbo.isChecked());
      const state = await fetch(base + "/api/local-models", { headers }).then(r => r.json());
      const id = state.deployments.find(d => d.recipeId === "moss-image-sft").id;
      assert.ok((await fetch(base + "/api/local-models/" + id, {method:"DELETE",headers})).ok);
      await reload.click();
      await sft.getByRole("button", {name:"部署模型",exact:true}).waitFor();
      await filter.uncheck();
    }
    assert.ok(await sftTurbo.isChecked());
    await filter.check();
    assert.equal(await cards.count(), 2);
    assert.ok(await baseTurbo.isChecked());
    await baseTurbo.uncheck();
    assert.ok(await sftTurbo.isChecked());
    await baseTurbo.check();
    await sftTurbo.uncheck();
    assert.ok(await baseTurbo.isChecked());
    await sft.getByRole("button", { name: zh ? "部署模型" : "Set up model", exact: true }).click();
    const setupTurbo = dialog.getByRole("switch", switchName);
    assert.ok(!(await setupTurbo.isChecked()));
    await setupTurbo.check();
    await dialog.locator(".cw-local-back").click();
    assert.ok(await sftTurbo.isChecked());
    await filter.uncheck();
    const first = await cards.first().boundingBox();
    const fourth = await cards.nth(3).boundingBox();
    assert.equal(first.y, fourth.y);
    assert.ok(await page.locator(".cw-omni-models").evaluate(
      (panel) => panel.scrollHeight <= panel.clientHeight && panel.scrollWidth <= panel.clientWidth,
    ));
    if (evidence) await page.screenshot({ path: evidence + "/wide-" + locale + ".png" });
    await page.setViewportSize({ width: 998, height: 774 });
    if (evidence) await page.screenshot({path: evidence + "/library-" + locale + ".png"});
    const includeOther = page.getByRole("checkbox", {
      name: zh ? "显示其他平台" : "Show other platforms",
    });
    await page.setViewportSize({ width: 1647, height: 1041 });
    await includeOther.check();
    const h3Card = page.locator(".cw-local-card").filter({ hasText: "MiniMax H3 Lite" });
    const h3Repository = "https://huggingface.co/MiniMaxAI/MiniMax-H3";
    await logo(h3Card).evaluate((image) => image.decode());
    assert.match(await logo(h3Card).getAttribute("src"), /\/minimaxai(?:-[\w-]+)?\.webp(?:\?|$)/);
    assert.equal(await h3Card.getByRole("link").getAttribute("href"), h3Repository);
    const repositorySearch = page.getByRole("searchbox");
    await repositorySearch.fill("MiniMaxAI/MiniMax-H3");
    await h3Card.waitFor();
    assert.equal(await cards.count(), 1);
    await repositorySearch.clear();
    await sft.waitFor();
    await logo(h3Card).dispatchEvent("error");
    await h3Card.locator(".cw-omni-model-icon svg").waitFor();
    assert.ok(await h3Card.getByRole("button", {name: zh ? "部署模型" : "Set up model"}).isDisabled());
    const sizes = await cards.evaluateAll(items => items.map(item => [
      item.offsetWidth, item.offsetHeight,
      item.querySelector(".cw-local-actions").getBoundingClientRect().bottom - item.getBoundingClientRect().bottom,
    ]));
    assert.equal(new Set(sizes.map(size => size.join())).size, 1);
    if (evidence) await page.screenshot({path: evidence + "/all-" + locale + ".png"});
    await includeOther.uncheck();
    await h3Card.waitFor({ state: "detached" });
    const reload = page.locator(".cw-library-reload");
    const linux = await fetch(base + "/api/local-model-test/linux", { method: "POST", headers });
    assert.ok(linux.ok);
    await reload.click();
    await page.getByText(zh ? "此主机暂无可用的本地配置，仍可使用接口服务。" :
      "No local configuration supports this host. API services remain available.").waitFor();
    assert.equal(await page.locator(".cw-local-card").count(), 8);
    assert.equal(await page.locator(".cw-local-actions button:enabled").count(), 0);
    if (evidence) await page.screenshot({ path: evidence + "/linux-" + locale + ".png" });
    await checkCudaSetup(page, dialog, locale, zh);
    await fetch(base + "/api/local-model-test/moss-runtime?state=missing", { method: "POST", headers });
    await fetch(base + "/api/local-model-test/windows?low=true", { method: "POST", headers });
    await reload.click();
    const windowsMoss = cards.filter({ hasText: "MOSS-Image-SFT" });
    await windowsMoss.getByText("ComfyUI · CUDA", { exact: true }).waitFor();
    const vram = dialog.getByRole("meter", { name: zh ? /显存/ : /VRAM/ });
    await vram.waitFor();
    assert.equal(await vram.getAttribute("aria-valuenow"), "50");
    assert.equal(await cards.count(), 3);
    const h3Image = cards.filter({ hasText: "MiniMax-H3-Image" });
    await h3Image.getByRole("button", { name: zh ? "部署模型" : "Set up model", exact: true }).click();
    await dialog.getByText(zh ? /第一张参考图是待编辑的图片/ : /first reference is the image to edit/).waitFor();
    assert.equal(await dialog.getByRole("switch").count(), 0);
    await dialog.locator(".cw-local-space").getByText(/40\.0 GiB/).first().waitFor();
    if (evidence) await page.screenshot({ path: evidence + "/h3-image-" + locale + ".png" });
    await dialog.locator(".cw-local-back").click();
    await windowsMoss.getByRole("button", { name: zh ? "部署模型" : "Set up model", exact: true }).click();
    await dialog.getByText(zh ? /首次开启加速时下载/ : /downloads the adapter on first use/).waitFor();
    const windowsTurbo = dialog.getByRole("switch", { name: "Turbo LoRA", exact: true });
    assert.equal(await dialog.getByRole("switch").count(), 1);
    assert.ok(await windowsTurbo.isChecked());
    const profile = dialog.getByText(zh ? "INT8 · 低显存（实验性）" : "INT8 · Low VRAM (experimental)", { exact: true });
    await profile.waitFor();
    await dialog.getByText("12.7 GiB", { exact: true }).waitFor();
    const space = dialog.getByRole("alert").filter({ hasText: "5.6 GiB" });
    await space.waitFor();
    assert.ok((await space.innerText()).startsWith("C:\\"));
    assert.match(await space.innerText(), /14\.6 GiB.*24\.7 GiB.*24\.7 GiB.*19\.1 GiB/s);
    assert.match(await dialog.locator(".cw-local-space").innerText(), /1\.9 GiB/);
    assert.match(await dialog.locator(".cw-local-space").innerText(), /12\.0 GiB/);
    const download = dialog.getByRole("button", { name: zh ? "下载并启动" : "Download and start", exact: true });
    assert.ok(await download.isDisabled());
    if (evidence) await page.screenshot({ path: evidence + "/space-" + locale + ".png" });
    const folderUrl = base + "/api/settings/folders";
    const settings = async () => {
      const locations = await (await fetch(folderUrl, { headers })).json();
      for (const location of Object.values(locations)) {
        if (location.disk) delete location.disk.freeBytes;
      }
      return locations;
    };
    const foldersBefore = await settings();
    const folderPlaces = await (await fetch(folderUrl + "/browse", {
      method: "POST", headers, body: JSON.stringify({ key: "OPENDIRECTOR_ROOT" }),
    })).json();
    const placesLabel = folderPlaces.places.some(item => item.kind === "drive")
      ? (zh ? "切换磁盘" : "Switch drive")
      : (zh ? "位置" : "Locations");
    await dialog.getByRole("button", { name: zh ? "更改存储位置" : "Change storage locations" }).click();
    await dialog.locator(".cw-workspace-field").first().waitFor();
    assert.equal(await dialog.locator(".cw-workspace-field").count(), 2);
    const projectFolder = dialog.getByRole("group", { name: zh ? "工程数据目录" : "Project data folder" });
    const choose = () => projectFolder.getByRole("button", { name: zh ? "选择文件夹" : "Choose folder" }).click();
    await choose();
    const picker = dialog.locator(".cw-folder-picker");
    await picker.getByRole("button", { name: "New disk" }).waitFor();
    const checkDriveSwitcher = async () => {
      const switcher = picker.locator(".cw-picker-locations-button");
      await switcher.waitFor();
      assert.ok(await switcher.isVisible());
      assert.equal(await switcher.locator("svg").count(), 1);
      assert.equal(await switcher.getAttribute("aria-pressed"), "false");
      assert.equal(await switcher.evaluate((element) => !element.closest(".cw-picker-path") && !element.closest("ol")), true);
      assert.equal((await switcher.innerText()).trim(), placesLabel);
      await switcher.click();
      await picker.getByRole("button", { name: zh ? "个人文件夹" : "Home", exact: true }).click();
      await picker.locator(".cw-picker-path [aria-current='location']").waitFor();
    };
    await checkDriveSwitcher();
    await picker.getByRole("button", { name: zh ? "取消" : "Cancel" }).click();
    await picker.waitFor({ state: "detached" });
    assert.deepEqual(await settings(), foldersBefore);
    await choose();
    await checkDriveSwitcher();
    await picker.getByRole("button", { name: zh ? "取消" : "Cancel" }).click();
    await picker.waitFor({ state: "detached" });
    assert.deepEqual(await settings(), foldersBefore);
    const modelFolder = dialog.getByRole("group", { name: zh ? "本地模型目录" : "Local models folder" });
    await modelFolder.getByRole("button", { name: zh ? "选择文件夹" : "Choose folder" }).click();
    await picker.getByRole("button", { name: "New disk" }).click();
    await picker.getByRole("button", { name: zh ? "选择此文件夹" : "Select this folder" }).click();
    await modelFolder.getByRole("status").filter({ hasText: "New disk" }).waitFor();
    for (const folder of [projectFolder, modelFolder]) {
      assert.equal(await folder.locator(".cw-disk-track:visible").count(), 1);
      assert.match(await folder.innerText(), zh ? /磁盘可用 .+共 .+/ : /free of /);
    }
    assert.equal(await dialog.locator(".cw-model-storage details[open]").count(), 0);
    const foldersAfter = await settings();
    assert.deepEqual(foldersAfter.OPENDIRECTOR_ROOT, foldersBefore.OPENDIRECTOR_ROOT);
    assert.match(foldersAfter.HF_HOME.current, /New disk$/);
    assert.equal(foldersAfter.HF_HOME.restartRequired, false);
    assert.match(foldersAfter.HF_HOME.cache, /New disk[\\/]hub$/);
    assert.deepEqual(Object.keys(foldersAfter).sort(), ["HF_HOME", "OPENDIRECTOR_ROOT"]);
    assert.ok(await download.isDisabled());
    await modelFolder.getByRole("button", { name: zh ? "选择文件夹" : "Choose folder" }).click();
    await picker.waitFor();
    await checkDriveSwitcher();
    await picker.getByRole("button", { name: zh ? "取消" : "Cancel" }).click();
    await picker.waitFor({ state: "detached" });
    assert.deepEqual(await settings(), foldersAfter);
    await modelFolder.locator("summary").click();
    await modelFolder.getByRole("button", { name: zh ? "清除选择" : "Clear selection" }).click();
    await modelFolder.getByText(foldersBefore.HF_HOME.current, { exact: true }).waitFor();
    assert.deepEqual(await settings(), foldersBefore);
    await dialog.getByRole("button", { name: zh ? "返回部署" : "Back to setup" }).click();
    await windowsTurbo.uncheck();
    await dialog.getByRole("alert").filter({ hasText: "5.0 GiB" }).waitFor();
    await fetch(base + "/api/local-model-test/space", { method: "POST", headers });
    await dialog.getByRole("button", { name: zh ? "重新检查空间" : "Recheck space" }).click();
    await space.waitFor({ state: "detached" });
    await dialog.getByText("12.1 GiB", { exact: true }).waitFor();
    await dialog.getByText(/14\.0 GiB/).first().waitFor();
    assert.ok(await profile.isVisible());
    await dialog.getByText(zh ? "50 步" : "50 steps", { exact: true }).waitFor();
    await fetch(base + "/api/local-model-test/moss-runtime?state=partial", { method: "POST", headers });
    const partialResponse = page.waitForResponse(r => r.url().includes("/space?") && r.request().method() === "GET");
    await dialog.getByRole("button", { name: zh ? "重新检查空间" : "Recheck space", exact: true }).click();
    assert.equal((await partialResponse).status(), 200);
    const spacePlan = dialog.locator(".cw-local-space");
    await spacePlan.getByText(zh ? /运行包部分缓存/ : /Runtime package partially cached/).waitFor();
    await spacePlan.getByText(/13\.0 GiB/).first().waitFor();
    await spacePlan.getByText(/1\.0 GiB/).first().waitFor();
    assert.match(await spacePlan.innerText(), /0\.9 GiB/);
    if (evidence) await page.screenshot({ path: evidence + "/moss-windows-" + locale + ".png" });
    assert.equal(await dialog.getByText(zh ? "推理环境可用空间" : "Free space for inference environment").count(), 0);
    assert.equal(await dialog.getByText(zh ? "模型权重可用空间" : "Free space for model weights").count(), 0);
    const snapshotUrl = "**/api/local-models?library=true";
    const recipeId = "moss-image-sft-comfyui";
    const actionUrl = "**/api/local-models/recipes/" + recipeId + "/actions";
    const submittingText = zh ? "正在提交部署请求…" : "Submitting deployment request…";
    const downloadText = zh ? "下载并启动" : "Download and start";
    const deployText = zh ? "部署模型" : "Set up model";
    const failedLabel = zh ? "部署失败" : "Setup failed";
    const unknownText = zh ? "无法确认部署状态" : "Deployment status is unknown";
    const recheckText = zh ? "重新检查状态" : "Recheck status";
    const progressingText = zh ? "正在下载模型权重" : "Downloading model weights";
    const pendingText = zh
      ? "首次部署请求仍在等待响应，确认结果前暂不能重新提交。"
      : "The initial deployment request is still pending; retry remains locked until its outcome is confirmed.";
    const downloadError = zh
      ? "下载未完成，重试会继续已有下载。"
      : "The download did not finish. Retry to resume it.";
    let setupPhase = "package";
    let setupRevision = 1;
    const progressFor = () => setupPhase === "start" ? { phase: "launching_process" }
      : setupPhase === "environment" ? { phase: "creating_environment" }
      : setupPhase === "weights" ? { step: "weights", phase: "downloading_weights", completedBytes: 3, totalBytes: 5 }
      : { phase: "downloading_package", percent: 25, completedBytes: 1048576, totalBytes: 4194304,
        artifact: "torch-2.13.0.whl", bytesPerSecond: 1048576, sourceHost: "mirror.test", fileHost: "cdn.test" };
    const mockedDeployment = () => ({
      id: recipeId, recipeId,
      state: setupPhase === "start" ? "starting" : setupPhase === "environment" ? "preparing" : "downloading",
      installed: false, accelerated: false, attempt: 1, statusRevision: setupRevision,
      progress: progressFor(),
    });
    const setSetupPhase = (next) => { setupPhase = next; setupRevision++; };
    const actionGate = Promise.withResolvers();
    const snapshotGate = Promise.withResolvers();
    let actionPosts = 0;
    let actionAccepted = false;
    let heldFirstSnapshot = false;
    let staleSnapshotServed = false;
    let allowSnapshotDeployment = false;
    const unrouteSnapshot1 = await installSnapshotRoute(page, snapshotUrl, async (json) => {
      if (actionAccepted) {
        if (allowSnapshotDeployment) json.deployments.push(mockedDeployment());
        if (!heldFirstSnapshot) {
          heldFirstSnapshot = true;
          await snapshotGate.promise;
          staleSnapshotServed = true;
        }
      }
      return json;
    });
    const unrouteAction1 = await installRoute(page, actionUrl, async (route) => {
      actionPosts++;
      assert.equal(route.request().postDataJSON().action, "deploy");
      await actionGate.promise;
      actionAccepted = true;
      await route.fulfill({ json: { deployment: mockedDeployment() } });
    });
    const downloadButton = dialog.getByRole("button", { name: downloadText, exact: true });
    await downloadButton.click();
    const submittingStatus = dialog.getByRole("status").filter({ hasText: submittingText });
    await submittingStatus.waitFor();
    assert.equal(await submittingStatus.getAttribute("aria-live"), "polite");
    assert.ok(await downloadButton.isDisabled());
    assert.equal(await dialog.locator(".cw-setup-stages").count(), 0);
    assert.equal(await dialog.getByText(zh ? /正在下载|第 1\/3 阶段/ : /Downloading|Stage 1 of 3/).count(), 0);
    await downloadButton.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(actionPosts, 1);
    actionGate.resolve();
    await dialog.getByText(zh ? "当前文件 25%" : "Current file 25%", { exact: true }).waitFor();
    await dialog.getByText(zh ? "整体部署 · 第 1/3 阶段" : "Overall setup · Stage 1 of 3").waitFor();
    for (let attempt = 0; attempt < 200 && !heldFirstSnapshot; attempt++)
      await page.waitForTimeout(10);
    assert.ok(heldFirstSnapshot);
    snapshotGate.resolve();
    for (let attempt = 0; attempt < 200 && !staleSnapshotServed; attempt++)
      await page.waitForTimeout(10);
    await page.waitForTimeout(100);
    assert.equal(await dialog.locator(".cw-setup-stages").count(), 1);
    await dialog.getByText(zh ? "当前文件 25%" : "Current file 25%", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
    allowSnapshotDeployment = true;
    const currentStage = dialog.locator(".cw-setup-stages [aria-current=step]");
    assert.equal(await currentStage.innerText(), zh ? "环境与依赖" : "Environment and dependencies");
    const packageWave = dialog.locator(".cw-local-operation .cw-local-wave");
    await packageWave.waitFor({ state: "visible" });
    assert.equal(await packageWave.evaluate(el => getComputedStyle(el, "::after").animationName), "cw-local-scan");
    assert.equal(await dialog.locator(".cw-local-operation").getByRole("progressbar").count(), 1);
    await dialog.getByText(zh ? "正在下载依赖包" : "Downloading a package", { exact: true }).waitFor();
    await dialog.getByText(zh ? "下载源：mirror.test" : "Download source: mirror.test").waitFor();
    await dialog.getByText(zh ? "文件主机：cdn.test" : "File host: cdn.test").waitFor();
    await dialog.getByText("torch-2.13.0.whl", { exact: true }).waitFor();
    await dialog.getByText("1.00 MiB / 4.00 MiB", { exact: true }).waitFor();
    if (evidence) await dialog.screenshot({ path: evidence + "/package-" + locale + ".png" });
    setSetupPhase("environment");
    await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
    await dialog.getByText(zh ? "整体部署 · 第 1/3 阶段" : "Overall setup · Stage 1 of 3").waitFor();
    assert.equal(await currentStage.innerText(), zh ? "环境与依赖" : "Environment and dependencies");
    assert.equal(await dialog.getByText(zh ? "正在下载依赖包" : "Downloading a package", { exact: true }).count(), 0);
    setSetupPhase("weights");
    await dialog.getByText(zh ? "全部权重 60%" : "All weights 60%").waitFor();
    assert.equal(await currentStage.innerText(), zh ? "模型权重" : "Model weights");
    setSetupPhase("start");
    await dialog.getByText(zh ? "整体部署 · 第 3/3 阶段" : "Overall setup · Stage 3 of 3").waitFor();
    assert.equal(await currentStage.innerText(), zh ? "启动与注册" : "Start and register");
    assert.equal(await dialog.locator(".cw-local-operation progress").count(), 0);
    setSetupPhase("package");
    await dialog.getByText(zh ? "当前文件 25%" : "Current file 25%", { exact: true }).waitFor();
    const cancelSetup = { name: zh ? "取消部署" : "Cancel setup", exact: true };
    assert.equal(await dialog.getByRole("button", cancelSetup).count(), 0);
    await dialog.locator(".cw-local-back").click();
    await windowsMoss.locator(".cw-local-operation progress").waitFor();
    await windowsMoss.locator(".cw-local-wave").waitFor();
    await windowsMoss.getByText(zh ? "当前文件 25%" : "Current file 25%", { exact: true }).waitFor();
    assert.equal(await windowsMoss.locator(":scope > progress").count(), 0);
    assert.equal(await windowsMoss.locator(".cw-local-operation-artifact").count(), 0);
    if (evidence) await windowsMoss.screenshot({ path: evidence + "/card-" + locale + ".png" });
    assert.equal(await windowsMoss.getByRole("button", cancelSetup).count(), 0);
    await unrouteSnapshot1();
    await unrouteAction1();
    await reload.click();
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).waitFor();
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).click();
    let failedActionPosts = 0;
    let failedActionDone = false;
    let snapshotMode = "stale";
    let staleSnapshotCalls = 0;
    const acceptedDeployment = { id: recipeId, recipeId, state: "downloading", installed: false,
      accelerated: false, attempt: 1, statusRevision: 3,
      progress: { phase: "downloading_weights", completedBytes: 3, totalBytes: 5 } };
    const unrouteSnapshot2 = await installSnapshotRoute(page, snapshotUrl, async (json) => {
      if (!failedActionDone) return json;
      staleSnapshotCalls++;
      if (snapshotMode === "stale") return json;
      if (snapshotMode === "error")
        return { fixtureStatus: 503, fixtureBody: { detail: "temporary snapshot failure" } };
      json.deployments.push(acceptedDeployment);
      return json;
    });
    const unrouteAction2 = await installRoute(page, actionUrl, async (route) => {
      failedActionPosts++;
      failedActionDone = true;
      await route.fulfill({ json: { deployment: null } });
    });
    const acceptedButton = dialog.getByRole("button", { name: downloadText, exact: true });
    await acceptedButton.click();
    const acceptedStatus = dialog.getByRole("status").filter({ hasText: submittingText });
    await acceptedStatus.waitFor();
    for (let attempt = 0; attempt < 200 && staleSnapshotCalls < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(staleSnapshotCalls >= 1);
    assert.ok(await acceptedStatus.isVisible());
    assert.ok(await acceptedButton.isDisabled());
    assert.equal(await dialog.locator(".cw-setup-stages").count(), 0);
    assert.equal(await dialog.getByRole("alert").count(), 0);
    await acceptedButton.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(failedActionPosts, 1);
    await dialog.locator(".cw-local-back").click();
    await windowsMoss.getByRole("status").filter({ hasText: submittingText }).waitFor();
    assert.ok(await windowsMoss.getByRole("button", { name: deployText, exact: true }).isDisabled());
    snapshotMode = "error";
    await reload.click();
    await page.getByRole("alert").filter({ hasText: "temporary snapshot failure" }).waitFor();
    await windowsMoss.getByRole("status").filter({ hasText: submittingText }).waitFor();
    assert.ok(await windowsMoss.getByRole("button", { name: deployText, exact: true }).isDisabled());
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(failedActionPosts, 1);
    snapshotMode = "ready";
    await reload.click();
    await windowsMoss
      .getByRole("status")
      .filter({ hasText: zh ? "2/3 · 正在下载模型权重" : "2/3 · Downloading model weights" })
      .waitFor();
    assert.equal(failedActionPosts, 1);
    assert.equal(await windowsMoss.getByText(submittingText, { exact: true }).count(), 0);
    await unrouteSnapshot2();
    await unrouteAction2();
    await reload.click();
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).waitFor();
    const failedDeployment = { id: recipeId, recipeId, state: "failed", installed: false,
      accelerated: false, errorCode: "local_model_download", progress: null,
      attempt: 1, statusRevision: 5 };
    const retryPreparingDeployment = { ...failedDeployment, state: "preparing", errorCode: null,
      attempt: 2, statusRevision: 1,
      progress: { phase: "creating_environment" } };
    const retryProgressDeployment = { ...failedDeployment, state: "downloading",
      errorCode: null, attempt: 2, statusRevision: 2,
      progress: { phase: "downloading_weights", completedBytes: 3, totalBytes: 5 } };
    const retryFailedDeployment = { ...failedDeployment, attempt: 2, statusRevision: 3 };
    const retryFailedAgainDeployment = { ...failedDeployment, attempt: 3, statusRevision: 1 };
    let snapshotMode3 = "failed";
    let holdStaleFailure = false;
    let staleFailureCalls = 0;
    let staleFailureServed = false;
    const staleFailureGate = Promise.withResolvers();
    const unrouteSnapshot3 = await installSnapshotRoute(page, snapshotUrl, async (json) => {
      if (snapshotMode3 === "failed") {
        staleFailureCalls++;
        json.deployments.push(failedDeployment);
        if (holdStaleFailure) await staleFailureGate.promise;
        staleFailureServed = true;
      } else if (snapshotMode3 === "progress") {
        json.deployments.push(retryProgressDeployment);
      } else if (snapshotMode3 === "retryFailed") {
        json.deployments.push(retryFailedDeployment);
      } else if (snapshotMode3 === "retryFailedAgain") {
        json.deployments.push(retryFailedAgainDeployment);
      }
      return json;
    });
    await reload.click();
    await windowsMoss.getByRole("status").filter({ hasText: failedLabel }).waitFor();
    await windowsMoss.getByText(downloadError, { exact: true }).waitFor();
    await windowsMoss.getByRole("button", { name: zh ? "查看详情" : "Details", exact: true }).click();
    await dialog.getByRole("status").filter({ hasText: failedLabel }).waitFor();
    await dialog.getByText(downloadError, { exact: true }).waitFor();
    const retry = () => dialog.getByRole("button", { name: zh ? "重新尝试" : "Retry", exact: true });
    assert.equal(await retry().count(), 1);
    const retryGate = Promise.withResolvers();
    let retryPosts = 0;
    const unrouteAction3 = await installRoute(page, actionUrl, async (route) => {
      assert.equal(route.request().postDataJSON().action, "deploy");
      retryPosts++;
      await retryGate.promise;
      await route.fulfill({ json: { deployment: retryPreparingDeployment } });
    });
    holdStaleFailure = true;
    staleFailureCalls = 0;
    staleFailureServed = false;
    await retry().click();
    await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
    assert.ok(await retry().isDisabled());
    await retry().evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(retryPosts, 1);
    retryGate.resolve();
    await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
    await dialog.getByText(zh ? "整体部署 · 第 1/3 阶段" : "Overall setup · Stage 1 of 3").waitFor();
    assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
    assert.equal(await dialog.getByRole("status").filter({ hasText: failedLabel }).count(), 0);
    assert.equal(await retry().count(), 0);
    assert.equal(retryPosts, 1);
    holdStaleFailure = false;
    staleFailureGate.resolve();
    for (let attempt = 0; attempt < 200 && !staleFailureServed; attempt++)
      await page.waitForTimeout(10);
    assert.ok(staleFailureCalls >= 1 && staleFailureServed);
    await page.waitForTimeout(50);
    await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
    assert.equal(await dialog.getByRole("status").filter({ hasText: failedLabel }).count(), 0);
    assert.equal(await retry().count(), 0);
    assert.equal(await dialog.locator(".cw-omni-progress").getByText(downloadError, { exact: true }).count(), 0);
    await unrouteAction3();
    snapshotMode3 = "progress";
    await dialog.getByText(zh ? "正在下载模型权重" : "Downloading model weights", { exact: true }).waitFor();
    assert.equal(await dialog.locator(".cw-setup-stages [aria-current=step]").innerText(), zh ? "模型权重" : "Model weights");
    snapshotMode3 = "retryFailed";
    await dialog.getByRole("status").filter({ hasText: failedLabel }).waitFor();
    await dialog.getByText(downloadError, { exact: true }).waitFor();
    await waitEnabled(retry());
    let failedReceiptPosts = 0;
    const unrouteAction3b = await installRoute(page, actionUrl, async (route) => {
      assert.equal(route.request().postDataJSON().action, "deploy");
      failedReceiptPosts++;
      await route.fulfill({ json: { deployment: retryFailedAgainDeployment } });
    });
    await retry().click();
    await waitEnabled(retry());
    await dialog.getByRole("status").filter({ hasText: failedLabel }).waitFor();
    await dialog.getByText(downloadError, { exact: true }).waitFor();
    assert.equal(failedReceiptPosts, 1);
    await page.waitForTimeout(50);
    assert.equal(failedReceiptPosts, 1);
    await unrouteAction3b();
    await dialog.locator(".cw-local-back").click();
    snapshotMode3 = "retryFailedAgain";
    const catchUp3 = page.waitForResponse((response) =>
      response.url().endsWith("/api/local-models?library=true") && response.ok());
    await reload.click();
    await catchUp3;
    await page.waitForTimeout(50);
    await windowsMoss.getByRole("status").filter({ hasText: failedLabel }).waitFor();
    await unrouteSnapshot3();
    const cleared3 = page.waitForResponse((response) =>
      response.url().endsWith("/api/local-models?library=true") && response.ok());
    await reload.click();
    await cleared3;
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).waitFor();
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).click();
    const lostReceiptDeployment = { id: recipeId, recipeId, state: "preparing", installed: false,
      accelerated: false, attempt: 1, statusRevision: 1,
      progress: { phase: "creating_environment" } };
    let ambiguousPosts = 0;
    let ambiguousAccepted = false;
    let reconciliationMode = "fail";
    let reconciliationReads = 0;
    let reconciliationBaselineReads = 0;
    const unrouteSnapshot5 = await installSnapshotRoute(page, snapshotUrl, async (json) => {
      if (!ambiguousAccepted) return json;
      reconciliationReads++;
      if (reconciliationMode === "fail")
        return { fixtureStatus: 503, fixtureBody: { detail: "reconciliation unavailable" } };
      if (reconciliationMode === "receipt") json.deployments.push(lostReceiptDeployment);
      else reconciliationBaselineReads++;
      return json;
    });
    const unrouteAction5 = await installRoute(page, actionUrl, async (route) => {
      assert.equal(route.request().postDataJSON().action, "deploy");
      ambiguousPosts++;
      ambiguousAccepted = true;
      await route.abort("failed");
    });
    const ambiguousDownload = dialog.getByRole("button", { name: downloadText, exact: true });
    await ambiguousDownload.click();
    await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
    for (let attempt = 0; attempt < 300 && reconciliationReads < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(reconciliationReads >= 1);
    assert.ok(await ambiguousDownload.isDisabled());
    await dialog.getByRole("alert").first().waitFor();
    await ambiguousDownload.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(ambiguousPosts, 1);
    reconciliationMode = "baseline";
    for (let attempt = 0; attempt < 800 && reconciliationBaselineReads < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(reconciliationBaselineReads >= 1);
    await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
    assert.ok(await ambiguousDownload.isDisabled());
    await ambiguousDownload.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(ambiguousPosts, 1);
    reconciliationMode = "receipt";
    await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
    assert.equal(ambiguousPosts, 1);
    assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
    await unrouteSnapshot5();
    await unrouteAction5();
    await dialog.locator(".cw-local-back").click();
    await reload.click();
    await windowsMoss.getByRole("button", { name: deployText, exact: true }).waitFor();
    const errorRecoveryDeployment = { id: recipeId, recipeId, state: "preparing", installed: false,
      accelerated: false, errorCode: null, progress: { phase: "creating_environment" },
      attempt: 1, statusRevision: 1 };
    const acceptedProgressDeployment = { ...errorRecoveryDeployment, state: "downloading",
      statusRevision: 2, progress: { phase: "downloading_weights", completedBytes: 3, totalBytes: 5 } };
    const openDeployWizard = async () => {
      await windowsMoss.getByRole("button", { name: deployText, exact: true }).click();
      const button = dialog.getByRole("button", { name: downloadText, exact: true });
      await button.waitFor();
      return button;
    };
    const leaveDeployWizard = async () => {
      await dialog.locator(".cw-local-back").click();
      await reload.click();
      await windowsMoss.getByRole("button", { name: deployText, exact: true }).waitFor();
    };
    for (const scenario of [
      { serverStatus: 500, follow: "baseline" },
      { serverStatus: 503, follow: "receipt" },
    ]) {
      let posts = 0;
      let postFinished = false;
      let failedReads = 0;
      let baselineReads = 0;
      let receiptReads = 0;
      let snapshotMode = "fail";
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (!postFinished) return json;
        if (snapshotMode === "fail") {
          failedReads++;
          return { fixtureStatus: 503, fixtureBody: { detail: "reconciliation unavailable" } };
        }
        if (snapshotMode === "receipt") {
          receiptReads++;
          json.deployments.push(errorRecoveryDeployment);
        } else {
          baselineReads++;
        }
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        postFinished = true;
        await route.fulfill({ status: scenario.serverStatus, json: { detail: `server error ${scenario.serverStatus}` } });
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 800 && failedReads < 1; attempt++)
        await page.waitForTimeout(10);
      assert.ok(failedReads >= 1);
      await page.waitForTimeout(100);
      assert.ok(await button.isDisabled());
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      if (scenario.follow === "baseline") {
        snapshotMode = "baseline";
        await waitEnabled(button, 12000);
        assert.ok(baselineReads >= 1);
        await dialog.getByRole("alert").filter({ hasText: `server error ${scenario.serverStatus}` }).waitFor();
        assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
        await page.waitForTimeout(200);
        assert.equal(posts, 1);
      } else {
        snapshotMode = "receipt";
        await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
        assert.ok(receiptReads >= 1);
        assert.equal(posts, 1);
        assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      }
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let baselineReads = 0;
      let snapshotMode = "baseline";
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (snapshotMode === "receipt") json.deployments.push(errorRecoveryDeployment);
        else baselineReads++;
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        await route.fulfill({ status: 408, json: { detail: "request timeout" } });
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 800 && baselineReads < 1; attempt++)
        await page.waitForTimeout(10);
      assert.ok(baselineReads >= 1);
      await page.waitForTimeout(100);
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      assert.ok(await button.isDisabled());
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      snapshotMode = "receipt";
      await dialog.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).waitFor();
      assert.equal(posts, 1);
      assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let baselineReads = 0;
      let acceptNext = false;
      let snapshotMode = "baseline";
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (snapshotMode === "receipt") json.deployments.push(acceptedProgressDeployment);
        else baselineReads++;
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        if (!acceptNext) {
          await route.abort("failed");
          return;
        }
        snapshotMode = "receipt";
        await route.fulfill({ json: { deployment: errorRecoveryDeployment } });
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 800 && baselineReads < 1; attempt++)
        await page.waitForTimeout(10);
      assert.ok(baselineReads >= 1);
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor();
      assert.ok(baselineReads >= 2);
      assert.ok(await button.isDisabled());
      assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      assert.equal(posts, 1);
      await page.waitForTimeout(200);
      assert.equal(posts, 1);
      const recheck = dialog.getByRole("button", { name: recheckText, exact: true });
      await recheck.click();
      await waitEnabled(button, 3000);
      await dialog.getByRole("alert").first().waitFor();
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      assert.equal(posts, 1);
      await page.waitForTimeout(200);
      assert.equal(posts, 1);
      acceptNext = true;
      await button.click();
      await dialog.getByText(progressingText, { exact: true }).waitFor();
      assert.equal(posts, 2);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let postFinished = false;
      let snapshotMode = "fail";
      let acceptRetry = false;
      let failedReads = 0;
      let baselineReads = 0;
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (!postFinished) return json;
        if (snapshotMode === "fail") {
          failedReads++;
          return { fixtureStatus: 503, fixtureBody: { detail: "reconciliation unavailable" } };
        }
        if (snapshotMode === "baseline") {
          baselineReads++;
          return json;
        }
        json.deployments.push(acceptedProgressDeployment);
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        postFinished = true;
        if (!acceptRetry) {
          await route.fulfill({ status: 503, json: { detail: "server error 503" } });
          return;
        }
        snapshotMode = "receipt";
        await route.fulfill({ json: { deployment: errorRecoveryDeployment } });
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 800 && failedReads < 1; attempt++)
        await page.waitForTimeout(10);
      assert.ok(failedReads >= 1);
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor();
      assert.equal(await dialog.locator(".cw-omni-steps").count(), 0);
      assert.ok(failedReads >= 2);
      assert.ok(await button.isDisabled());
      assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      assert.equal(posts, 1);
      await dialog.locator(".cw-local-back").click();
      const cardUnknown = windowsMoss.getByRole("status").filter({ hasText: unknownText });
      await cardUnknown.waitFor();
      const unconfirmedLabel = zh ? "部署状态待确认" : "Deployment status unconfirmed";
      await windowsMoss.getByRole("status").filter({ hasText: unconfirmedLabel }).waitFor();
      assert.equal(
        await windowsMoss.getByText(zh ? "尚未部署" : "Not deployed", { exact: true }).count(),
        0,
      );
      assert.notEqual(
        await windowsMoss.locator(".cw-local-card-status span").getAttribute("data-ready"),
        "true",
      );
      const cardRecheck = windowsMoss.getByRole("button", { name: recheckText, exact: true });
      await cardRecheck.waitFor();
      const cardDeploy = windowsMoss.getByRole("button", { name: deployText, exact: true });
      assert.ok(await cardDeploy.isDisabled());
      let readsBefore = failedReads;
      await cardRecheck.click();
      for (let attempt = 0; attempt < 300 && failedReads <= readsBefore; attempt++)
        await page.waitForTimeout(10);
      assert.ok(failedReads > readsBefore);
      await page.waitForTimeout(150);
      await cardUnknown.waitFor();
      assert.ok(await cardDeploy.isDisabled());
      assert.equal(posts, 1);
      await dialog.getByRole("alert").filter({ hasText: "server error 503" }).waitFor();
      snapshotMode = "baseline";
      readsBefore = baselineReads;
      await cardRecheck.click();
      for (let attempt = 0; attempt < 300 && baselineReads <= readsBefore; attempt++)
        await page.waitForTimeout(10);
      assert.ok(baselineReads > readsBefore);
      await waitEnabled(cardDeploy, 3000);
      await dialog.getByRole("alert").filter({ hasText: "server error 503" }).waitFor();
      assert.equal(await cardUnknown.count(), 0);
      assert.equal(posts, 1);
      await page.waitForTimeout(200);
      assert.equal(posts, 1);
      acceptRetry = true;
      const retryButton = await openDeployWizard();
      await retryButton.click();
      await dialog.getByText(progressingText, { exact: true }).waitFor();
      assert.equal(posts, 2);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let actionMode = "hold";
      const actionGate = Promise.withResolvers();
      let snapshotMode = "baseline";
      let actionAccepted = false;
      let baselineReads = 0;
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (snapshotMode === "accepted" && actionAccepted) json.deployments.push(acceptedProgressDeployment);
        else baselineReads++;
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        if (actionMode === "hold") await actionGate.promise;
        if (actionMode === "lateFail") {
          await route.fulfill({ status: 503, json: { detail: "late server error" } });
          return;
        }
        if (actionMode === "accept") {
          await route.fulfill({ json: { deployment: errorRecoveryDeployment } });
          actionAccepted = true;
        }
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 300 && posts < 1; attempt++)
        await page.waitForTimeout(10);
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor({ timeout: 12000 });
      await dialog.getByText(pendingText, { exact: true }).waitFor();
      assert.ok(await button.isDisabled());
      assert.equal(await dialog.locator(".cw-omni-steps").count(), 0);
      assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      const recheck = dialog.getByRole("button", { name: recheckText, exact: true });
      assert.ok(await recheck.isEnabled());
      const readsBefore = baselineReads;
      await recheck.click();
      for (let attempt = 0; attempt < 300 && baselineReads <= readsBefore; attempt++)
        await page.waitForTimeout(10);
      assert.ok(baselineReads > readsBefore);
      await page.waitForTimeout(150);
      await dialog.getByText(pendingText, { exact: true }).waitFor();
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor();
      assert.ok(await button.isDisabled());
      assert.equal(posts, 1);
      actionMode = "lateFail";
      actionGate.resolve();
      await dialog.getByRole("alert").filter({ hasText: "late server error" }).waitFor();
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor();
      await dialog.getByText(pendingText, { exact: true }).waitFor({ state: "detached" });
      assert.ok(await button.isDisabled());
      assert.equal(posts, 1);
      await recheck.click();
      await waitEnabled(button, 3000);
      await dialog.getByRole("alert").filter({ hasText: "late server error" }).waitFor();
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      assert.equal(posts, 1);
      snapshotMode = "accepted";
      actionMode = "accept";
      await button.click();
      await dialog.getByText(progressingText, { exact: true }).waitFor();
      assert.equal(posts, 2);
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let actionMode = "hold";
      const actionGate = Promise.withResolvers();
      let snapshotMode = "baseline";
      let actionAccepted = false;
      let baselineReads = 0;
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (snapshotMode === "accepted" && actionAccepted) json.deployments.push(acceptedProgressDeployment);
        else baselineReads++;
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        if (actionMode === "hold") await actionGate.promise;
        await route.fulfill({ json: { deployment: errorRecoveryDeployment } });
        actionAccepted = true;
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor({ timeout: 12000 });
      await dialog.getByText(pendingText, { exact: true }).waitFor();
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      const recheck = dialog.getByRole("button", { name: recheckText, exact: true });
      const readsBefore = baselineReads;
      await recheck.click();
      for (let attempt = 0; attempt < 300 && baselineReads <= readsBefore; attempt++)
        await page.waitForTimeout(10);
      assert.ok(baselineReads > readsBefore);
      await page.waitForTimeout(150);
      await dialog.getByText(pendingText, { exact: true }).waitFor();
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor();
      assert.ok(await button.isDisabled());
      assert.equal(posts, 1);
      snapshotMode = "accepted";
      actionMode = "accept";
      actionGate.resolve();
      await dialog.getByText(progressingText, { exact: true }).waitFor();
      assert.equal(posts, 1);
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      assert.equal(await dialog.getByText(pendingText, { exact: true }).count(), 0);
      assert.equal(await dialog.getByRole("status").filter({ hasText: submittingText }).count(), 0);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    {
      let posts = 0;
      let actionMode = "fail";
      let holdSnapshots = true;
      let heldReads = 0;
      let heldActive = 0;
      let snapshotMode = "baseline";
      let actionAccepted = false;
      const holdGate = Promise.withResolvers();
      const unrouteSnapshot = await installSnapshotRoute(page, snapshotUrl, async (json) => {
        if (holdSnapshots) {
          heldReads++;
          heldActive++;
          try {
            await holdGate.promise;
          } finally {
            heldActive--;
          }
        } else if (snapshotMode === "accepted" && actionAccepted) {
          json.deployments.push(acceptedProgressDeployment);
        }
        return json;
      });
      const unrouteAction = await installRoute(page, actionUrl, async (route) => {
        posts++;
        if (actionMode === "fail") {
          await route.fulfill({ status: 503, json: { detail: "server error 503" } });
          return;
        }
        await route.fulfill({ json: { deployment: errorRecoveryDeployment } });
        actionAccepted = true;
      });
      const button = await openDeployWizard();
      await button.click();
      await dialog.getByRole("status").filter({ hasText: submittingText }).waitFor();
      for (let attempt = 0; attempt < 300 && heldReads < 1; attempt++)
        await page.waitForTimeout(10);
      assert.ok(heldReads >= 1);
      await dialog.getByRole("status").filter({ hasText: unknownText }).waitFor({ timeout: 12000 });
      assert.ok(heldActive >= 1);
      assert.equal(posts, 1);
      assert.ok(await button.isDisabled());
      await button.evaluate((element) => element.click());
      await page.waitForTimeout(50);
      assert.equal(posts, 1);
      holdSnapshots = false;
      const recheck = dialog.getByRole("button", { name: recheckText, exact: true });
      await recheck.click();
      await waitEnabled(button, 3000);
      await dialog.getByRole("alert").filter({ hasText: "server error 503" }).waitFor();
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      assert.equal(posts, 1);
      holdGate.resolve();
      for (let attempt = 0; attempt < 300 && heldActive > 0; attempt++)
        await page.waitForTimeout(10);
      assert.equal(heldActive, 0);
      snapshotMode = "accepted";
      actionMode = "accept";
      await button.click();
      await dialog.getByText(progressingText, { exact: true }).waitFor();
      assert.equal(posts, 2);
      assert.equal(await dialog.getByRole("status").filter({ hasText: unknownText }).count(), 0);
      await unrouteSnapshot();
      await unrouteAction();
      await leaveDeployWizard();
    }
    const stoppedDeployment = { id: recipeId + "-stopped", recipeId, state: "stopped", installed: true,
      accelerated: false, errorCode: null, progress: null, totalBytes: 1024, revision: null,
      attempt: 1, statusRevision: 1 };
    const preparingDeployment = { ...stoppedDeployment, state: "preparing",
      attempt: 2, statusRevision: 1,
      progress: { phase: "creating_environment" } };
    const readyDeployment = { ...stoppedDeployment, id: recipeId + "-ready", state: "ready", revision: 2,
      attempt: 2, statusRevision: 3 };
    const startGate = Promise.withResolvers();
    let startPosts = 0;
    let stopPosts = 0;
    let removePosts = 0;
    let stopAdvancedReads = 0;
    let startSnapshotState = "stopped";
    let stopSnapshotState = "initial";
    const startSnapshotReads = { stopped: 0, newStopped: 0, starting: 0, ready: 0 };
    const unrouteSnapshot4 = await installSnapshotRoute(page, snapshotUrl, async (json) => {
      if (stopSnapshotState === "accepted") {
        stopAdvancedReads++;
        json.deployments.push({ ...readyDeployment, statusRevision: 4 });
      } else if (stopSnapshotState === "stopped") {
        json.deployments.push({ ...readyDeployment, state: "stopped", statusRevision: 5 });
      } else if (startSnapshotState === "new-stopped") {
        startSnapshotReads.newStopped++;
        json.deployments.push({
          ...stoppedDeployment,
          attempt: 2,
          statusRevision: 1,
        });
      } else if (startSnapshotState === "starting") {
        startSnapshotReads.starting++;
        json.deployments.push({
          ...stoppedDeployment,
          state: "starting",
          attempt: 2,
          statusRevision: 2,
          progress: { phase: "launching_process" },
        });
      } else if (startSnapshotState === "ready") {
        startSnapshotReads.ready++;
        json.deployments.push(readyDeployment);
      } else {
        startSnapshotReads.stopped++;
        json.deployments.push(stoppedDeployment);
      }
      return json;
    });
    const unrouteAction4 = await installRoute(page, actionUrl, async (route) => {
      const body = route.request().postDataJSON();
      if (body.action === "start") {
        startPosts++;
        await startGate.promise;
        await route.fulfill({ json: { deployment: preparingDeployment } });
        return;
      }
      if (body.action === "stop") {
        stopPosts++;
        stopSnapshotState = "accepted";
        await route.fulfill({ status: 503, json: { detail: "server error stop" } });
        return;
      }
      if (body.action === "remove") {
        removePosts++;
        await route.fulfill({ status: 503, json: { detail: "server error remove" } });
        return;
      }
      await route.continue().catch(() => {});
    });
    await reload.click();
    await page.locator(".cw-library-tabs").getByRole("button").nth(1).click();
    const managedStartCard = cards.filter({ hasText: "MOSS-Image-SFT" });
    const startButton = managedStartCard.getByRole("button", { name: zh ? "启动模型" : "Start model", exact: true });
    await startButton.waitFor();
    await startButton.click();
    const startPending = managedStartCard.getByRole("status").filter({ hasText: submittingText });
    await startPending.waitFor();
    assert.equal(await startPending.getAttribute("aria-live"), "polite");
    assert.ok(await startButton.isDisabled());
    await startButton.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(startPosts, 1);
    startSnapshotState = "new-stopped";
    for (let attempt = 0; attempt < 800 && startSnapshotReads.newStopped < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(startSnapshotReads.newStopped >= 1);
    await page.waitForTimeout(50);
    await startPending.waitFor();
    assert.ok(await startButton.isDisabled());
    await startButton.evaluate((button) => button.click());
    await page.waitForTimeout(50);
    assert.equal(startPosts, 1);
    startSnapshotState = "starting";
    for (let attempt = 0; attempt < 800 && startSnapshotReads.starting < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(startSnapshotReads.starting >= 1);
    await managedStartCard
      .getByText(zh ? "正在启动模型进程" : "Starting the model process", { exact: true })
      .waitFor();
    assert.equal(await managedStartCard.getByText(submittingText, { exact: true }).count(), 0);
    assert.equal(startPosts, 1);
    startSnapshotState = "ready";
    await managedStartCard
      .getByRole("button", { name: zh ? "停止模型" : "Stop model", exact: true })
      .waitFor();
    assert.equal(await managedStartCard.getByText(submittingText, { exact: true }).count(), 0);
    assert.equal(startPosts, 1);
    startGate.resolve();
    await page.waitForTimeout(100);
    await managedStartCard
      .getByRole("button", { name: zh ? "停止模型" : "Stop model", exact: true })
      .waitFor();
    assert.equal(await managedStartCard.getByText(submittingText, { exact: true }).count(), 0);
    assert.equal(await managedStartCard.getByText(zh ? "正在创建运行环境" : "Creating the runtime environment", { exact: true }).count(), 0);
    assert.equal(startPosts, 1);
    const stopLabel = zh ? "停止模型" : "Stop model";
    const stopButton = managedStartCard.getByRole("button", { name: stopLabel, exact: true });
    await stopButton.click();
    for (let attempt = 0; attempt < 800 && stopAdvancedReads < 1; attempt++)
      await page.waitForTimeout(10);
    assert.ok(stopAdvancedReads >= 1);
    await stopButton.waitFor();
    assert.ok(await stopButton.isDisabled());
    await stopButton.evaluate((element) => element.click());
    await page.waitForTimeout(50);
    assert.equal(stopPosts, 1);
    const stopDeadline = Date.now() + 8500;
    while (Date.now() < stopDeadline) await page.waitForTimeout(100);
    assert.ok(await stopButton.isDisabled());
    assert.equal(await managedStartCard.getByRole("status").filter({ hasText: unknownText }).count(), 0);
    assert.equal(stopPosts, 1);
    stopSnapshotState = "stopped";
    await managedStartCard.getByRole("button", { name: zh ? "启动模型" : "Start model", exact: true }).waitFor();
    assert.equal(stopPosts, 1);
    const removeButton = managedStartCard.getByRole("button", { name: zh ? "移除" : "Remove", exact: true });
    await removeButton.click();
    const confirmRemove = managedStartCard.getByRole("button", { name: zh ? "确认移除" : "Confirm removal", exact: true });
    await confirmRemove.click();
    await dialog.getByRole("alert").filter({ hasText: "server error remove" }).waitFor();
    await waitEnabled(removeButton, 2500);
    assert.equal(removePosts, 1);
    await page.waitForTimeout(100);
    assert.equal(removePosts, 1);
    await unrouteSnapshot4();
    await unrouteAction4();
    await page.locator(".cw-library-tabs").getByRole("button").first().click();
    const mac = await fetch(base + "/api/local-model-test/mac", { method: "POST", headers });
    assert.ok(mac.ok);
    await reload.click();
    await includeOther.waitFor();
    await windowsMoss.getByText("vLLM-Omni · Metal", { exact: true }).waitFor();
    await page.waitForFunction(() => {
      const cards = [...document.querySelectorAll(".cw-local-card")];
      return cards.length === 7 && cards.some((card) =>
        card.textContent?.includes("MOSS-Image-SFT") &&
        card.textContent?.includes("vLLM-Omni · Metal"));
    });
    assert.equal(await page.locator(".cw-local-card").count(), 7);
    const search = page.getByRole("searchbox");
    const originalWidth = (await cards.first().boundingBox()).width;
    await search.fill("Breeze");
    assert.equal(await cards.count(), 1);
    assert.match(await cards.innerText(), /Breeze-TTS-2/);
    await search.fill("Qwen3-ASR");
    const qwen = cards.filter({ hasText: "Qwen3-ASR-0.6B" });
    await logo(qwen).evaluate((image) => image.decode());
    assert.notEqual(await logo(qwen).getAttribute("src"), mossLogo);
    await qwen.getByText(zh ? "语音识别" : "Speech recognition", { exact: true }).waitFor();
    await qwen.getByRole("button", { name: zh ? "部署模型" : "Set up model" }).click();
    await dialog.getByRole("heading", { name: /Qwen3-ASR-0.6B/ }).waitFor();
    const weightsLink = dialog.locator(".cw-local-facts").getByRole("link");
    assert.equal(await weightsLink.innerText(), "Qwen/Qwen3-ASR-0.6B");
    assert.equal(await weightsLink.getAttribute("href"), "https://huggingface.co/Qwen/Qwen3-ASR-0.6B");
    if (evidence) await page.screenshot({ path: evidence + "/qwen-" + locale + ".png" });
    await dialog.locator(".cw-local-back").click();
    await search.fill("Nano");
    assert.equal((await cards.first().boundingBox()).width, originalWidth);
    assert.equal(await page.locator(".cw-local-card").count(), 1);
    await search.fill("");
    await page.getByRole("button", {name: zh ? "列表" : "List", exact:true}).click();
    await page.locator('.cw-local-grid[data-list="true"]').waitFor();
    if (evidence) await page.screenshot({path: evidence + "/list-" + locale + ".png"});
    await page.getByRole("button", {name: zh ? "卡片" : "Cards", exact:true}).click();
    const tabs = page.locator(".cw-library-tabs");
    assert.equal(await tabs.getByRole("button").count(), 4);
    await tabs.getByRole("button").nth(1).click();
    const managed = page.locator(".cw-local-card").filter({hasText:"MOSS-TTS-Nano"});
    await managed.getByRole("button", {name:zh?"启动模型":"Start model",exact:true}).click();
    const restart = managed.getByRole("button", {name:zh?"重启":"Restart",exact:true});
    await restart.click();
    await waitState(nano.id, "ready");
    await managed.getByRole("button",{name:zh?"日志":"Logs", exact:true}).click();
    const logs = managed.locator(".od-log-view");
    await logs.getByText("[REDACTED]", { exact: true }).waitFor();
    assert.ok(!(await logs.innerText()).includes("fixture-private-value"));
    assert.equal(await logs.getByRole("combobox").count(), 0);
    assert.equal(await logs.getByRole("searchbox").count(), 0);
    await managed.getByRole("button", { name: zh ? "搜索日志" : "Search logs", exact: true }).click();
    const logSearch = logs.getByRole("searchbox");
    await logSearch.fill("fixture");
    await logs.locator("mark").first().waitFor();
    assert.equal(await logs.getByText("[REDACTED]", { exact: true }).count(), 0);
    await logSearch.fill("");
    await managed.getByRole("button", { name: zh ? "放大" : "Expand", exact: true }).click();
    const history = logs.getByRole("combobox", { name: zh ? "执行记录" : "Attempt" });
    assert.ok(await history.locator("option").count() >= 3);
    await history.selectOption({ index: 1 });
    await logs.getByText("INFO fixture startup", { exact: true }).waitFor();
    await managed.getByRole("button", { name: zh ? "缩小" : "Collapse", exact: true }).click();
    assert.equal(await logs.getByRole("combobox").count(), 0);
    if (evidence) await page.screenshot({path:evidence+"/deployments-"+locale+".png"});
    await managed.getByRole("button",{name:zh?"停止模型":"Stop model",exact:true}).click();
    await waitState(nano.id,"stopped");
    await tabs.getByRole("button").nth(2).click();
    await page.getByText("ComfyUI · CUDA", {exact:true}).waitFor();
    const cuda = page.locator(".cw-engine-list article").filter({ hasText: "vLLM-Omni · CUDA" });
    await cuda.locator('[data-supported="false"]').waitFor();
    assert.match(await cuda.innerText(), /Linux x86_64/);
    assert.equal(await cuda.locator("li").count(), 7);
    if (evidence) await page.screenshot({path: evidence + "/engines-" + locale + ".png"});
    await tabs.getByRole("button").nth(3).click();
    await page.locator(".cw-local-storage[open]").waitFor();
    const inventory=page.locator(".cw-weight-inventory");
    const linked = inventory.getByRole("button", { name: "MOSS-TTS-Nano", exact: true });
    await linked.nth(1).waitFor();
    assert.equal(await linked.count(), 2);
    const clean=inventory.getByRole("button",{name:zh?"删除权重":"Delete weights",exact:true});
    if (await clean.count()) {
      await clean.click();
      await inventory.getByRole("button",{name:zh?"取消":"Cancel",exact:true}).click();
    } else {
      await inventory.getByText(zh ? /清理权重需要/ : /Cleanup requires/).waitFor();
    }
    if (evidence) await page.screenshot({path: evidence + "/storage-" + locale + ".png"});
    const storage = page.locator(".cw-local-storage");
    await storage.getByText(zh ? "模型权重（Hugging Face 缓存）" : "Model weights (Hugging Face cache)", { exact: true }).waitFor();
    assert.deepEqual(await storage.locator("code").allTextContents(), [initial.modelCacheDirectory, initial.directory]);
    await page.evaluate(() => {
      Object.defineProperty(navigator, "clipboard", {
        value: { writeText: async value => { window.copiedPath = value; } },
      });
    });
    await storage.getByRole("button").first().click();
    await storage.getByRole("button", {name: zh ? /已复制/ : /Copied/}).waitFor();
    assert.equal(await page.evaluate(() => window.copiedPath), initial.modelCacheDirectory);
    await linked.first().click();
    await managed.waitFor();
    await tabs.getByRole("button").first().click();
    await checkScrolling(page, `${locale} model list`);
    const categories = page.locator(".cw-library-filters");
    await categories
      .getByRole("button", { name: zh ? "音频" : "Audio", exact: true })
      .click();
    const music = cards.filter({ hasText: "YuE2-3B" });
    await music.getByText(zh ? "音乐生成" : "Music generation", { exact: true }).waitFor();
    await checkScrolling(page, `${locale} audio list`);
    await categories
      .getByRole("button", { name: zh ? "全部" : "All", exact: true })
      .click();
    if (evidence)
      await page.screenshot({ path: `${evidence}/models-${locale}.png` });
    await fetch(base + "/api/local-model-test/hold", {
      method: "POST",
      headers,
    });
    await card
      .getByRole("button", {
        name: zh ? /部署模型|启动模型/ : /Set up model|Start model/,
      })
      .click();
    await page
      .getByRole("heading", {
        name: zh ? "部署 MOSS-Image-Base" : "Set up MOSS-Image-Base",
      })
      .waitFor();
    assert.ok(await dialog.getByRole("switch", switchName).isChecked());
    const facts = page.locator(".cw-omni-models .cw-local-facts");
    const runtimeSpace = facts.locator("div").filter({ has: page.getByText(zh ? "推理环境可用空间" : "Free space for inference environment", { exact: true }) });
    const weightsSpace = facts.locator("div").filter({ has: page.getByText(zh ? "模型权重可用空间" : "Free space for model weights", { exact: true }) });
    assert.equal(await runtimeSpace.locator("dd").textContent(), "80.0 GiB");
    assert.equal(await weightsSpace.locator("dd").textContent(), "40.0 GiB");
    await checkScrolling(page, `${locale} setup wizard`);
    if (evidence)
      await page.screenshot({ path: `${evidence}/wizard-${locale}.png` });
    await page
      .getByRole("button", {
        name: zh ? /下载并启动|启动模型/ : /Download and start|Start model/,
      })
      .click();
    {
      await page
        .getByText(zh ? "正在下载模型权重" : "Downloading model weights", { exact: true })
        .waitFor();
      await page.getByText("25%", { exact: true }).waitFor();
      await page.getByText(zh ? /^速度 / : /^Speed /).waitFor();
      await page
        .getByRole("button", {
          name: zh ? "返回本地模型" : "Back to local models",
          exact: true,
        })
        .click();
      await fetch(base + "/api/local-model-test/hold-startup", {
        method: "POST",
        headers,
      });
      const nanoCard = page
        .locator(".cw-local-card")
        .filter({ hasText: "MOSS-TTS-Nano" });
      assert.ok(
        await nanoCard
          .getByRole("button", {
            name: zh ? "启动模型" : "Start model",
            exact: true,
          })
          .isEnabled(),
      );
      await nanoCard
        .getByRole("button", {
          name: zh ? "启动模型" : "Start model",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", {
          name: zh ? "启动模型" : "Start model",
          exact: true,
        })
        .click();
      await page
        .getByText(
          zh
            ? "正在等待模型加载和服务响应"
            : "Waiting for model loading and a service response",
          { exact: true },
        )
        .waitFor();
      const wave = page.locator(".cw-omni-progress").getByRole("progressbar");
      assert.equal(await wave.getAttribute("aria-valuenow"), null);
      await page.emulateMedia({ reducedMotion: "reduce" });
      assert.equal(await wave.evaluate(el => getComputedStyle(el, "::after").animationName), "none");
      await page.emulateMedia({ reducedMotion: "no-preference" });
      assert.notEqual(await wave.evaluate(el => getComputedStyle(el, "::after").animationName), "none");
      if (evidence)
        await page.screenshot({ path: `${evidence}/startup-${locale}.png` });
      const concurrent = await fetch(base + "/api/local-models", {
        headers,
      }).then((result) => result.json());
      assert.equal(
        concurrent.deployments.find(
          (item) => item.recipeId === "moss-image-base",
        ).state,
        "downloading",
      );
      assert.equal(
        concurrent.deployments.find((item) => item.id === nano.id).state,
        "starting",
      );
      await fetch(base + "/api/local-model-test/release-startup", {
        method: "POST",
        headers,
      });
      await waitState(nano.id, "ready");
      await page
        .getByRole("button", {
          name: zh ? "返回本地模型" : "Back to local models",
          exact: true,
        })
        .click();
      await card.getByText("25%", { exact: true }).waitFor();
      await card.getByText(zh ? /^速度 / : /^Speed /).waitFor();
      if (evidence)
        await page.screenshot({ path: `${evidence}/download-${locale}.png` });
      await card
        .getByRole("button", { name: zh ? "查看详情" : "Details", exact: true })
        .click();
      await page
        .getByRole("button", {
          name: zh ? "取消部署" : "Cancel setup",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", {
          name: zh ? "下载并启动" : "Download and start",
          exact: true,
        })
        .waitFor();
      await page
        .getByRole("button", {
          name: zh ? "下载并启动" : "Download and start",
          exact: true,
        })
        .click();
    }
    await fetch(base + "/api/local-model-test/release", {
      method: "POST",
      headers,
    });
    await page
      .getByRole("button", { name: zh ? "完成" : "Done", exact: true })
      .waitFor();
    await page
      .getByRole("button", { name: zh ? "完成" : "Done", exact: true })
      .click();
    await card.getByText(zh ? "运行中" : "Running", { exact: true }).waitFor();
    await page
      .getByRole("button", {
        name: zh ? "关闭设置" : "Close settings",
        exact: true,
      })
      .click();
    await page
      .getByRole("button", { name: zh ? /媒体模型/ : /Multimodal/ })
      .first()
      .click();
    const option = page
      .getByRole("option")
      .filter({ hasText: "OpenMOSS-Team/MOSS-Image-Base" });
    await option.waitFor();
    assert.ok(await option.isEnabled());
    if (evidence)
      await page.screenshot({ path: `${evidence}/picker-${locale}.png` });
    await option.click();
    const ready = await fetch(base + "/api/local-models", { headers }).then(
      (result) => result.json(),
    );
    const deployment = ready.deployments.find(
      (item) => item.recipeId === "moss-image-base",
    );
    const stopped = await fetch(
      base + `/api/local-models/${deployment.id}/stop`,
      { method: "POST", headers },
    );
    assert.equal(stopped.status, 204);
    await page
      .getByRole("button", { name: zh ? /媒体模型/ : /Multimodal/ })
      .first()
      .click();
    await option
      .getByText(zh ? "未启动 · 点击启动" : "Stopped · click to start", {
        exact: true,
      })
      .waitFor();
    await option.click();
    await option
      .getByText(zh ? "运行中" : "Running", { exact: true })
      .waitFor();
    await option.click();
    const extra = await fetch(base + "/api/local-model-test/extra", {method: "POST", headers});
    assert.ok(extra.ok);
    await page.getByRole("button", {name: zh ? "设置" : "Settings", exact: true}).first().click();
    await page.getByRole("button", {name: zh ? "模型接入" : "Model connections", exact: true}).first().click();
    await page.getByRole("tab", {name: zh ? "本地模型" : "Local models", exact: true}).click();
    const engines = card.getByRole("combobox");
    await engines.waitFor();
    assert.equal(await card.count(), 1);
    assert.equal(await engines.locator("option").count(), 2);
    await engines.selectOption("fixture-image");
    if (evidence) await page.screenshot({path: evidence + "/third-" + locale + ".png"});
    const remove = {name: zh ? "移除" : "Remove", exact: true};
    assert.equal(await card.getByRole("button", remove).count(), 0);
    await card.getByRole("button", {name: zh ? "停止模型" : "Stop model", exact: true}).click();
    await card.getByText(zh ? "未启动" : "Stopped", {exact: true}).waitFor();
    await card.getByRole("button", {name: zh ? "查看详情" : "Details", exact: true}).click();
    const start = page.waitForRequest(request =>
      request.url().endsWith("/recipes/fixture-image/actions") && request.method() === "POST");
    await page.getByRole("button", {name: zh ? "启动模型" : "Start model", exact: true}).click();
    assert.deepEqual((await start).postDataJSON(), {action: "start", deploymentId: "fixture-install"});
    await page.getByRole("button", {name: zh ? "完成" : "Done", exact: true}).click();
    await card.getByText(zh ? "运行中" : "Running", {exact: true}).waitFor();
    await engines.selectOption("moss-image-base");
    await card.getByRole("button", remove).waitFor();
    await tabs.getByRole("button").nth(1).click();
    const fixture = card.filter({hasText: "fixture"});
    await fixture.waitFor();
    assert.equal(await card.count(), 2);
    assert.equal(await fixture.getByRole("button", remove).count(), 0);
    assert.equal(await fixture.getByRole("button", {name: zh ? "重启" : "Restart", exact: true}).count(), 0);
    if (evidence) await page.screenshot({path: evidence + "/both-" + locale + ".png"});
    await page.getByRole("button", {name: zh ? "关闭设置" : "Close settings", exact: true}).click();
    await checkTranscription(page, projectId, zh);
    await fetch(base + "/api/local-model-test/windows", {method: "POST", headers});
    await page.getByRole("button", { name: zh ? "设置" : "Settings", exact: true }).first().click();
    await page.getByRole("button", { name: zh ? "模型接入" : "Model connections", exact: true }).first().click();
    await page.getByRole("tab", { name: zh ? "本地模型" : "Local models", exact: true }).click();
    const video = page.locator(".cw-local-card").filter({hasText: "MiniMax H3 Lite"});
    await video.waitFor();
    assert.equal(await page.locator(".cw-local-card").count(), 3);
    await video.getByRole("button", {name: zh ? "部署模型" : "Set up model", exact: true}).click();
    await page.locator(".cw-local-dialog .cw-local-hardware table tbody tr").first().waitFor();
    const weights = page.locator(".cw-local-dialog").getByText("MiniMaxAI/MiniMax-H3", { exact: true });
    assert.equal(await weights.getAttribute("href"), h3Repository);
    if (!zh) assert.doesNotMatch(await page.locator(".cw-local-hardware").innerText(), /[\u4e00-\u9fff]/);
    if (evidence) await page.screenshot({path: evidence + "/windows-" + locale + ".png"});
    await checkH3DeployBlockers(page, locale, zh, evidence);
    if (zh) await fetch(base + "/api/local-model-test/mac", { method: "POST", headers });
    await page.close();
  }
  console.log(
    "local models: bilingual wheel scrolling, byte progress and speed, concurrent startup, cancellation, resume, ready registration and picker selection passed (fake inference)",
  );
} finally {
  await browser.close();
}
