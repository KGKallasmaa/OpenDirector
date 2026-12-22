import test from "node:test";
import { addCanvasNode } from "../canvas_creation.mjs";
import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";
import { execFileSync } from "node:child_process";

test("canvas_notifications", async () => {
  /** Isolated UI regression: missing models and independent notification lifetimes. */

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
    assert.ok(
      response.ok,
      `${response.status}: ${await response.clone().text()}`,
    );
    return response.json();
  }
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const projectId = crypto.randomUUID();
  await call(`/api/creation/projects/${projectId}/commands`, {
    projectId,
    commandId: crypto.randomUUID(),
    type: "project.create",
    payload: { name: `Canvas notifications ${projectId.slice(0, 8)}` },
  });
  const browser = await chromium.launch({
    headless: true,
    ...(process.env.CHROMIUM_PATH
      ? { executablePath: process.env.CHROMIUM_PATH }
      : {}),
    args: ["--no-sandbox"],
  });
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1500, height: 1000 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    // Simulate an empty model catalog without modifying the fixture's model settings.
    await page.route("**/api/model-configs", (route) =>
      route.fulfill({ json: [] }),
    );
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    const toasts = page.locator(".cw-toast");
    const run = page.getByRole("button", { name: "提交生成", exact: true });
    // Without a configured model, submitting is disabled and the button itself
    // explains where to add one; the draft prompt is kept.
    for (const kind of ["图片", "视频", "音频"]) {
      await addCanvasNode(page, kind);
      const prompt = page.getByRole("textbox", {
        name: "生成提示词",
        exact: true,
      });
      await prompt.fill(`测试${kind}生成提示词`);
      assert.equal(await run.isDisabled(), true);
      await run.hover({ force: true });
      await page
        .getByRole("tooltip")
        .filter({ hasText: "设置 → 模型接入" })
        .waitFor();
      assert.equal(await page.getByRole("dialog").count(), 0);
      assert.equal(await prompt.innerText(), `测试${kind}生成提示词`);
      await page.mouse.move(1400, 900);
    }
    // The toast mechanics below need a repeatable notification without side
    // effects: cutting with nothing selected reports that nothing can be cut.
    const pane = page.locator(".react-flow__pane");
    const bounds = await pane.boundingBox();
    const notifyOnce = async () => {
      await pane.click({ position: { x: bounds.width - 55, y: 160 } });
      await page.keyboard.press("ControlOrMeta+x");
    };
    await notifyOnce();
    await toasts.last().waitFor();
    assert.match(await toasts.last().innerText(), /请先选择可编辑的节点/);
    await toasts.last().getByRole("button", { name: "关闭提示" }).click();
    await page.mouse.move(1400, 900);
    await toasts.waitFor({ state: "detached" });
    // Identical notifications must coexist, and the older timer must not erase the newer one.
    await notifyOnce();
    await page.mouse.move(1400, 900);
    await toasts.waitFor();
    await new Promise((resolve) => setTimeout(resolve, 2000));
    await notifyOnce();
    await page.mouse.move(1400, 900);
    assert.equal(await toasts.count(), 2);
    const boxes = await toasts.evaluateAll((items) =>
      items.map((item) => {
        const { top, bottom } = item.getBoundingClientRect();
        return { top, bottom };
      }),
    );
    assert.ok(boxes[1].top >= boxes[0].bottom, JSON.stringify(boxes));
    await toasts.nth(1).waitFor({ state: "detached", timeout: 9000 });
    assert.equal(
      await toasts.count(),
      1,
      "Older notification expires independently",
    );
    // Hovering pauses the remaining lifetime and leaving resumes it.
    await toasts.hover();
    await new Promise((resolve) => setTimeout(resolve, 9000));
    assert.equal(await toasts.count(), 1);
    await page.mouse.move(1400, 900);
    await toasts.waitFor({ state: "detached", timeout: 5000 });
    assert.equal(await toasts.count(), 0);
    // Keyboard focus also pauses expiry while the unfocused sibling expires.
    await notifyOnce();
    await notifyOnce();
    await toasts.first().getByRole("button", { name: "关闭提示" }).focus();
    await toasts.nth(1).waitFor({ state: "detached", timeout: 9000 });
    assert.equal(await toasts.count(), 1);
    await toasts.getByRole("button", { name: "关闭提示" }).click();
    await toasts.waitFor({ state: "detached" });
    assert.equal(await toasts.count(), 0);
    // Record actual frame positions: removing a top or middle item must move
    // every following message through intermediate positions instead of jumping.
    for (const closingIndex of [0, 1]) {
      for (let i = 0; i < 3; i++) await notifyOnce();
      await page.mouse.move(1400, 900);
      await toasts.evaluateAll((items) =>
        Promise.all(
          items.flatMap((item) =>
            item.getAnimations().map((animation) => animation.finished),
          ),
        ),
      );
      const motion = await page.evaluate(async (index) => {
        const items = [...document.querySelectorAll(".cw-toast")];
        const followers = items.slice(index + 1);
        const before = followers.map((item) => item.getBoundingClientRect().top);
        const destination = items[index].getBoundingClientRect().top;
        items[index].querySelector("button").click();
        const frames = [];
        const started = performance.now();
        while (performance.now() - started < 500) {
          await new Promise(requestAnimationFrame);
          frames.push(followers.map((item) => item.getBoundingClientRect().top));
        }
        return { before, destination, frames };
      }, closingIndex);
      const distance = motion.before[0] - motion.destination;
      for (let i = 0; i < motion.before.length; i++) {
        const positions = [
          motion.before[i],
          ...motion.frames.map((frame) => frame[i]),
        ];
        const final = positions.at(-1);
        assert.ok(
          Math.abs(final - (positions[0] - distance)) < 1,
          JSON.stringify(motion),
        );
        assert.ok(
          positions.some((top) => top < positions[0] - 1 && top > final + 1),
          "Following messages must visibly move through intermediate positions",
        );
        const largestStep = Math.max(
          ...positions.slice(1).map((top, j) => Math.abs(top - positions[j])),
        );
        assert.ok(
          largestStep < distance - 1,
          "No frame may jump the whole distance",
        );
      }
      assert.equal(await toasts.count(), 2);
      await toasts.evaluateAll((items) =>
        items.forEach((item) => item.querySelector("button").click()),
      );
      await page.waitForFunction(
        () => document.querySelectorAll(".cw-toast").length === 0,
      );
    }
    const snapshot = await call(`/api/creation/projects/${projectId}`);
    assert.equal(snapshot.jobs.length, 0, "Missing models must not create tasks");
    assert.equal(snapshot.results.length, 0);
    assert.deepEqual(errors, []);
    console.log(
      JSON.stringify({
        passed: true,
        projectId,
        checks: [
          "image/video/audio without models",
          "no modal or task",
          "prompt retained",
          "repeated message stacking",
          "independent expiry",
          "hover and focus pause",
          "manual close",
          "smooth reposition after top and middle dismissal",
        ],
      }),
    );
  } finally {
    await browser.close();
  }
});

