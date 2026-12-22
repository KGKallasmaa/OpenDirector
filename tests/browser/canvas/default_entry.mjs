import test from "node:test";
import assert from "node:assert/strict";
import { access, readFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import { addCanvasNode, collapseCanvasAssistant } from "../canvas_creation.mjs";
import { launchBrowser } from "../engine.mjs";
import { chooseGenerationModel } from "../providers/model_picker.mjs";

test("default_entry", async () => {
  /** Ordinary URL, project lifecycle, unsupported-format isolation, and no legacy UI writes. */

  const { chromium } = await import(
    process.env.PLAYWRIGHT_MODULE ?? "playwright-core"
  );
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = {
    "X-OpenDirector-Request": "1",
    "X-OpenDirector-Session": crypto.randomUUID(),
  };
  async function api(path, body) {
    const r = await fetch(base + "/api" + path, {
      headers: { ...headers, "Content-Type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
    });
    assert.ok(r.ok, await r.clone().text());
    return r.json();
  }
  const health = await api("/creation-test-health");
  assert.equal(health.isolated, true);
  const initiallyEmpty = (await api("/creation/projects")).projects.length === 0;
  // Seed a real old-format directory only in the isolated fixture, then check byte-for-byte preservation.
  const old = await api("/creation-test-legacy-projects", {
    id: crypto.randomUUID(),
    name: initiallyEmpty
      ? "未命名画布"
      : "Old format " + crypto.randomUUID().slice(0, 8),
  });
  async function files(path) {
    const result = {};
    for (const ent of await readdir(path, { withFileTypes: true })) {
      const p = join(path, ent.name);
      if (ent.isDirectory()) Object.assign(result, await files(p));
      else if (ent.isFile()) result[p] = (await readFile(p)).toString("base64");
    }
    return result;
  }
  const before = await files(old.path);
  const credentials = await readFile(
    join(health.root, ".opendirector", "models.json"),
  );
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1000 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() =>
    localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
  );
  page.setDefaultTimeout(20000);
  const errors = [],
    legacy = [];
  const sessions = new Set();
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("request", (r) => {
    const session = r.headers()["x-opendirector-session"];
    if (session) sessions.add(session);
    if (/^\/api\/(projects|data|sessions)(\/|$)/.test(new URL(r.url()).pathname))
      legacy.push(r.method() + " " + r.url());
  });
  const saved = () => page.getByText("已保存到本机", { exact: true }).waitFor();
  try {
    // A shared nightly server already has projects leased by earlier scripts.
    // Pin a project this page owns. An empty server still proves the legacy
    // directory is ignored and the default name is suffixed.
    let ownProjectId = null;
    if (!initiallyEmpty) {
      ownProjectId = crypto.randomUUID();
      await api(`/creation/projects/${ownProjectId}/commands`, {
        type: "project.create",
        projectId: ownProjectId,
        commandId: crypto.randomUUID(),
        payload: { name: "Default entry host " + ownProjectId.slice(0, 8) },
      });
    }
    await page.addInitScript(
      ({ legacyId, ownProjectId }) => {
        localStorage.setItem("opendirector.lastFilesystemProject", legacyId);
        // Only the first load is pinned. Later navigations keep the project the
        // app itself recorded, including the one created in this check.
        if (
          ownProjectId &&
          !localStorage.getItem("opendirector.lastUnifiedFilesystemProject")
        )
          localStorage.setItem(
            "opendirector.lastUnifiedFilesystemProject",
            ownProjectId,
          );
      },
      { legacyId: old.id, ownProjectId },
    );
    await page.goto(base + "/");
    await saved();
    const first = (await api("/creation/projects")).projects;
    assert.equal(new URL(page.url()).pathname, `/projects/${ownProjectId ?? first[0].id}`);
    assert.equal(new URL(page.url()).search, "");
    if (initiallyEmpty) {
      assert.equal(first.length, 1);
      assert.equal(first[0].name, "未命名画布 (2)");
    }
    await page.getByRole("button", { name: "切换项目", exact: true }).click();
    await page.getByText(/使用旧格式/).waitFor();
    // On hover the new-tab shortcut takes the checkmark's trailing slot.
    const currentRow = page
      .locator(".cw-project-row:has(.cw-project-check)")
      .first();
    const checkBox = await currentRow.locator(".cw-project-check").boundingBox();
    const moreBox = await currentRow.locator(".cw-project-more").boundingBox();
    const openTab = currentRow.locator(".cw-project-open-tab");
    const openTabBox = await openTab.boundingBox();
    assert.ok(checkBox && moreBox && openTabBox);
    assert.equal(Math.round(checkBox.x), Math.round(openTabBox.x));
    assert.equal(Math.round(checkBox.width), Math.round(openTabBox.width));
    assert.ok(Math.round(moreBox.x + moreBox.width) <= Math.round(openTabBox.x));
    await currentRow.hover();
    await page.waitForTimeout(250);
    assert.equal(
      await currentRow
        .locator(".cw-project-check")
        .evaluate((element) => getComputedStyle(element).opacity),
      "0",
    );
    assert.equal(
      await currentRow
        .locator(".cw-project-more")
        .evaluate((element) => getComputedStyle(element).opacity),
      "1",
    );
    assert.equal(
      await openTab.evaluate((element) => getComputedStyle(element).opacity),
      "1",
    );
    assert.equal(
      await page.getByRole("menuitem", { name: old.name, exact: true }).count(),
      0,
    );
    const name = "Default entry " + crypto.randomUUID().slice(0, 8);
    // New canvas projects are created immediately, then the title is edited.
    const created = page.waitForResponse(
      (r) =>
        r.url().endsWith("/commands") &&
        r.request().postDataJSON()?.type === "project.create",
    );
    await page
      .getByRole("menuitem", { name: "新建画布项目", exact: true })
      .click();
    const response = await created;
    assert.equal((await response.json()).status, "applied");
    const id = response.request().postDataJSON().projectId;
    await page.waitForURL(`${base}/projects/${id}`);
    await saved();
    const createdName = page.getByRole("textbox", { name: "项目名称", exact: true });
    await createdName.waitFor();
    await createdName.fill(name);
    await createdName.press("Enter");
    await saved();
    await page.getByRole("button", { name: name, exact: true }).click();
    await page
      .getByRole("textbox", { name: "项目名称", exact: true })
      .fill(name + " renamed");
    await page
      .getByRole("textbox", { name: "项目名称", exact: true })
      .press("Enter");
    await saved();
    // A successful rename returns focus to the title button, and the keyup can
    // reopen the editor. Escape closes that second edit without changing the name.
    await page.keyboard.press("Escape");
    await page
      .getByRole("button", { name: name + " renamed", exact: true })
      .waitFor();
    assert.equal(new URL(page.url()).pathname, `/projects/${id}`);
    assert.equal(
      (await api(`/creation/projects/${id}`)).project.name,
      name + " renamed",
    );
    await page.reload();
    await saved();
    await page
      .getByRole("button", { name: name + " renamed", exact: true })
      .waitFor();
    const inventory = (await api("/creation/projects")).projects;
    await page.goto(base + `/ai-tool/ai-canvas/${old.id}`);
    await page
      .getByRole("alert")
      .getByText(/不支持该工程格式/)
      .waitFor();
    assert.deepEqual((await api("/creation/projects")).projects, inventory);
    await page.getByRole("link", { name: "返回画布首页" }).click();
    await saved();
    await page
      .getByRole("button", { name: name + " renamed", exact: true })
      .waitFor();
    const chatToggle = page.getByRole("button", { name: "与 AI 对话", exact: true });
    if (await chatToggle.getAttribute("aria-expanded") === "false") await chatToggle.click();
    const message = page.getByRole("textbox", { name: "消息内容", exact: true });
    await message.waitFor();
    assert.equal((await message.innerText()).replace(/\u200b/g, "").trim(), "");
    assert.equal(
      await page
        .getByRole("button", { name: "发送消息", exact: true })
        .isDisabled(),
      true,
    );
    assert.deepEqual(legacy, []);
    assert.deepEqual(errors, []);
    assert.deepEqual(await files(old.path), before);
    assert.deepEqual(
      await readFile(join(health.root, ".opendirector", "models.json")),
      credentials,
    );
    await page.getByRole("button", { name: "切换项目", exact: true }).click();
    await page.getByRole("menuitem", { name: /清除不可读项目/ }).click();
    const cleanup = page.waitForResponse(
      (r) =>
        r.url().endsWith("/api/creation/projects/cleanup") &&
        r.request().method() === "POST",
    );
    await page
      .getByRole("dialog", { name: "清除不可读项目", exact: true })
      .getByRole("button", { name: "清除项目", exact: true })
      .click();
    assert.deepEqual((await (await cleanup).json()).removed, [old.name]);
    await page.getByText("已清除 1 个不可读项目。", { exact: true }).waitFor();
    await assert.rejects(access(old.path));
    assert.deepEqual((await api("/creation/projects")).unreadable, []);
    console.log(
      JSON.stringify({
        passed: true,
        projectId: id,
        oldProjectId: old.id,
        plainEntry: true,
        initiallyEmpty,
        legacyRequests: legacy.length,
        oldFilesAndCredentialsUnchanged: true,
        oldProjectCleaned: true,
      }),
    );
  } catch (error) {
    console.error(await page.locator("body").innerText());
    console.error({ errors, legacy });
    throw error;
  } finally {
    for (const session of sessions) {
      await fetch(base + `/api/creation/sessions/${session}`, {
        method: "DELETE",
        headers,
      }).catch(() => {});
    }
    await browser.close();
  }
});

test("paste_undo", async () => {
  /** Run only against the isolated creation server. */

  const { chromium } = await import(process.env.PLAYWRIGHT_MODULE ?? "playwright-core");
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:8019";
  const modifier = process.platform === "darwin" ? "Meta" : "Control";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  const health = await fetch(base + "/api/creation-test-health", { headers });
  assert.equal((await health.json()).isolated, true);
  const id = crypto.randomUUID();
  const path = `/api/creation/projects/${id}`;
  const response = await fetch(base + path + "/commands", {
    method: "POST",
    headers,
    body: JSON.stringify({
      projectId: id, commandId: crypto.randomUUID(), type: "project.create",
      payload: { name: `Paste undo ${id}` },
    }),
  });
  assert.ok(response.ok);
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH });
  try {
    const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1400, height: 900 } });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    await page.goto(`${base}/ai-tool/ai-canvas/${id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const png = await page.evaluate(() => {
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      return canvas.toDataURL().split(",")[1];
    });
    await page.getByLabel("选择本地素材文件", { exact: true }).setInputFiles({
      name: "source.png", mimeType: "image/png", buffer: Buffer.from(png, "base64"),
    });
    const nodes = page.locator(".react-flow__node");
    await nodes.first().waitFor();
    const source = await nodes.first().getAttribute("data-id");
    await nodes.first().click();
    await page.keyboard.press(`${modifier}+c`);
    await page.keyboard.press(`${modifier}+v`);
    await page.keyboard.press(`${modifier}+v`);
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 3);
    await page.keyboard.press(`${modifier}+z`);
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 2);
    assert.equal(await nodes.first().getAttribute("data-id"), source);
    await page.keyboard.press(`${modifier}+z`);
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 1);
    assert.equal(await nodes.first().getAttribute("data-id"), source);
    const snapshot = await (await fetch(base + path, { headers })).json();
    assert.deepEqual(snapshot.canvasItems.filter(item => item.visible).map(item => item.id), [source]);

    await page.keyboard.press(`${modifier}+y`);
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 2);
    let release, started;
    const gate = new Promise((resolve) => { release = resolve; });
    const held = new Promise((resolve) => { started = resolve; });
    await page.route("**/commands", async (route) => {
      if (route.request().postDataJSON()?.type === "history.undo") {
        started();
        await gate;
      }
      await route.continue();
    });
    await page.keyboard.press(`${modifier}+z`);
    await held;
    const redone = page.waitForResponse((response) =>
      response.url().endsWith("/commands") &&
      response.request().postDataJSON()?.type === "history.redo",
    );
    await page.keyboard.press(`${modifier}+y`);
    release();
    assert.equal((await (await redone).json()).status, "applied");
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 2);
    console.log("Paste actions undo independently and rapid undo/redo keeps its order.");
  } finally {
    await browser.close();
  }
});

test("first_last_frame_connections", async () => {
  /** Connecting two images to a first-last video node through the canvas fills
   * both frame slots when the model declares a last frame (#83).
   * Uses the isolated creation_server.py; no remote generation.
   */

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
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  async function until(read, matches, label) {
    const deadline = Date.now() + 15000;
    while (true) {
      const value = await read();
      if (matches(value)) return value;
      assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
  }

  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const minimax =
    (await call("/api/model-configs")).find(
      (model) => model.modelId === "MiniMax-H3",
    ) ??
    (await call("/api/model-configs", {
      kind: "video",
      url: "https://fixture.invalid/v2",
      modelId: "MiniMax-H3",
      apiKey: "fixture",
      protocol: "minimax_video_v2",
      connectionType: "api",
      authMode: "bearer",
    }));
  assert.deepEqual(minimax.inputRules.frameRoles, ["first_frame", "last_frame"]);
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    commandId: crypto.randomUUID(),
    projectId,
    type: "project.create",
    payload: { name: `First-last connections ${projectId.slice(0, 8)}` },
  });
  const snapshot = () => call(`/api/creation/projects/${projectId}`);

  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1100 } });
  page.setDefaultTimeout(15000);
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  try {
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
    await page
      .getByText("已保存到本机", { exact: true })
      .waitFor({ state: "attached" });
    await collapseCanvasAssistant(page);

    // Two distinct real images, each uploaded as its own canvas node.
    let firstImage;
    for (const [index, color] of ["#d33", "#36c"].entries()) {
      const png = await page.evaluate((color) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 256;
        const context = canvas.getContext("2d");
        context.fillStyle = color;
        context.fillRect(0, 0, 256, 256);
        return canvas.toDataURL("image/png").split(",")[1];
      }, color);
      if (index === 0) firstImage = Buffer.from(png, "base64");
      await page.getByLabel("选择本地素材文件", { exact: true }).setInputFiles({
        name: `frame-${index + 1}.png`,
        mimeType: "image/png",
        buffer: Buffer.from(png, "base64"),
      });
      await until(
        snapshot,
        (value) => value.canvasItems.length === index + 1,
        "image uploaded",
      );
    }
    const images = (await snapshot()).canvasItems.map((item) => item.id);

    // A blank video node on the MiniMax model in first-last mode. The frame
    // pickers are left untouched: the connections alone must fill them.
    await addCanvasNode(page, "视频");
    const created = await until(
      snapshot,
      (value) => value.canvasItems.length === 3,
      "video node created",
    );
    const videoId = created.canvasItems.find(
      (item) => !images.includes(item.id),
    ).id;
    // Other checks may register their own MiniMax-H3 configs on the shared
    // fixture, so pick this exact configuration by id rather than by name.
    await chooseGenerationModel(page, `config:${minimax.id}`);
    await page
      .getByLabel("视频创作模式", { exact: true })
      .selectOption("first-last");
    await until(
      snapshot,
      (value) =>
        value.generationSpecs.some(
          (spec) =>
            spec.modelConfigId === minimax.id &&
            spec.parameters?.videoMode === "first_frame",
        ),
      "first-last mode saved",
    );

    const node = (id) => page.locator(`.react-flow__node[data-id="${id}"]`);
    const session = await page.evaluate(() => sessionStorage.getItem("opendirector.session.v1"));
    assert.ok(session, "The browser must own the project edit session");
    const layout = await snapshot();
    const positions = new Map([
      [images[0], { x: 0, y: 0 }],
      [images[1], { x: 0, y: 400 }],
      [videoId, { x: 540, y: 180 }],
    ]);
    const moved = await page.request.post(`${api}/api/creation/projects/${projectId}/commands`, {
      headers: { ...headers, "X-OpenDirector-Session": session },
      data: {
        projectId,
        commandId: crypto.randomUUID(),
        type: "canvas.move",
        expectedVersions: layout.canvasItems.map(({ id, revision }) => ({
          objectType: "canvas_item", id, revision,
        })),
        payload: {
          items: [...positions].map(([itemId, position]) => ({ itemId, position })),
        },
      },
    });
    assert.ok(moved.ok(), await moved.text());
    const receipt = await moved.json();
    assert.equal(receipt.status, "applied", JSON.stringify(receipt));
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await page.locator(".cw-workspace").focus();
    await page.keyboard.press("Shift+1");
    for (const source of images) {
      await node(source).hover();
      const port = page.locator(
        `.cw-node-reference-port[data-reference-source="${source}"][data-side="right"]`,
      );
      await port.hover();
      const from = await port.boundingBox();
      const to = await node(videoId).boundingBox();
      await page.mouse.move(from.x + from.width / 2, from.y + from.height / 2);
      await page.mouse.down();
      await page.mouse.move(to.x + to.width / 2, to.y + to.height / 2, {
        steps: 15,
      });
      await page.mouse.up();
      await page.waitForTimeout(400);
    }
    await page.waitForFunction(
      () => document.querySelectorAll(".react-flow__edge").length === 2,
    );

    // The composer shows A then B, and the project stores the matching roles.
    await node(videoId).click();
    const first = page.getByLabel("选择首帧", { exact: true });
    const last = page.getByLabel("选择尾帧", { exact: true });
    await until(
      () => last.inputValue(),
      (value) => value === images[1],
      "last frame slot holds the second image",
    );
    assert.equal(await first.inputValue(), images[0]);
    const saved = await until(
      snapshot,
      (value) =>
        value.references
          .filter((ref) => ref.active)
          .map((ref) => ref.role)
          .sort()
          .join() === "first_frame,last_frame",
      "references saved as first_frame and last_frame",
    );
    const role = (id) =>
      saved.references.find((ref) => ref.active && ref.source?.id === id)?.role;
    assert.equal(role(images[0]), "first_frame");
    assert.equal(role(images[1]), "last_frame");

    await last.selectOption("");
    const lastRef = saved.references.find((ref) => ref.active && ref.role === "last_frame");
    await until(snapshot, (value) => value.references.some((ref) =>
      ref.active && ref.id === lastRef.id && ref.role !== "last_frame"), "connected image unassigned");
    await last.selectOption("__add_reference__");
    const existing = page.locator(".cw-lib-dialog");
    await existing.getByRole("tab", { name: "画布", exact: true }).click();
    await existing.getByText("当前画布", { exact: true }).click();
    await existing.getByRole("checkbox", { name: "选择：frame-2.png" }).click();
    await existing.locator(".cw-lib-footer button").click();
    await until(snapshot, (value) => value.references.some((ref) =>
      ref.active && ref.id === lastRef.id && ref.role === "last_frame"), "connected image reassigned");

    // The assignment survives a reload.
    await page.reload();
    await page
      .getByText("已保存到本机", { exact: true })
      .waitFor({ state: "attached" });
    await node(videoId).click();
    await until(
      () => page.getByLabel("选择尾帧", { exact: true }).inputValue(),
      (value) => value === images[1],
      "last frame after reload",
    );
    assert.equal((await snapshot()).references.filter((ref) => ref.active).length, 2);
    await node(videoId).locator(".cw-node-title").click({ button: "right" });
    await page.getByText("复制副本", { exact: true }).click();
    const duplicated = await until(
      snapshot,
      (value) => value.references.filter((ref) => ref.active).length === 4,
      "duplicate retained both frame inputs",
    );
    for (const [index, role] of ["first_frame", "last_frame"].entries()) {
      const copied = duplicated.references.find((ref) =>
        ref.active && ref.role === role &&
        !saved.references.some((original) => original.id === ref.id));
      assert.equal(copied?.source.id, images[index]);
    }
    await addCanvasNode(page, "视频");
    await chooseGenerationModel(page, `config:${minimax.id}`);
    await page.getByLabel("视频创作模式", { exact: true }).selectOption("first-last");
    await last.selectOption("__add_reference__");
    const library = page.locator(".cw-lib-dialog");
    await library.getByRole("tab", { name: "画布", exact: true }).click();
    await library.getByText("当前画布", { exact: true }).click();
    await library.getByRole("checkbox", { name: "选择：frame-2.png" }).click();
    await until(
      snapshot,
      (value) => value.canvasItems.length === duplicated.canvasItems.length + 1 &&
        value.generationSpecs.filter((spec) => spec.parameters?.videoMode === "first_frame").length >= 3,
      "new video and mode saved while the picker is open",
    );
    await page.waitForFunction(() => {
      const thumbs = document.querySelectorAll(".cw-lib-dialog .cw-lib-thumb img");
      return thumbs.length === 2 && [...thumbs].every((img) => img.naturalWidth > 0);
    });
    await library.locator(".cw-lib-footer button").click();
    const updated = await until(
      snapshot,
      (value) => value.references.filter((ref) => ref.active).length === 5,
      "frame selected through library",
    );
    const added = updated.references.find((ref) =>
      ref.active && !duplicated.references.some((prior) => prior.id === ref.id));
    assert.equal(added?.role, "last_frame");
    assert.equal(added.source.id, images[1]);
    const target = updated.canvasItems.find((item) =>
      item.kind === "video" && !duplicated.canvasItems.some((old) => old.id === item.id));
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor({ state: "attached" });
    await node(target.id).click();
    assert.equal(await first.inputValue(), "");
    assert.equal(await last.inputValue(), images[1]);
    await first.selectOption("__add_reference__");
    const name = `asset-${projectId.slice(0, 8)}.png`;
    await library.locator('input[type="file"]').setInputFiles({
      name, mimeType: "image/png", buffer: firstImage,
    });
    await library.getByRole("checkbox", { name: `选择：${name}` }).click();
    await library.locator(".cw-lib-footer button").click();
    await until(
      snapshot,
      (value) => value.references.filter((ref) => ref.active && ref.role === "first_frame").length === 3,
      "first frame imported from library",
    );
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor({ state: "attached" });
    await node(target.id).click();
    assert.ok(await first.inputValue());
    assert.equal(await last.inputValue(), images[1]);
    assert.deepEqual(errors, []);
    console.log("first/last frame connections ok");
  } catch (error) {
    await page
      .screenshot({ path: ".opendirector/first-last-connections-failure.png" })
      .catch(() => {});
    throw error;
  } finally {
    await browser.close();
  }
});