test("project_title_enter", async () => {
  /** A held Enter must save the inline project title without reopening its editor. */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  async function call(path, body) {
    const response = await fetch(api + path, { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const id = crypto.randomUUID();
  const initial = `Title ${id.slice(0, 8)}`;
  const renamed = `${initial} renamed`;
  await call(`/api/creation/projects/${id}/commands`, {
    projectId: id, commandId: crypto.randomUUID(), type: "project.create", payload: { name: initial },
  });
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({ locale: "en-US" });
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    await page.goto(`${base}/ai-tool/ai-canvas/${id}`);
    await page.locator(".cw-project-name").click();
    await page.locator(".cw-project-name-field input").fill(renamed);
    await page.keyboard.down("Enter");
    await page.waitForFunction(name => document.querySelector(".cw-project-name")?.textContent === name, renamed);
    // The key is still down when asynchronous saving restores focus to the title button.
    await page.keyboard.down("Enter");
    await page.keyboard.up("Enter");
    assert.equal(await page.locator(".cw-project-name-field input").count(), 0);
    assert.equal((await call(`/api/creation/projects/${id}`)).project.name, renamed);
    // A fresh key press still provides keyboard access to editing.
    await page.locator(".cw-project-name").press("Enter");
    await page.locator(".cw-project-name-field input").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".cw-project-chevron").click();
    await page.locator(".cw-project-create").click();
    const input = page.locator(".cw-project-name-field input");
    await input.waitFor();
    assert.equal(await input.evaluate(element => document.activeElement === element && element.selectionStart === 0 && element.selectionEnd === element.value.length), true);
    assert.ok((await input.inputValue()).length > 0);
    console.log("PASS new project: title focused and fully selected");
    console.log("PASS project title: held Enter saves once; fresh Enter can edit again");
  } finally {
    await browser.close();
  }
});

test("creation_ripple", async () => {
  /** New nodes light up the canvas dots once; opening a canvas and undo/redo do not. */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  async function call(path, body) {
    const response = await fetch(api + path, { headers, ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  assert.equal((await call("/api/creation-test-health")).isolated, true);
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "en-US", viewport: { width: 1400, height: 900 } });
  // Skip the first-run model setup welcome; it covers the canvas.
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  page.setDefaultTimeout(15000);
  const projectId = crypto.randomUUID();
  const checks = [];
  const ripples = () => page.locator("[data-creation-ripple]").count();
  try {
    await call(`/api/creation/projects/${projectId}/commands`, { commandId: crypto.randomUUID(), projectId,
      type: "project.create", payload: { name: `Creation ripple ${projectId.slice(0, 8)}` } });
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
    await page.locator(".react-flow__pane").waitFor();
    await page.waitForTimeout(500);
    headers["X-OpenDirector-Session"] = await page.evaluate(async () => (await import("/src/backend/api.ts")).sessionId);
    assert.equal(await ripples(), 0, "an empty canvas must not ripple");

    await call(`/api/creation/projects/${projectId}/commands`, { commandId: crypto.randomUUID(), projectId,
      type: "canvas.show", payload: { item: { id: crypto.randomUUID(), projectId, kind: "image", position: { x: 0, y: 0 },
        width: 352, height: 352, title: "Remote node", binding: { role: "empty" } } } });
    await page.waitForSelector("[data-creation-ripple]");
    // The ripple is decorative: it sits under the nodes and never takes pointer input.
    assert.equal(await page.locator("[data-creation-ripple]").evaluate((element) => getComputedStyle(element).pointerEvents), "none");
    await page.waitForFunction(() => !document.querySelector("[data-creation-ripple]"), undefined, { timeout: 4000 });
    checks.push("remote creation ripples once and clears");

    await page.reload();
    await page.locator(".react-flow__node").first().waitFor();
    for (let i = 0; i < 8; i++) {
      assert.equal(await ripples(), 0, "opening a canvas must not ripple");
      await page.waitForTimeout(150);
    }
    checks.push("opening a canvas does not ripple");

    const pane = page.locator(".react-flow__pane");
    const bounds = await pane.boundingBox();
    const emptyCorner = { x: bounds.width - 100, y: bounds.height - 140 };
    await pane.click({ position: emptyCorner });
    const before = await page.locator(".react-flow__node").count();
    await page.keyboard.press("t");
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length > count, before);
    await page.waitForSelector("[data-creation-ripple]");
    await page.keyboard.press("Escape");
    await page.waitForFunction(() => !document.querySelector("[data-creation-ripple]"), undefined, { timeout: 4000 });
    checks.push("local creation ripples once and clears");

    await pane.click({ position: emptyCorner });
    const mod = process.platform === "darwin" ? "Meta" : "Control";
    await page.keyboard.press(`${mod}+z`);
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length === count, before);
    await page.keyboard.press(`${mod}+Shift+z`);
    await page.waitForFunction((count) => document.querySelectorAll(".react-flow__node").length > count, before);
    for (let i = 0; i < 4; i++) {
      assert.equal(await ripples(), 0, "redo restoring a known node must not ripple");
      await page.waitForTimeout(100);
    }
    checks.push("undo and redo do not ripple");
    console.log(JSON.stringify({ passed: true, checks }));
  } finally {
    await browser.close();
  }
});

test("control_theme", async () => {
  /** Isolated API + Vite: light palettes cover real portals and editor panels. */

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
  const video = execFileSync("ffmpeg", [
    "-v",
    "error",
    "-f",
    "lavfi",
    "-i",
    "color=c=blue:s=96x64:r=5",
    "-t",
    "5",
    "-c:v",
    "libx264",
    // Avoid B-frame composition offsets: the fixture must seek exactly to 0s.
    "-bf",
    "0",
    "-threads",
    "1",
    "-pix_fmt",
    "yuv420p",
    "-movflags",
    "frag_keyframe+empty_moov",
    "-f",
    "mp4",
    "pipe:1",
  ]).toString("base64");
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1700, height: 1100 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const health = await (
      await page.request.get(base + "/api/creation-test-health", {
        headers: { "X-OpenDirector-Request": "1" },
      })
    ).json();
    assert.equal(health.isolated, true);
    await page.addInitScript(() => {
      if (!localStorage.getItem("opendirector.theme.v1"))
        localStorage.setItem("opendirector.theme.v1", "light");
    });
    const bootstrap = (url) =>
      url.origin === new URL(base).origin && url.pathname === "/";
    await page.route(bootstrap, (route) =>
      route.fulfill({ contentType: "text/html", body: "<html></html>" }),
    );
    await page.goto(base);
    const fixture = await page.evaluate(async (video) => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const { releaseBackendProject } = await import("/src/backend/projects.ts");
      const { request, json } = await import("/src/backend/api.ts");
      const config = await request(
        "/model-configs",
        json("POST", {
          kind: "video",
          modelId: "FastH3-theme-fixture",
          url: "http://127.0.0.1:12345/v1",
          apiKey: "",
          connectionType: "self_hosted",
          protocol: "vllm_omni",
          authMode: "none",
          videoAdapter: "fasth3",
        }),
      );
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 64;
      const ctx = canvas.getContext("2d");
      ctx.fillStyle = "#ddaa44";
      ctx.fillRect(0, 0, 64, 64);
      const image = {
        ...createNode(
          "image",
          { x: 120, y: 130 },
          {
            title: "Theme image",
            src: canvas.toDataURL(),
            mediaRole: "asset",
            media: { width: 64, height: 64 },
          },
        ),
        width: 200,
        height: 200,
      };
      const clip = {
        ...createNode(
          "video",
          { x: 420, y: 130 },
          {
            title: "Theme video",
            src: "data:video/mp4;base64," + video,
            mediaRole: "asset",
            media: { width: 96, height: 64, durationSeconds: 5 },
          },
        ),
        width: 240,
        height: 160,
      };
      const target = {
        ...createNode(
          "video",
          { x: 800, y: 130 },
          {
            title: "Theme generator",
            prompt: "保持镜头，只替换人物。",
            settings: {
              mode: "video",
              model: config.modelId,
              modelConfigId: config.id,
              aspectRatio: "16:9",
              resolution: "480P",
              durationSeconds: 5,
              videoMode: "reference",
              prompt: "",
              count: 1,
            },
          },
        ),
        width: 240,
        height: 160,
      };
      const timeline = {
        ...createNode(
          "timeline",
          { x: 120, y: 500 },
          { title: "Theme timeline" },
        ),
        width: 240,
        height: 160,
      };
      const subject = {
        ...createNode(
          "subject",
          { x: 450, y: 500 },
          {
            title: "Theme subject",
            subject: {
              description: "Actor",
              category: "角色",
              auxiliaries: [],
              main: {
                id: crypto.randomUUID(),
                kind: "image",
                title: "Actor",
                src: canvas.toDataURL(),
                mimeType: "image/png",
              },
            },
          },
        ),
        width: 200,
        height: 160,
      };
      const saved = await importWorkspaceDocument({
        ...createDocument("Control theme " + crypto.randomUUID().slice(0, 8)),
        nodes: [image, clip, target, timeline, subject],
        edges: [image, clip].map((source) => ({
          id: crypto.randomUUID(),
          source: source.id,
          target: target.id,
          intent: "generation_input",
        })),
      });
      await releaseBackendProject();
      return {
        id: saved.id,
        image: image.id,
        video: clip.id,
        target: target.id,
        timeline: timeline.id,
        subject: subject.id,
      };
    }, video);
    await page.unroute(bootstrap);
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    assert.equal(await page.title(), "OpenDirector · 创作画布");
    await page.getByRole("img", { name: "OpenDirector", exact: true }).waitFor();
    const checked = [];
    const color = async (locator, prop = "backgroundColor") =>
      locator.evaluate((el, prop) => getComputedStyle(el)[prop], prop);
    const channels = (value) =>
      value
        .match(/[\d.]+/g)
        .slice(0, 3)
        .map(Number);
    async function light(selector, label) {
      const element =
        typeof selector === "string" ? page.locator(selector).first() : selector;
      await element.waitFor({ state: "visible" });
      const bg = await color(element);
      assert.ok(
        channels(bg).every((n) => n >= 220),
        `${label}: ${bg}`,
      );
      checked.push(label);
      return element;
    }
    async function lightActionDock(label) {
      const dock = await light(".cw-node-action-dock", `${label} outer surface`);
      assert.equal(
        await color(dock, "borderTopColor"),
        "rgb(213, 226, 245)",
        `${label}: outer border must follow the light palette`,
      );
      return dock;
    }
    async function playback(theme) {
      const slider = page.getByRole("slider", {
        name: "视频播放位置",
        exact: true,
      });
      await slider.waitFor({ state: "visible" });
      await page.waitForFunction(
        () => !document.querySelector(".cw-va-transport input")?.disabled,
      );
      assert.equal(await color(slider, "appearance"), "none");
      assert.equal(await color(slider, "height"), "24px");
      const primary = page.locator(".cw-va-primary");
      assert.equal(
        await color(primary),
        theme === "light" ? "rgb(61, 107, 214)" : "rgb(167, 139, 212)",
      );
      const box = await slider.boundingBox();
      await slider.click({ position: { x: box.width * 0.6, y: box.height / 2 } });
      const fraction = await slider.evaluate(
        (el) => Number(el.value) / Number(el.max),
      );
      assert.ok(Math.abs(fraction - 0.6) < 0.04, `Seek click: ${fraction}`);
      const progress = () =>
        slider.evaluate((el) =>
          parseFloat(el.style.getPropertyValue("--control-progress")),
        );
      assert.ok(Math.abs((await progress()) - fraction * 100) < 0.1);
      await slider.press("Home");
      await page.waitForFunction(
        () => document.querySelector(".cw-va-transport input")?.value === "0",
      );
      assert.equal(await slider.inputValue(), "0");
      await slider.press("ArrowRight");
      assert.ok(Number(await slider.inputValue()) > 0);
      assert.equal(await color(slider, "outlineStyle"), "solid");
      await slider.press("Home");
      await page.getByRole("button", { name: "播放预览", exact: true }).click();
      await page.waitForFunction(
        () =>
          Number(document.querySelector(".cw-va-transport input")?.value) > 0.2,
      );
      await page.getByRole("button", { name: "暂停预览", exact: true }).click();
      assert.ok((await progress()) > 0, "Playback must update the filled track");
      await slider.press("End");
      assert.ok((await progress()) > 99);
      await slider.press("Home");
    }
    const select = async (id) => {
      // Editors can restore a zoomed viewport; fit before selecting distant nodes.
      await page.locator(".cw-workspace").focus();
      await page.keyboard.press("Shift+Digit1");
      await page
        .locator(`.react-flow__node[data-id="${id}"]`)
        .click({ position: { x: 5, y: 5 } });
    };
    const toolbar = page.getByRole("toolbar", { name: "节点操作", exact: true });
    await select(fixture.target);
    await light(".cw-composer", "generator composer");
    await page.getByRole("button", { name: "生成参数", exact: true }).click();
    const parameters = await light(
      ".cw-parameters-popover",
      "portaled generation parameters",
    );
    const ratio = parameters.getByRole("button", { name: "16:9", exact: true });
    assert.equal(await color(ratio), "rgb(227, 238, 255)");
    assert.equal(await color(ratio, "color"), "rgb(36, 86, 185)");
    await ratio.hover();
    assert.equal(await color(ratio), "rgb(227, 238, 255)");
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/parameters-light.png`,
      });
    await parameters.press("Escape");
    await page.getByRole("button", { name: "视频生成时长", exact: true }).click();
    const duration = await light(
      ".cw-duration-popover",
      "portaled duration picker",
    );
    const durationInput = await light(
      duration.locator(".cw-duration-number input"),
      "duration input",
    );
    const maximum = Number(await durationInput.getAttribute("max"));
    assert.ok(Number.isFinite(maximum) && maximum > 0);
    const slider = duration.getByRole("slider");
    const trackAccent = await slider.evaluate((el) =>
      getComputedStyle(el).getPropertyValue("--cw-control-accent").trim(),
    );
    assert.equal(trackAccent, "#3d6bd6");
    await slider.press("End");
    assert.equal(await durationInput.inputValue(), String(maximum));
    assert.equal(await duration.locator(".cw-duration-notice").count(), 0);
    // End chooses a valid endpoint. Exercise warning styling with invalid input.
    await durationInput.fill(String(maximum + 1));
    await durationInput.press("Enter");
    await light(duration.locator(".cw-duration-notice"), "duration range warning");
    assert.equal(await durationInput.inputValue(), String(maximum));
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/duration-light.png`,
      });
    await duration.press("Escape");
    await page
      .getByRole("button", { name: "引用已连接节点", exact: true })
      .click();
    await light(".cw-reference-mention-picker", "reference picker");
    await page.keyboard.press("Escape");
    await select(fixture.image);
    await toolbar.getByRole("button", { name: "工具", exact: true }).click();
    const tools = await light(".cw-selection-menu", "image tool menu");
    await tools.press("Escape");
    await toolbar.getByRole("button", { name: "工具", exact: true }).click();
    await page.getByRole("menuitem", { name: "扩图", exact: true }).click();
    await light(".image-action-editor", "image action editor");
    await lightActionDock("image editor");
    await light(".image-action-editor .iae-footer", "image action footer");
    const imagePrimary = page.locator(".image-action-editor .iae-generate");
    assert.equal(await color(imagePrimary), "rgb(61, 107, 214)");
    assert.equal(await color(imagePrimary, "color"), "rgb(255, 255, 255)");
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/image-editor-light.png`,
      });
    await page.getByRole("button", { name: "关闭编辑", exact: true }).click();
    await select(fixture.video);
    async function chooseVideoAction(category, name) {
      await toolbar.getByRole("button", { name: category, exact: true }).click();
      await page.getByRole("menuitem", { name, exact: true }).click();
    }
    await chooseVideoAction("增强与音频", "视频编辑");
    await light(".cw-video-action-editor", "video action editor");
    await lightActionDock("video editor");
    await light(".cw-va-prompt textarea", "video prompt field");
    await playback("light");
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/video-editor-light.png`,
      });
    await page.getByRole("button", { name: "关闭视频编辑", exact: true }).click();
    for (const [category, label, title] of [
      ["增强与音频", "智能超清", "视频超清"],
      ["剪辑", "时长修剪", "时长修剪"],
    ]) {
      await select(fixture.video);
      await chooseVideoAction(category, label);
      await light(".cw-video-action-editor", label);
      await lightActionDock(label);
      await page
        .getByRole("button", { name: `关闭${title}`, exact: true })
        .click();
    }
    await select(fixture.timeline);
    await toolbar
      .getByRole("button", { name: "编辑时间线", exact: true })
      .click();
    const timeline = await light(".cw-timeline-dialog", "timeline dialog");
    assert.equal(
      await color(
        timeline.getByRole("slider", { name: "时间线播放位置" }),
        "appearance",
      ),
      "none",
    );
    await light(".cw-timeline-inspector", "timeline inspector");
    await light(".cw-timeline-tracks", "timeline tracks");
    await timeline
      .getByRole("button", { name: "关闭编辑器", exact: true })
      .click();
    await select(fixture.subject);
    // Subjects now edit directly on their canvas card, without a dialog.
    await light(".cw-domain-card-subject", "subject card");
    await page.getByRole("button", { name: "资产库", exact: true }).click();
    await light(".cw-lib-dialog", "asset library");
    await page.getByRole("button", { name: "关闭资产库", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    const settings = await light(".cw-settings-dialog", "settings dialog");
    assert.equal(await settings.getByRole("button", { name: "模型接入", exact: true }).getAttribute("aria-current"), "page");
    await settings.getByRole("button", { name: "通用", exact: true }).click();
    await settings.getByLabel("主题", { exact: true }).selectOption("dark");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await select(fixture.target);
    await page.getByRole("button", { name: "生成参数", exact: true }).click();
    assert.equal(
      await color(parameters),
      "rgb(43, 44, 50)",
      "Dark palette must be restored on theme switch",
    );
    await parameters.press("Escape");
    await select(fixture.video);
    await chooseVideoAction("增强与音频", "智能超清");
    const darkDock = page.locator(".cw-node-action-dock");
    await darkDock.waitFor({ state: "visible" });
    assert.equal(await color(darkDock), "rgb(30, 32, 40)");
    assert.equal(
      await color(darkDock, "borderTopColor"),
      "rgba(255, 255, 255, 0.125)",
    );
    await playback("dark");
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/video-upscale-dark.png`,
      });
    await page.getByRole("button", { name: "关闭视频超清", exact: true }).click();
    await select(fixture.video);
    await chooseVideoAction("剪辑", "时长修剪");
    const trim = page.locator(".cw-va-range-fill");
    await trim.waitFor({ state: "visible" });
    assert.equal(await color(trim, "borderTopColor"), "rgb(167, 139, 212)");
    if (process.env.THEME_SCREENSHOT_DIR)
      await page.screenshot({
        path: `${process.env.THEME_SCREENSHOT_DIR}/video-trim-dark.png`,
      });
    await page.getByRole("button", { name: "关闭时长修剪", exact: true }).click();
    await page.getByRole("button", { name: "设置", exact: true }).click();
    assert.equal(await settings.getByRole("button", { name: "模型接入", exact: true }).getAttribute("aria-current"), "page");
    await settings.getByRole("button", { name: "通用", exact: true }).click();
    await settings.getByLabel("主题", { exact: true }).selectOption("light");
    await page.getByRole("button", { name: "关闭设置", exact: true }).click();
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    assert.equal(await page.locator("html").getAttribute("data-theme"), "light");
    assert.deepEqual(errors, []);
    const final = await (
      await page.request.get(base + "/api/creation-test-health", {
        headers: { "X-OpenDirector-Request": "1" },
      })
    ).json();
    assert.equal(final.calls.length, health.calls.length);
    console.log(
      JSON.stringify({
        isolated: true,
        lightPanels: checked,
        blueSelectedControls: true,
        themedPlaybackSeekingAndProgress: true,
        darkThemeRestored: true,
        persistedTheme: true,
        noGenerationSubmitted: true,
        errors,
      }),
    );
  } finally {
    await browser.close();
  }
});
