import test from "node:test";
import { spawnOwned as spawn, stopOwned, pythonExecutable, sourcePythonPath, executable } from "../host.mjs";
import assert from "node:assert/strict";
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { launchBrowser } from "../engine.mjs";
import { randomUUID, createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { once } from "node:events";

test("timeline_text_editing", async () => {
  /** Real isolated UI / editor.save / Agent / reopen acceptance for timed text. */

  const root = await mkdtemp(join(tmpdir(), "opendirector-creation-text-edit-"));
  const apiPort = process.env.TEXT_EDIT_API_PORT ?? "8047",
    webPort = process.env.TEXT_EDIT_WEB_PORT ?? "5197";
  const api = `http://127.0.0.1:${apiPort}`,
    base = `http://127.0.0.1:${webPort}`;
  let server,
    web,
    browser,
    logs = "";
  function run(command, args, env = {}) {
    const p = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    p.stdout.on("data", (d) => (logs += d));
    p.stderr.on("data", (d) => (logs += d));
    return p;
  }
  async function until(check) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try {
        if (await check()) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error(logs.slice(-1500));
  }
  async function stop(p) {
    await stopOwned(p);
  }
  function start() {
    return run(
      pythonExecutable(),
      ["tests/browser/creation_server.py", "--port", apiPort, "--root", root],
      { PYTHONPATH: sourcePythonPath() },
    );
  }
  try {
    server = start();
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    web = run(
      "node",
      [
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        webPort,
        "--strictPort",
      ],
      { OPENDIRECTOR_API_URL: api },
    );
    await until(async () => (await fetch(base)).ok);
    browser = await launchBrowser();
    const page = await browser.newPage({
      viewport: { width: 1700, height: 1100 },
    });
    page.setDefaultTimeout(30000);
    globalThis.debugPage = page;
    const errors = [];
    page.on("pageerror", (e) => { errors.push(e.message); console.error("PAGE ERROR", e.message); });
    await page.addInitScript(() => {
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      localStorage.setItem("opendirector.locale.v1", "en-US");
    });
    const bootstrap = (u) =>
      u.origin === new URL(base).origin && u.pathname === "/";
    await page.route(bootstrap, (r) =>
      r.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }),
    );
    await page.goto(base + "/");
    const f = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const n = createNode(
        "timeline",
        { x: 100, y: 100 },
        { title: "Text acceptance" },
      );
      n.data.timeline.tracks[0].title = "";
      const source = createNode(
        "text",
        { x: 700, y: 100 },
        { title: "Plain text source", text: "来源正文 Source" },
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("Text UI " + crypto.randomUUID().slice(0, 8)),
        nodes: [n, source],
      });
      (await import("/src/backend/creationClient.ts"))
        .creationClient(saved.id)
        .close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return { id: saved.id, item: n.id };
    });
    await page.unroute(bootstrap);
    const url = base + `/ai-tool/ai-canvas/${f.id}`;
    const state = async () =>
      await (
        await page.request.get(base + `/api/creation/projects/${f.id}`, {
          headers: { "X-OpenDirector-Request": "1" },
        })
      ).json();
    async function open() {
      await page.locator(".cw-workspace").focus();
      await page.keyboard.press("Shift+1");
      await page.waitForTimeout(250);
      await page
        .locator(`.react-flow__node[data-id="${f.item}"] .cw-node-title`)
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: /Open editor|打开编辑器/, exact: true })
        .click();
      await page.locator(".cw-timeline-dialog").waitFor();
    }
    await page.goto(url);
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await open();
    await page.getByRole("button", { name: "Add text", exact: true }).click();
    assert.equal(
      await page.getByLabel("Vertical position", { exact: true }).inputValue(),
      "0.82",
    );
    assert.equal(
      await page.getByLabel("Font size (px)", { exact: true }).inputValue(),
      "54",
    );
    assert.equal(
      await page.getByLabel("Background", { exact: true }).isChecked(),
      true,
    );
    assert.equal(
      await page.getByLabel("Background opacity", { exact: true }).inputValue(),
      "0.5",
    );
    console.log("STAGE created");
    const content = page.getByLabel("Text content", { exact: true });
    await content.waitFor();
    await content.dispatchEvent("compositionstart");
    await content.fill("你好 OpenDirector\n第二行");
    await content.dispatchEvent("compositionend", {
      data: "你好 OpenDirector\n第二行",
    });
    await content.blur();
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Undo", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector textarea")?.value ===
        "Text",
    );
    assert.equal(await content.inputValue(), "Text");
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Redo", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector textarea")?.value ===
        "你好 OpenDirector\n第二行",
    );
    console.log("STAGE undo-redo");
    assert.equal(await content.inputValue(), "你好 OpenDirector\n第二行");
    await page.getByLabel("Start (s)", { exact: true }).fill("1");
    await page.getByLabel("End (s)", { exact: true }).fill("4");
    const screen = await page.locator(".cw-timeline-screen").boundingBox();
    assert.ok(
      Math.abs(screen.width / screen.height - 16 / 9) < 0.01,
      "preview preserves output aspect ratio",
    );
    const undo = page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Undo", exact: true });
    async function drag(locator, dx, dy = 0, cancel = false, preview = null) {
      const b = await locator.boundingBox();
      const before = await page.locator('.cw-timeline-text-item').boundingBox();
      await page.mouse.move(b.x + b.width / 2, b.y + b.height / 2);
      await page.mouse.down();
      await page.mouse.move(
        b.x + b.width / 2 + dx / 2,
        b.y + b.height / 2 + dy / 2,
      );
      await page.mouse.move(b.x + b.width / 2 + dx, b.y + b.height / 2 + dy);
      if (preview) {
        // Assert while the pointer is still held: release-only jumps are wrong.
        await page.waitForFunction(({ x, width }) => {
          const rect = document.querySelector('.cw-timeline-text-item').getBoundingClientRect();
          return Math.abs(rect.x - x) < 2 && Math.abs(rect.width - width) < 2;
        }, {
          x: before.x + (preview === 'end' ? 0 : dx),
          width: before.width + (preview === 'move' ? 0 : preview === 'start' ? -dx : dx),
        }, { timeout: 3000 });
      }
      if (cancel) await page.keyboard.press("Escape");
      await page.mouse.up();
      if (cancel && preview) {
        const after = await page.locator('.cw-timeline-text-item').boundingBox();
        assert(Math.abs(after.x - before.x) < 2 && Math.abs(after.width - before.width) < 2);
      }
    }
    await drag(page.locator(".cw-timeline-text-move"), 20, 0, false, 'move');
    assert.equal(
      await page.getByLabel("Start (s)", { exact: true }).inputValue(),
      "1.5",
    );
    assert.equal(
      await page.getByLabel("End (s)", { exact: true }).inputValue(),
      "4.5",
    );
    await undo.click();
    assert.equal(
      await page.getByLabel("Start (s)", { exact: true }).inputValue(),
      "1",
    );
    await drag(
      page.getByRole("button", { name: "Adjust text end", exact: true }),
      40, 0, false, 'end',
    );
    assert.equal(
      await page.getByLabel("End (s)", { exact: true }).inputValue(),
      "5",
    );
    await undo.click();
    assert.equal(
      await page.getByLabel("End (s)", { exact: true }).inputValue(),
      "4",
    );
    await drag(page.getByRole('button', { name: 'Adjust text start', exact: true }), 20, 0, false, 'start');
    assert.equal(await page.getByLabel('Start (s)', { exact: true }).inputValue(), '1.5');
    assert.equal(await page.getByLabel('End (s)', { exact: true }).inputValue(), '4');
    await undo.click();
    assert.equal(await page.getByLabel('Start (s)', { exact: true }).inputValue(), '1');
    const seek = page.getByRole("slider", {
      name: "Timeline playhead",
      exact: true,
    });
    await seek.press("End");
    await seek.press("ArrowLeft");
    await drag(
      page.getByRole("button", { name: /^Drag text position:/ }),
      30,
      -20,
    );
    assert.notEqual(
      await page.getByLabel("Horizontal position", { exact: true }).inputValue(),
      "0.1",
    );
    await undo.click();
    assert.equal(
      await page.getByLabel("Horizontal position", { exact: true }).inputValue(),
      "0.1",
    );
    await drag(page.locator(".cw-timeline-text-move"), 40, 0, true, 'move');
    assert.equal(
      await page.getByLabel("Start (s)", { exact: true }).inputValue(),
      "1",
    );
    assert.equal(await page.locator(".cw-timeline-dialog").count(), 1);
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    console.log("STAGE first saved");
    let s = await state(),
      editor = s.editorDocuments.find((d) => d.kind === "timeline");
    assert.equal(editor.data.overlays[0].text, "你好 OpenDirector\n第二行");
    assert.equal(editor.data.overlays[0].start, 1);
    assert.ok(editor.data.fonts[0].asset.assetId);
    const originalId = editor.data.overlays[0].id;
    // A clean open panel refreshes from the same public editor.save command.
    await open();
    await page.locator(".cw-timeline-text-move").click();
    await page.evaluate(
      async ({ pid, editor }) => {
        const { request, json } = await import("/src/backend/api.ts");
        const changed = structuredClone(editor);
        changed.data.overlays[0].text = "Agent 修改";
        const receipt = await request(
          `/creation/projects/${pid}/commands`,
          json("POST", {
            projectId: pid,
            commandId: crypto.randomUUID(),
            type: "editor.save",
            expectedVersions: [
              {
                objectType: "editor_document",
                id: editor.id,
                revision: editor.revision,
              },
            ],
            payload: { document: changed },
          }),
        );
        if (receipt.status !== "applied") throw Error(JSON.stringify(receipt));
        await (await import("/src/backend/creationClient.ts"))
          .creationClient(pid)
          .refresh();
      },
      { pid: f.id, editor },
    );
    console.log("STAGE agent saved");
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector textarea")?.value ===
        "Agent 修改",
    );
    assert.equal(await content.inputValue(), "Agent 修改");
    await content.fill("UI 接续");
    await content.blur();
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    s = await state();
    editor = s.editorDocuments.find((d) => d.kind === "timeline");
    assert.equal(editor.data.overlays[0].id, originalId);
    assert.equal(editor.data.overlays[0].text, "UI 接续");
    await stop(server);
    server = start();
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    await page.reload();
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await open();
    await page.locator(".cw-timeline-text-item").click();
    assert.equal(await content.inputValue(), "UI 接续");
    await page.screenshot({ path: join(root, "text-ui-en.png") });
    await content.fill(" ");
    assert.equal(
      await page
        .getByRole("button", { name: "Apply edits", exact: true })
        .isDisabled(),
      true,
      "invalid uncommitted body cannot silently save the previous text",
    );
    await content.fill("UI 接续");
    await content.blur();
    for (const name of ["Export FCPXML", "XML + media ZIP"]) {
      const button = page.getByRole("button", { name, exact: true });
      assert.equal(await button.isDisabled(), true, `${name} cannot retain editable text`);
      assert.match(await button.getAttribute("title"), /editable package.*MP4/);
    }
    assert.equal(await page.getByText("FCPXML and XML + media ZIP cannot retain text or fonts. Use an editable package to continue editing, or MP4 for the rendered video.", { exact: true }).isVisible(), true);
    const exportNames = [
      "Render MP4",
      "Export editable JSON",
      "Export FCPXML",
      "XML + media ZIP",
      "Export editable package",
    ];
    await content.fill(" ");
    let invalidCommands = 0,
      invalidDownloads = 0;
    const trackInvalidRequest = (request) => {
      if (request.url().endsWith("/commands") && request.method() === "POST")
        invalidCommands++;
    };
    const trackInvalidDownload = () => invalidDownloads++;
    page.on("request", trackInvalidRequest);
    page.on("download", trackInvalidDownload);
    for (const name of exportNames) {
      const button = page.getByRole("button", { name, exact: true });
      assert.equal(
        await button.isDisabled(),
        true,
        `${name} must reject invalid pending text`,
      );
      await button.evaluate((button) => button.click());
    }
    await page.waitForTimeout(150);
    assert.equal(invalidCommands, 0);
    assert.equal(invalidDownloads, 0);
    assert.equal(await content.inputValue(), " ");
    page.off("request", trackInvalidRequest);
    page.off("download", trackInvalidDownload);
    await content.fill("UI 接续");
    await content.blur();
    // Uncommitted input survives a concurrent writer; formal save uses its original basis.
    await content.fill("Uncommitted draft");
    async function agentText(text, patch = {}) {
      return page.evaluate(
        async ({ pid, text, patch }) => {
          const { request, json } = await import("/src/backend/api.ts");
          const s = await request(`/creation/projects/${pid}`),
            d = s.editorDocuments.find((d) => d.kind === "timeline");
          const next = structuredClone(d);
          Object.assign(next.data.overlays[0], patch, { text });
          const r = await request(
            `/creation/projects/${pid}/commands`,
            json("POST", {
              projectId: pid,
              commandId: crypto.randomUUID(),
              type: "editor.save",
              expectedVersions: [
                { objectType: "editor_document", id: d.id, revision: d.revision },
              ],
              payload: { document: next },
            }),
          );
          if (r.status !== "applied") throw Error(JSON.stringify(r));
          await (await import("/src/backend/creationClient.ts"))
            .creationClient(pid)
            .refresh();
        },
        { pid: f.id, text, patch },
      );
    }
    await agentText("Remote version");
    await page
      .getByText(/^The project changed while this draft was open/)
      .waitFor();
    assert.equal(await content.inputValue(), "Uncommitted draft");
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator('.cw-timeline-dialog [role="alert"]').waitFor();
    assert.equal(await content.inputValue(), "Uncommitted draft");
    assert.equal(
      (await state()).editorDocuments.find((d) => d.kind === "timeline").data
        .overlays[0].text,
      "Remote version",
    );
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await open();
    await page.locator(".cw-timeline-text-move").click();
    assert.equal(await content.inputValue(), "Remote version");
    async function lock(value) {
      await page.evaluate(
        async ({ pid, item, value }) => {
          const { request, json } = await import("/src/backend/api.ts");
          const s = await request(`/creation/projects/${pid}`),
            i = s.canvasItems.find((i) => i.id === item);
          const r = await request(
            `/creation/projects/${pid}/commands`,
            json("POST", {
              projectId: pid,
              commandId: crypto.randomUUID(),
              type: "canvas.update",
              expectedVersions: [
                { objectType: "canvas_item", id: item, revision: i.revision },
              ],
              payload: { itemId: item, locked: value },
            }),
          );
          if (r.status !== "applied") throw Error(JSON.stringify(r));
          await (await import("/src/backend/creationClient.ts"))
            .creationClient(pid)
            .refresh();
        },
        { pid: f.id, item: f.item, value },
      );
    }
    await content.fill("Locked draft");
    await content.blur();
    await lock(true);
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator('.cw-timeline-dialog [role="alert"]').waitFor();
    assert.equal(await content.inputValue(), "Locked draft");
    await lock(false);
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await open();
    await page.locator(".cw-timeline-text-move").click();
    // Agent saves between pointer-down and pointer-up retain the gesture's original basis.
    const gestureBox = await page.locator(".cw-timeline-text-move").boundingBox();
    await page.mouse.move(
      gestureBox.x + gestureBox.width / 2,
      gestureBox.y + gestureBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      gestureBox.x + gestureBox.width / 2 + 20,
      gestureBox.y + gestureBox.height / 2,
    );
    await agentText("Gesture remote", { start: 2, end: 6 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page
      .locator('.cw-timeline-dialog [role="alert"]')
      .waitFor({ timeout: 5000 });
    const remoteGesture = (await state()).editorDocuments.find(
      (d) => d.kind === "timeline",
    ).data.overlays[0];
    assert.equal(remoteGesture.text, "Gesture remote");
    assert.equal(remoteGesture.start, 2);
    assert.equal(remoteGesture.end, 6);
    assert.equal(
      await page.getByLabel("Start (s)", { exact: true }).inputValue(),
      "1.5",
    );
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await open();
    await page.locator(".cw-timeline-text-move").click();
    // Cancelling a pending gesture restores clean refresh and does not retain history.
    const cancelBox = await page.locator(".cw-timeline-text-move").boundingBox();
    await page.mouse.move(
      cancelBox.x + cancelBox.width / 2,
      cancelBox.y + cancelBox.height / 2,
    );
    await page.mouse.down();
    await page.mouse.move(
      cancelBox.x + cancelBox.width / 2 + 20,
      cancelBox.y + cancelBox.height / 2,
    );
    await agentText("Cancelled remote", { start: 3, end: 7 });
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector textarea")?.value ===
        "Cancelled remote",
    );
    assert.equal(
      await page.getByLabel("Start (s)", { exact: true }).inputValue(),
      "3",
    );
    assert.equal(
      await page
        .locator(".cw-timeline-dialog")
        .getByRole("button", { name: "Undo", exact: true })
        .isDisabled(),
      true,
    );
    // Existing media gestures use the same guard; a full old snapshot cannot replace Agent edits.
    const image = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNsYGhgIAUwkaR6VMOohiGlAQBCPQEgiSD+iQAAAABJRU5ErkJggg==",
      "base64",
    );
    await page
      .getByLabel("Import timeline media", { exact: true })
      .setInputFiles([
        { name: "first.png", mimeType: "image/png", buffer: image },
        { name: "second.png", mimeType: "image/png", buffer: image },
      ]);
    await page.waitForFunction(
      () => document.querySelectorAll(".cw-timeline-clip").length === 2,
    );
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    await open();
    const mediaBefore = (await state()).editorDocuments
      .find((d) => d.kind === "timeline")
      .data.tracks[0].clips.map((c) => c.id);
    const clipA = await page.locator(".cw-timeline-clip").nth(0).boundingBox(),
      clipB = await page.locator(".cw-timeline-clip").nth(1).boundingBox();
    await page.mouse.move(clipA.x + clipA.width / 2, clipA.y + clipA.height / 2);
    await page.mouse.down();
    await page.mouse.move(clipB.x + clipB.width - 10, clipB.y + clipB.height / 2);
    await agentText("Media gesture remote", { x: 0.15, maxWidth: 0.75 });
    await page.mouse.up();
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page
      .locator('.cw-timeline-dialog [role="alert"]')
      .waitFor({ timeout: 5000 });
    const mediaAfter = (await state()).editorDocuments.find(
      (d) => d.kind === "timeline",
    ).data;
    assert.equal(mediaAfter.overlays[0].text, "Media gesture remote");
    assert.deepEqual(
      mediaAfter.tracks[0].clips.map((c) => c.id),
      mediaBefore,
    );
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await open();
    await page.locator(".cw-timeline-text-move").click();
    // Plain text resource remains an immutable source after copying and editing its body.
    const originalSource = (await state()).assets.find((a) => a.kind === "text");
    await page
      .locator(".cw-timeline-text-actions select")
      .selectOption({ label: "Plain text source" });
    await page
      .getByRole("button", { name: "Create from text resource", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector textarea")?.value ===
        "来源正文 Source",
    );
    await content.fill("Edited source copy");
    await content.blur();
    await page
      .getByLabel("Import OTF or TTF font", { exact: true })
      .setInputFiles({
        name: "broken.ttf",
        mimeType: "font/ttf",
        buffer: Buffer.from("broken font bytes"),
      });
    await page.locator(".cw-timeline-dialog [role=alert]").waitFor();
    assert.equal(await content.inputValue(), "Edited source copy");
    await page
      .getByLabel("Import OTF or TTF font", { exact: true })
      .setInputFiles("apps/web/public/fonts/NotoSansCJKsc-Regular.otf");
    await page.waitForFunction(
      () =>
        document.querySelector(".cw-timeline-text-inspector select")
          ?.selectedOptions[0]?.textContent === "NotoSansCJKsc-Regular.otf",
    );
    await page.getByLabel("Font size (px)", { exact: true }).fill("40");
    await page.getByLabel("Line height", { exact: true }).fill("1.5");
    await page.getByLabel("Vertical position", { exact: true }).fill("0.7");
    await page.getByLabel("Text width", { exact: true }).fill("0.7");
    await page.getByLabel("Background", { exact: true }).check();
    await page.getByLabel("Background opacity", { exact: true }).fill("0.6");
    await page.getByLabel("Background padding (px)", { exact: true }).fill("10");
    await page.getByLabel("Outline", { exact: true }).check();
    await page.getByLabel("Outline width (px)", { exact: true }).fill("2");
    await page.getByLabel("Vertical position", { exact: true }).fill("0.8");
    await content.fill("i".repeat(200));
    await content.blur();
    await page.waitForTimeout(300);
    assert.equal(
      await page
        .getByText(
          "Text extends below the frame. Output is cropped at the frame edge.",
          { exact: true },
        )
        .count(),
      0,
      "overflow warning measures the registered font instead of estimating glyph width",
    );
    await content.fill("Edited source copy");
    await content.blur();
    await page.getByLabel("Vertical position", { exact: true }).fill("0.7");
    await page
      .getByRole("button", { name: "Send backward", exact: true })
      .click();
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    s = await state();
    editor = s.editorDocuments.find((d) => d.kind === "timeline");
    assert.equal(editor.data.overlays[0].text, "Edited source copy");
    assert.equal(editor.data.overlays[0].sourceAsset.assetId, originalSource.id);
    assert.equal(editor.data.overlays[0].style.background.padding, 10);
    assert.equal(editor.data.overlays[0].style.stroke.width, 2);
    assert.equal(editor.data.overlays[0].style.fontSize, 40);
    assert.equal(
      s.assets.find((a) => a.id === originalSource.id).fingerprint,
      originalSource.fingerprint,
    );
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await open();
    await page.locator(".cw-timeline-text-move").first().click();
    await page.getByLabel("文字内容", { exact: true }).waitFor();
    await page.getByRole("button", { name: "添加文字", exact: true }).waitFor();
    assert.equal(await page.getByText("FCPXML 和 XML + 素材 ZIP 无法保留文字或字体。请使用可编辑包继续编辑，或使用 MP4 导出渲染视频。", { exact: true }).isVisible(), true);
    for (const name of ["导出 FCPXML", "XML + 素材 ZIP"]) {
      const button = page.getByRole("button", { name, exact: true });
      assert.equal(await button.isDisabled(), true);
      assert.match(await button.getAttribute("title"), /可编辑包.*MP4/);
    }
    await page.screenshot({ path: join(root, "text-ui-zh.png") });
    await page.getByRole("button", { name: "删除文字", exact: true }).click();
    assert.equal(await page.locator(".cw-timeline-text-inspector").count(), 0);
    assert.equal(await page.locator(".cw-timeline-text-item").count(), 1);
    await page.getByRole("button", { name: "应用编辑", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });

    assert.deepEqual(errors, []);
    console.log(
      "PASS real UI IME/undo -> editor.save -> Agent -> UI -> API restart/reopen",
      root,
    );
  } catch (error) {
    console.error(
      await globalThis.debugPage
        ?.locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => ""),
    );
    throw error;
  } finally {
    await browser?.close();
    await stop(web);
    await stop(server);
  }
});

test("timeline_text_archive", async () => {
  /** Real isolated UI / editor.save / Agent / reopen acceptance for timed text. */

  const root = await mkdtemp(join(tmpdir(), "opendirector-creation-text-edit-"));
  const evidence = process.env.TIMELINE_TEXT_EVIDENCE ?? join(process.cwd(), "test-results/issue87/archive");
  await mkdir(evidence, { recursive: true });
  const report = { date: new Date().toISOString(), root };
  const diagnosticStart = Date.now();
  const diagnostics = {
    startedAt: new Date(diagnosticStart).toISOString(),
    phase: "setup",
    expectedNavigationDepth: 0,
    lastExpectedNavigationAt: 0,
    mainFrameNavigationCount: 0,
    mainFrameDocumentNavigationCount: 0,
    mainFrameNavigations: [],
    sameDocumentNavigations: [],
    navigationRequests: [],
    console: [],
    pageErrors: [],
    crashes: [],
    vite: [],
    commandRequests: [],
    commandResponses: [],
    editorSaves: [],
    unexpectedNavigations: [],
    navigationCause: "unknown",
  };
  let recentViteSignal = null;
  let lastCrashAt = 0;
  const recordDiagnostic = (list, value, limit = 200) => {
    list.push({
      at: new Date().toISOString(),
      elapsedMs: Date.now() - diagnosticStart,
      phase: diagnostics.phase,
      ...value,
    });
    if (list.length > limit) list.splice(0, list.length - limit);
  };
  const setPhase = (phase) => {
    diagnostics.phase = phase;
  };
  const apiPort = process.env.TEXT_ARCHIVE_API_PORT ?? "8048",
    webPort = process.env.TEXT_ARCHIVE_WEB_PORT ?? "5198";
  const api = `http://127.0.0.1:${apiPort}`,
    base = `http://127.0.0.1:${webPort}`;
  let server,
    web,
    browser,
    page,
    webLogs = "",
    logs = "";
  function run(command, args, env = {}) {
    const p = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    p.stdout.on("data", (d) => (logs += d));
    p.stderr.on("data", (d) => (logs += d));
    return p;
  }
  const diagnosticReport = () => {
    let currentUrl = null;
    try {
      currentUrl = page && !page.isClosed() ? page.url() : null;
    } catch {}
    return {
      navigationCause: diagnostics.navigationCause,
      unexpectedNavigationCount: diagnostics.unexpectedNavigations.length,
      unexpectedNavigations: diagnostics.unexpectedNavigations.slice(-20),
      phase: diagnostics.phase,
      currentUrl,
      mainFrameNavigationCount: diagnostics.mainFrameNavigationCount,
      mainFrameDocumentNavigationCount: diagnostics.mainFrameDocumentNavigationCount,
      mainFrameNavigations: diagnostics.mainFrameNavigations.slice(-50),
      sameDocumentNavigations: diagnostics.sameDocumentNavigations.slice(-50),
      navigationRequests: diagnostics.navigationRequests.slice(-50),
      console: diagnostics.console.slice(-100),
      pageErrors: diagnostics.pageErrors,
      crashes: diagnostics.crashes,
      vite: diagnostics.vite.slice(-100),
      commandRequests: diagnostics.commandRequests.slice(-50),
      commandResponses: diagnostics.commandResponses.slice(-50),
      editorSaves: diagnostics.editorSaves,
      viteLogTail: webLogs.slice(-4000),
      serverLogTail: logs.slice(-4000),
    };
  };
  async function expectedNavigation(action) {
    diagnostics.expectedNavigationDepth++;
    try {
      return await action();
    } finally {
      diagnostics.expectedNavigationDepth--;
      diagnostics.lastExpectedNavigationAt = Date.now();
      recentViteSignal = null;
    }
  }
  async function until(check) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try {
        if (await check()) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error(logs.slice(-1500));
  }
  async function stop(p) {
    await stopOwned(p);
  }
  function start() {
    return run(
      pythonExecutable(),
      ["tests/browser/creation_server.py", "--port", apiPort, "--root", root],
      { PYTHONPATH: sourcePythonPath() },
    );
  }
  try {
    server = start();
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    web = run(
      "node",
      [
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        webPort,
        "--strictPort",
      ],
      { OPENDIRECTOR_API_URL: api },
    );
    web.stdout.on("data", (d) => (webLogs += d));
    web.stderr.on("data", (d) => (webLogs += d));
    await until(async () => (await fetch(base)).ok);
    browser = await launchBrowser();
    page = await browser.newPage({
      viewport: { width: 1700, height: 1100 },
    });
    page.setDefaultTimeout(30000);
    globalThis.debugPage = page;
    const errors = [];
    const navigationCauseFor = (now) => {
      if (lastCrashAt && now - lastCrashAt <= 5000) return "page-crash";
      if (
        recentViteSignal &&
        recentViteSignal.at >= diagnostics.lastExpectedNavigationAt &&
        now - recentViteSignal.at <= 5000
      )
        return recentViteSignal.cause;
      return "unknown";
    };
    const pendingMainFrameDocumentNavigations = [];
    const recordMainFrameNavigation = (url, source, documentNavigation, requestUrl) => {
      const now = Date.now();
      diagnostics.mainFrameNavigationCount++;
      const expected = diagnostics.expectedNavigationDepth > 0;
      const cause = expected
        ? "expected-test-navigation"
        : documentNavigation
          ? navigationCauseFor(now)
          : "same-document";
      const entry = {
        at: new Date(now).toISOString(),
        elapsedMs: now - diagnosticStart,
        phase: diagnostics.phase,
        count: diagnostics.mainFrameNavigationCount,
        url,
        requestUrl: requestUrl ?? null,
        source,
        documentNavigation,
        expected,
        cause,
      };
      recordDiagnostic(diagnostics.mainFrameNavigations, entry);
      if (!documentNavigation) diagnostics.sameDocumentNavigations.push(entry);
      if (documentNavigation && !expected) {
        diagnostics.unexpectedNavigations.push(entry);
        diagnostics.navigationCause = cause;
      }
    };
    page.on("pageerror", (e) => {
      errors.push(e.message);
      recordDiagnostic(diagnostics.pageErrors, {
        message: e.message,
        stack: e.stack?.slice(0, 2000),
      });
    });
    page.on("crash", () => {
      lastCrashAt = Date.now();
      recordDiagnostic(diagnostics.crashes, { url: page.url() });
    });
    page.on("console", (message) => {
      const text = message.text();
      recordDiagnostic(
        diagnostics.console,
        {
          type: message.type(),
          text: text.slice(0, 1000),
          location: message.location(),
        },
        300,
      );
      if (
        /\[vite\]|page reload|server connection lost|hot updated|hmr update|optimized dependencies changed/i.test(
          text,
        )
      ) {
        recordDiagnostic(diagnostics.vite, {
          source: "console",
          type: message.type(),
          text: text.slice(0, 1000),
        });
        if (/optimized dependencies changed\. reloading/i.test(text))
          recentViteSignal = {
            cause: "vite-optimizer-reload",
            at: Date.now(),
            detail: text.slice(0, 500),
          };
        else if (/server connection lost/i.test(text))
          recentViteSignal = {
            cause: "vite-websocket-disconnect",
            at: Date.now(),
            detail: text.slice(0, 500),
          };
        else if (/page reload|full.?reload/i.test(text))
          recentViteSignal = {
            cause: "vite-full-reload",
            at: Date.now(),
            detail: text.slice(0, 500),
          };
      }
    });
    page.on("websocket", (ws) => {
      recordDiagnostic(diagnostics.vite, {
        source: "websocket",
        action: "open",
        url: ws.url(),
      });
      ws.on("framereceived", (frame) => {
        const payload =
          typeof frame.payload === "string"
            ? frame.payload
            : Buffer.from(frame.payload).toString("utf8");
        const text = payload.slice(0, 2000);
        recordDiagnostic(diagnostics.vite, {
          source: "websocket",
          action: "framereceived",
          url: ws.url(),
          payload: text,
        });
        try {
          const parsed = JSON.parse(payload);
          if (parsed.type === "full-reload")
            recentViteSignal = {
              cause: "vite-full-reload",
              at: Date.now(),
              detail: text.slice(0, 500),
            };
          else if (parsed.type === "update" || parsed.type === "prune")
            recentViteSignal = {
              cause: "vite-hmr-update",
              at: Date.now(),
              detail: text.slice(0, 500),
            };
          else if (parsed.type === "error")
            recentViteSignal = {
              cause: "vite-error",
              at: Date.now(),
              detail: text.slice(0, 500),
            };
        } catch {}
      });
      ws.on("framesent", (frame) => {
        const payload =
          typeof frame.payload === "string"
            ? frame.payload
            : Buffer.from(frame.payload).toString("utf8");
        recordDiagnostic(diagnostics.vite, {
          source: "websocket",
          action: "framesent",
          url: ws.url(),
          payload: payload.slice(0, 500),
        });
      });
      ws.on("close", () => {
        recordDiagnostic(diagnostics.vite, {
          source: "websocket",
          action: "close",
          url: ws.url(),
        });
        if (
          diagnostics.expectedNavigationDepth === 0 &&
          (!recentViteSignal || Date.now() - recentViteSignal.at > 1000)
        )
          recentViteSignal = {
            cause: "vite-websocket-close",
            at: Date.now(),
            detail: ws.url(),
          };
      });
      ws.on("socketerror", (error) => {
        const detail = String(error);
        recordDiagnostic(diagnostics.vite, {
          source: "websocket",
          action: "error",
          url: ws.url(),
          error: detail,
        });
        recentViteSignal = {
          cause: "vite-websocket-error",
          at: Date.now(),
          detail,
        };
      });
    });
    page.on("framenavigated", (frame) => {
      if (frame !== page.mainFrame()) return;
      const now = Date.now();
      while (
        pendingMainFrameDocumentNavigations.length &&
        now - pendingMainFrameDocumentNavigations[0].at > 2000
      )
        pendingMainFrameDocumentNavigations.shift();
      const navigationRequest = pendingMainFrameDocumentNavigations.shift() ?? null;
      recordMainFrameNavigation(
        frame.url(),
        "framenavigated",
        Boolean(navigationRequest),
        navigationRequest?.url ?? null,
      );
    });
    page.on("request", (request) => {
      if (request.isNavigationRequest()) {
        let mainFrame = false;
        try {
          mainFrame = request.frame() === page.mainFrame();
        } catch {}
        if (mainFrame) {
          pendingMainFrameDocumentNavigations.push({
            url: request.url(),
            at: Date.now(),
          });
          if (pendingMainFrameDocumentNavigations.length > 20)
            pendingMainFrameDocumentNavigations.shift();
          diagnostics.mainFrameDocumentNavigationCount++;
          recordDiagnostic(diagnostics.navigationRequests, {
            url: request.url(),
            method: request.method(),
            resourceType: request.resourceType(),
          });
        }
      }
      const path = new URL(request.url()).pathname;
      if (
        request.method() !== "GET" &&
        /\/api\/creation\/projects\/[^/]+\/commands$/.test(path)
      ) {
        let body;
        try {
          body = request.postDataJSON();
        } catch {}
        recordDiagnostic(diagnostics.commandRequests, {
          url: request.url(),
          commandId: body?.commandId ?? null,
          type: body?.type ?? null,
          expectedVersions: body?.expectedVersions ?? null,
          operations:
            body?.payload?.operations?.map((operation) => operation?.type ?? null) ??
            null,
        });
      }
    });
    page.on("response", (response) => {
      const request = response.request();
      if (request.method() === "GET") return;
      const path = new URL(request.url()).pathname;
      if (!/\/api\/creation\/projects\/[^/]+\/commands$/.test(path)) return;
      response
        .json()
        .then((receipt) =>
          recordDiagnostic(diagnostics.commandResponses, {
            url: request.url(),
            status: response.status(),
            commandId: receipt?.commandId ?? null,
            receiptStatus: receipt?.status ?? null,
            issues: receipt?.issues ?? null,
            eventCursor: receipt?.eventCursor ?? null,
          }),
        )
        .catch((error) =>
          recordDiagnostic(diagnostics.commandResponses, {
            url: request.url(),
            status: response.status(),
            error: String(error),
          }),
        );
    });
    await page.addInitScript(() => {
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      localStorage.setItem("opendirector.locale.v1", "en-US");
    });
    const bootstrap = (u) =>
      u.origin === new URL(base).origin && u.pathname === "/";
    await page.route(bootstrap, (r) =>
      r.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }),
    );
    await expectedNavigation(() => page.goto(base + "/"));
    let f = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } =
        await import("/src/backend/workspace.ts");
      const n = createNode(
        "timeline",
        { x: 100, y: 100 },
        { title: "Text acceptance" },
      );
      n.data.timeline.tracks[0].title = "";
      n.data.timeline.width = 640;
      n.data.timeline.height = 360;
      n.data.timeline.fps = 24;
      const source = createNode(
        "text",
        { x: 700, y: 100 },
        { title: "Plain text source", text: "来源正文 Source" },
      );
      const saved = await importWorkspaceDocument({
        ...createDocument("Text UI " + crypto.randomUUID().slice(0, 8)),
        nodes: [n, source],
      });
      (await import("/src/backend/creationClient.ts"))
        .creationClient(saved.id)
        .close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return { id: saved.id, item: n.id };
    });
    await page.unroute(bootstrap);
    const projectUrl = () => base + `/ai-tool/ai-canvas/${f.id}`;
    const state = async () =>
      await (
        await page.request.get(base + `/api/creation/projects/${f.id}`, {
          headers: { "X-OpenDirector-Request": "1" },
        })
      ).json();
    async function open() {
      await page.locator(".cw-workspace").focus();
      await page.keyboard.press("Shift+1");
      await page.waitForTimeout(250);
      await page
        .locator(`.react-flow__node[data-id="${f.item}"] .cw-node-title`)
        .click({ button: "right" });
      await page
        .getByRole("menuitem", { name: /Open editor|打开编辑器/, exact: true })
        .click();
      await page.locator(".cw-timeline-dialog").waitFor();
    }
    await expectedNavigation(() => page.goto(projectUrl()));
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await open();
    await page
      .locator(".cw-timeline-text-actions select")
      .selectOption({ label: "Plain text source" });
    await page
      .getByRole("button", { name: "Create from text resource", exact: true })
      .click();
    const content = page.getByLabel("Text content", { exact: true });
    await content.fill("Editable bundle 可编辑");
    await content.blur();
    assert.equal(
      await page.locator(".cw-timeline-monitor-empty").count(),
      0,
      "renderable text-only preview has no placeholder",
    );
    assert.equal(
      await page
        .locator(".cw-timeline-screen")
        .evaluate((element) => getComputedStyle(element).backgroundColor),
      "rgb(0, 0, 0)",
    );
    console.log("STAGE UI source created");
    const downloaded = page.waitForEvent("download");
    await page
      .getByRole("button", { name: "Export editable package", exact: true })
      .click();
    const archive = join(root, "ui.timeline.zip");
    await (await downloaded).saveAs(archive);
    let snapshot = await state();
    assert.equal(
      snapshot.editorDocuments[0].data.overlays[0].text,
      "Editable bundle 可编辑",
    );
    const editorId = snapshot.editorDocuments[0].id;
    const original = snapshot.editorDocuments[0];
    assert(
      original.data.overlays[0].sourceAsset.assetId,
      "text retains immutable source",
    );
    assert(
      original.data.fonts[0].asset.assetId,
      "font is an actual project asset",
    );
    const uiArchive = archive;
    await content.fill("Unsaved draft remains");
    await content.blur();
    await page
      .getByRole("button", { name: "Import as new timeline", exact: true })
      .click();
    await page
      .getByLabel("Import editable timeline package", { exact: true })
      .setInputFiles(archive);
    await page
      .getByText("Imported as a new timeline. Your current draft is unchanged.", {
        exact: true,
      })
      .waitFor();
    assert.equal(await content.inputValue(), "Unsaved draft remains");
    snapshot = await state();
    assert.equal(snapshot.editorDocuments.length, 2);
    assert.equal(
      snapshot.editorDocuments.find((d) => d.id === editorId).data.overlays[0]
        .text,
      "Editable bundle 可编辑",
    );
    await page
      .getByRole("button", {
        name: "Replace current timeline from package",
        exact: true,
      })
      .click();
    await page
      .getByLabel("Import editable timeline package", { exact: true })
      .setInputFiles(archive);
    await page
      .getByText("Current timeline replaced with the imported package.", {
        exact: true,
      })
      .waitFor();
    await page.locator(".cw-timeline-text-move").first().click();
    assert.equal(await content.inputValue(), "Editable bundle 可编辑");
    await content.fill("Continued editing");
    await content.blur();
    await page.getByRole("button", { name: "Apply edits", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    snapshot = await state();
    assert.equal(
      snapshot.editorDocuments.find((d) => d.id === editorId).data.overlays[0]
        .text,
      "Continued editing",
    );
    console.log("STAGE original archive UI cases passed");
    // Actual UI A -> native CLI B -> native CLI export -> UI C.
    const cliEnv = {
      ...process.env,
      PYTHONPATH: sourcePythonPath(),
    };
    for (const key of Object.keys(cliEnv))
      if (key.startsWith("OPENDIRECTOR_AGENT_")) delete cliEnv[key];
    function cli(project, args) {
      const output = execFileSync(
        pythonExecutable(),
        ["-m", "opendirector.cli", "--url", api, "--project", project, ...args],
        { env: cliEnv, encoding: "utf8", timeout: 120000 },
      );
      return JSON.parse(output);
    }
    const b = randomUUID();
    cli(b, ["project", "create", "--name", "CLI package destination"]);
    const receipt = cli(b, [
      "timeline",
      "import",
      uiArchive,
      "--operation-id",
      randomUUID(),
    ]);
    assert.equal(receipt.status, "applied");
    const bs = cli(b, ["project", "show"]);
    const bd = bs.editorDocuments.find((d) => d.id === receipt.editorId);
    assert.equal(bd.data.overlays[0].text, "Editable bundle 可编辑");
    assert.deepEqual(bd.data.overlays[0].style, original.data.overlays[0].style);
    assert.notEqual(
      bd.data.fonts[0].asset.assetId,
      original.data.fonts[0].asset.assetId,
    );
    assert.equal(
      bd.data.fonts[0].asset.fingerprint,
      original.data.fonts[0].asset.fingerprint,
    );
    assert.equal(
      bd.data.overlays[0].sourceAsset.fingerprint,
      original.data.overlays[0].sourceAsset.fingerprint,
    );
    console.log("STAGE CLI import B passed");
    const cliArchive = join(root, "cli.timeline.zip");
    cli(b, [
      "timeline",
      "export",
      "--editor-id",
      bd.id,
      "--revision",
      String(bd.revision),
      "--output",
      cliArchive,
    ]);
    await page.evaluate(async () => {
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
    });
    await page.route(bootstrap, (r) =>
      r.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }),
    );
    await expectedNavigation(() => page.goto(base + "/"));
    f = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const node = createNode(
        "timeline",
        { x: 100, y: 100 },
        { title: "UI package destination" },
      );
      const saved = await (
        await import("/src/backend/workspace.ts")
      ).importWorkspaceDocument({
        ...createDocument("UI package C"),
        nodes: [node],
      });
      (await import("/src/backend/creationClient.ts"))
        .creationClient(saved.id)
        .close();
      await (await import("/src/backend/projects.ts")).releaseBackendProject();
      return { id: saved.id, item: node.id };
    });
    await page.unroute(bootstrap);
    await expectedNavigation(() => page.goto(projectUrl()));
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await open();
    await page
      .getByRole("button", { name: "Import as new timeline", exact: true })
      .click();
    await page
      .getByLabel("Import editable timeline package", { exact: true })
      .setInputFiles(cliArchive);
    await page
      .getByText("Imported as a new timeline. Your current draft is unchanged.", {
        exact: true,
      })
      .waitFor();
    snapshot = await state();
    const cd = snapshot.editorDocuments.find((d) => d.data.overlays?.length);
    assert.equal(cd.data.overlays[0].text, "Editable bundle 可编辑");
    assert.equal(
      cd.data.fonts[0].asset.fingerprint,
      original.data.fonts[0].asset.fingerprint,
    );
    assert.equal(
      cd.data.overlays[0].sourceAsset.fingerprint,
      original.data.overlays[0].sourceAsset.fingerprint,
    );
    f.item = snapshot.canvasItems.find((i) =>
      JSON.stringify(i.binding).includes(cd.id),
    ).id;
    console.log("STAGE UI import C passed");
    // Restart the real fixture and reopen only target C; A/B are never reopened.
    await stop(server);
    server = start();
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    await expectedNavigation(() => page.reload());
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    await open();
    await page.locator(".cw-timeline-text-move").first().click();
    assert.equal(await content.inputValue(), "Editable bundle 可编辑");
    // Resize only the client output fixture: the canonical import itself is checked above.
    const width = page.getByLabel("Width", { exact: true }),
      height = page.getByLabel("Height", { exact: true });
    if (await width.count()) {
      await width.fill("640");
      await height.fill("360");
    }
    await content.fill("跨工程续编 A");
    await content.blur();
    const end = page.getByLabel("End (s)", { exact: true });
    await end.fill("1");
    await end.blur();
    const publications = [];
    async function renderAndPublish(name) {
      await page.getByRole("button", { name: "Render MP4", exact: true }).click();
      await page
        .getByRole("button", { name: "Download MP4", exact: true })
        .waitFor({ timeout: 180000 });
      const download = page.waitForEvent("download");
      await page
        .getByRole("button", { name: "Download MP4", exact: true })
        .click();
      const file = join(evidence, name + ".mp4");
      await (await download).saveAs(file);
      const fingerprint =
        "sha256:" +
        createHash("sha256")
          .update(await readFile(file))
          .digest("hex");
      await page
        .getByRole("button", {
          name: "Add rendered video to canvas",
          exact: true,
        })
        .click();
      await page
        .getByRole("button", { name: "Added to canvas", exact: true })
        .waitFor();
      const snap = await state();
      const output = snap.assets.find((a) => a.fingerprint === fingerprint);
      assert(
        output?.provenance?.editorRevision,
        "published real MP4 retains exact document revision",
      );
      const probe = JSON.parse(
        execFileSync(executable("ffprobe"),
          ["-v", "error", "-show_streams", "-show_format", "-of", "json", file],
          { encoding: "utf8" },
        ),
      );
      assert.equal(probe.streams[0].codec_name, "h264");
      publications.push({
        file,
        fingerprint,
        assetId: output.id,
        provenance: output.provenance,
        ffprobe: probe,
      });
    }
    console.log("STAGE restart C passed");
    await renderAndPublish("continued-a");
    await content.fill("跨工程续编 B");
    await content.blur();
    await renderAndPublish("continued-b");
    assert.notEqual(publications[0].assetId, publications[1].assetId);
    assert.notEqual(
      publications[0].provenance.editorRevision,
      publications[1].provenance.editorRevision,
    );
    const old = (await state()).assets.find(
      (a) => a.id === publications[0].assetId,
    );
    assert.equal(old.fingerprint, publications[0].fingerprint);
    assert.deepEqual(old.provenance, publications[0].provenance);
    const decoded = publications.map((output) =>
      execFileSync(executable("ffmpeg"),
        [
          "-v",
          "error",
          "-i",
          output.file,
          "-frames:v",
          "1",
          "-f",
          "rawvideo",
          "-pix_fmt",
          "rgb24",
          "-",
        ],
        { maxBuffer: 4 * 1024 * 1024 },
      ),
    );
    assert.notEqual(
      createHash("sha256").update(decoded[0]).digest("hex"),
      createHash("sha256").update(decoded[1]).digest("hex"),
      "new wording changes actual decoded video pixels",
    );
    for (let i = 0; i < publications.length; i++) {
      execFileSync(executable("ffmpeg"), [
        "-v",
        "error",
        "-y",
        "-i",
        publications[i].file,
        "-frames:v",
        "1",
        join(evidence, `continued-${i === 0 ? "a" : "b"}.png`),
      ]);
      const response = await page.request.post(
        api + `/api/creation/projects/${f.id}/queries`,
        {
          headers: { "X-OpenDirector-Request": "1" },
          data: {
            type: "object.get",
            projectId: f.id,
            queryId: randomUUID(),
            objectId: cd.id,
            revision: publications[i].provenance.editorRevision,
          },
        },
      );
      assert(response.ok());
      const savedDocument = await response.json();
      assert.equal(
        savedDocument.data.overlays[0].text,
        `跨工程续编 ${i === 0 ? "A" : "B"}`,
      );
      publications[i].savedText = savedDocument.data.overlays[0].text;
    }
    // Real visible controls and errors in both locales;正文 and business identities stay unchanged.
    await page.screenshot({ path: join(evidence, "text-package-en.png") });
    assert.equal(await page.getByRole("button", { name: "Export FCPXML", exact: true }).isDisabled(), true);
    await page
      .getByText(
        "FCPXML and XML + media ZIP cannot retain text or fonts. Use an editable package to continue editing, or MP4 for the rendered video.",
        { exact: true },
      )
      .waitFor();
    await page.evaluate(() => {
      localStorage.setItem("opendirector.locale.v1", "zh-CN");
      window.dispatchEvent(
        new StorageEvent("storage", {
          key: "opendirector.locale.v1",
          newValue: "zh-CN",
        }),
      );
    });
    await page
      .getByRole("button", { name: "导出可编辑包", exact: true })
      .waitFor();
    assert.equal(
      await page.getByLabel("文字内容", { exact: true }).inputValue(),
      "跨工程续编 B",
    );
    assert.equal(await page.getByRole("button", { name: "导出 FCPXML", exact: true }).isDisabled(), true);
    await page
      .getByText("FCPXML 和 XML + 素材 ZIP 无法保留文字或字体。请使用可编辑包继续编辑，或使用 MP4 导出渲染视频。", {
        exact: true,
      })
      .waitFor();
    await page.screenshot({ path: join(evidence, "text-package-zh.png") });
    // Unknown capabilities fail through the real package API in both languages.
    const unsupported = join(root, "unsupported.timeline.zip");
    execFileSync(pythonExecutable(), [
      "-c",
      "import json,sys,zipfile\nwith zipfile.ZipFile(sys.argv[1]) as source, zipfile.ZipFile(sys.argv[2], 'w') as target:\n for item in source.infolist():\n  value=source.read(item.filename)\n  if item.filename == 'manifest.json':\n   manifest=json.loads(value); manifest['requiredCapabilities']=['timeline.future.v99']; value=json.dumps(manifest).encode()\n  target.writestr(item.filename,value)",
      cliArchive,
      unsupported,
    ]);
    for (const locale of ["zh-CN", "en-US"]) {
      await page.evaluate((locale) => {
        localStorage.setItem("opendirector.locale.v1", locale);
        window.dispatchEvent(
          new StorageEvent("storage", {
            key: "opendirector.locale.v1",
            newValue: locale,
          }),
        );
      }, locale);
      await page
        .getByRole("button", {
          name: locale === "zh-CN" ? "导入为新时间线" : "Import as new timeline",
          exact: true,
        })
        .click();
      await page
        .getByLabel(
          locale === "zh-CN"
            ? "导入可编辑时间线包"
            : "Import editable timeline package",
          { exact: true },
        )
        .setInputFiles(unsupported);
      await page
        .getByText(
          locale === "zh-CN"
            ? "可编辑时间线包无效或格式不受支持。"
            : "Invalid or unsupported editable timeline package.",
          { exact: true },
        )
        .waitFor();
      await page.screenshot({
        path: join(evidence, `unsupported-package-${locale}.png`),
      });
    }
    assert.equal(
      (await state()).editorDocuments.length,
      2,
      "unknown capability must not create a document",
    );
    Object.assign(report, {
      sourceProject: original.projectId,
      cliProject: b,
      targetProject: f.id,
      sourceEditor: editorId,
      targetEditor: cd.id,
      sourceFont: original.data.fonts[0].asset,
      targetFont: cd.data.fonts[0].asset,
      sourceText: original.data.overlays[0].sourceAsset,
      targetText: cd.data.overlays[0].sourceAsset,
      publications,
    });
    // UI scale fixture is a real saved document, not a stand-alone state benchmark.
    setPhase("cancel-dialog");
    const navigationBeforeCancel = diagnostics.mainFrameNavigationCount;
    const documentNavigationsBeforeCancel =
      diagnostics.mainFrameDocumentNavigationCount;
    const urlBeforeCancel = page.url();
    await page
      .locator(".cw-timeline-dialog")
      .getByRole("button", { name: "Cancel", exact: true })
      .click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    setPhase("before-save");
    const currentUrlBeforeSave = page.isClosed() ? null : page.url();
    if (
      diagnostics.mainFrameNavigationCount !== navigationBeforeCancel ||
      diagnostics.mainFrameDocumentNavigationCount !==
        documentNavigationsBeforeCancel ||
      currentUrlBeforeSave !== urlBeforeCancel
    ) {
      const cause = diagnostics.unexpectedNavigations.at(-1)?.cause ?? diagnostics.navigationCause;
      throw new Error(
        `Main-frame navigation observed after closing timeline dialog (count ${navigationBeforeCancel} -> ${diagnostics.mainFrameNavigationCount}, url ${currentUrlBeforeSave}, cause ${cause}):\n${JSON.stringify(diagnosticReport(), null, 2)}`,
      );
    }
    const saveCommandId = randomUUID();
    const readJson = async (path) => {
      try {
        const response = await fetch(api + path, {
          headers: { "X-OpenDirector-Request": "1" },
        });
        const text = await response.text();
        let data = null;
        try {
          data = JSON.parse(text);
        } catch {}
        return {
          ok: response.ok,
          status: response.status,
          data,
          ...(response.ok ? {} : { text: text.slice(0, 1000) }),
        };
      } catch (error) {
        return { ok: false, error: String(error) };
      }
    };
    const beforeSave = await readJson(`/api/creation/projects/${f.id}`);
    const beforeSaveDocument = beforeSave.data?.editorDocuments?.find(
      (document) => document.id === cd.id,
    );
    assert.equal(
      beforeSave.ok && Number.isInteger(beforeSaveDocument?.revision),
      true,
      `Could not read the editor document before the 2,000-cue save: ${JSON.stringify(beforeSave)}`,
    );
    const saveDiagnostic = {
      commandId: saveCommandId,
      startedAt: new Date().toISOString(),
      beforeSaveRevision: beforeSaveDocument?.revision ?? null,
      beforeSaveEventCursor: beforeSave.data?.eventCursor ?? null,
      dialogNavigationCount: diagnostics.mainFrameNavigationCount,
      dialogDocumentNavigationCount:
        diagnostics.mainFrameDocumentNavigationCount,
      dialogUrl: currentUrlBeforeSave,
    };
    diagnostics.editorSaves.push(saveDiagnostic);
    setPhase("save-2000-cues");
    let saveEvaluateError;
    try {
      saveDiagnostic.evaluateResult = await page.evaluate(
        async ({ pid, eid, commandId }) => {
          const { request, json } = await import("/src/backend/api.ts");
          const snapshot = await request(`/creation/projects/${pid}`);
          const document = structuredClone(
            snapshot.editorDocuments.find((d) => d.id === eid),
          );
          const cue = document.data.overlays[0];
          document.data.overlays = Array.from({ length: 2000 }, (_, i) => ({
            ...cue,
            id: `cue-${i}`,
            start: i * 0.3,
            end: (i + 1) * 0.3,
            text: `字幕 ${i + 1}`,
            style: { ...cue.style, fontSize: 24 },
          }));
          const receipt = await request(
            `/creation/projects/${pid}/commands`,
            json("POST", {
              projectId: pid,
              commandId,
              type: "editor.save",
              expectedVersions: [
                {
                  objectType: "editor_document",
                  id: eid,
                  revision: document.revision,
                },
              ],
              payload: { document },
            }),
          );
          if (receipt.status !== "applied")
            throw Error(JSON.stringify(receipt));
          await (await import("/src/backend/creationClient.ts"))
            .creationClient(pid)
            .refresh();
          return {
            status: receipt.status,
            eventCursor: receipt.eventCursor ?? null,
            changed: receipt.changed ?? [],
          };
        },
        { pid: f.id, eid: cd.id, commandId: saveCommandId },
      );
      saveDiagnostic.evaluateCompletedAt = new Date().toISOString();
    } catch (error) {
      saveEvaluateError = error;
      saveDiagnostic.evaluateError = String(error?.message ?? error);
      saveDiagnostic.evaluateStack = String(error?.stack ?? "").slice(0, 2000);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    setPhase("verify-2000-cues-save");
    saveDiagnostic.navigationCountAfterEvaluate =
      diagnostics.mainFrameNavigationCount;
    saveDiagnostic.documentNavigationCountAfterEvaluate =
      diagnostics.mainFrameDocumentNavigationCount;
    saveDiagnostic.pageUrlAfterEvaluate = page.isClosed() ? null : page.url();
    if (saveEvaluateError && diagnostics.unexpectedNavigations.length === 0) {
      diagnostics.navigationCause = navigationCauseFor(Date.now());
    }
    const receiptLookup = await readJson(
      `/api/creation/projects/${f.id}/receipts/${saveCommandId}`,
    );
    const historyLookup = await readJson(`/api/creation/projects/${f.id}/history`);
    const beforeCursor = saveDiagnostic.beforeSaveEventCursor;
    const changesLookup = await readJson(
      `/api/creation/projects/${f.id}/changes?after=${beforeCursor ?? 0}&limit=200`,
    );
    const afterSaveLookup = await readJson(
      `/api/creation/projects/${f.id}`,
    );
    const afterSaveDocument = afterSaveLookup.data?.editorDocuments?.find(
      (document) => document.id === cd.id,
    );
    const saveHistoryOperations = (historyLookup.data ?? []).filter(
      (operation) => operation.commandId === saveCommandId,
    );
    const saveChangeEvents = (changesLookup.data?.events ?? []).filter(
      (event) => event.commandId === saveCommandId,
    );
    Object.assign(saveDiagnostic, {
      receipt: receiptLookup,
      historyOperations: saveHistoryOperations,
      changeEvents: saveChangeEvents,
      afterSaveRevision: afterSaveDocument?.revision ?? null,
      afterSaveOverlayCount: afterSaveDocument?.data?.overlays?.length ?? null,
      navigationCause: diagnostics.navigationCause,
    });
    report.diagnostics = diagnosticReport();
    if (saveEvaluateError) {
      throw new Error(
        `2,000-cue editor.save page.evaluate failed (${saveDiagnostic.evaluateError}); navigation cause ${diagnostics.navigationCause}:\n${JSON.stringify(diagnosticReport(), null, 2)}`,
        { cause: saveEvaluateError },
      );
    }
    assert.equal(
      receiptLookup.ok,
      true,
      `Missing 2,000-cue editor.save receipt: ${JSON.stringify(receiptLookup)}`,
    );
    assert.equal(receiptLookup.data.commandId, saveCommandId);
    assert.equal(
      receiptLookup.data.status,
      "applied",
      `2,000-cue editor.save was not applied: ${JSON.stringify(receiptLookup.data)}`,
    );
    assert.equal(
      saveHistoryOperations.length,
      1,
      `2,000-cue editor.save history count: ${JSON.stringify(saveHistoryOperations)}`,
    );
    assert.equal(saveHistoryOperations[0].type, "editor.save");
    assert.equal(saveHistoryOperations[0].state, "applied");
    assert.equal(
      saveChangeEvents.length,
      1,
      `2,000-cue editor.save change events: ${JSON.stringify(saveChangeEvents)}`,
    );
    assert.equal(afterSaveLookup.ok, true);
    assert.equal(afterSaveDocument?.data?.overlays?.length, 2000);
    assert.equal(afterSaveDocument?.revision, saveDiagnostic.beforeSaveRevision + 1);
    report.diagnostics = diagnosticReport();
    const pageCdp = await page.context().newCDPSession(page);
    report.uiScale = {
      cueCount: 2000,
      durationSeconds: 600,
      measure:
        "Playwright fill+blur to two requestAnimationFrame callbacks (includes CDP round trips)",
      samplesMs: [],
      heapBefore: await pageCdp.send("Runtime.getHeapUsage"),
    };
    const openedAt = performance.now();
    await open();
    await page.locator(".cw-timeline-text-move").first().click();
    report.uiScale.openMs = performance.now() - openedAt;
    for (let i = 0; i < 10; i++) {
      const started = performance.now();
      await content.fill(`编辑响应 ${i}`);
      await content.blur();
      await page.evaluate(
        () =>
          new Promise((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(resolve)),
          ),
      );
      report.uiScale.samplesMs.push(performance.now() - started);
    }
    report.uiScale.heapAfter = await pageCdp.send("Runtime.getHeapUsage");
    report.uiScale.browserVersion = await pageCdp.send("Browser.getVersion");
    await page.screenshot({ path: join(evidence, "text-2000-ui-en.png") });
    assert.deepEqual(errors, []);
    console.log(
      "PASS native UI↔CLI cross-project roundtrip/restart/continued MP4/new publication/bilingual refusal",
      evidence,
    );
  } catch (error) {
    report.diagnostics = diagnosticReport();
    console.error(
      "TIMELINE_TEXT_ARCHIVE_DIAGNOSTICS",
      JSON.stringify(report.diagnostics, null, 2),
    );
    console.error(
      await globalThis.debugPage
        ?.locator("body")
        .innerText({ timeout: 1000 })
        .catch(() => ""),
    );
    throw error;
  } finally {
    report.diagnostics = diagnosticReport();
    await writeFile(
      join(evidence, "report.json"),
      JSON.stringify(report, null, 2),
    );
    await browser?.close();
    await stop(web);
    await stop(server);
  }
});

test("timeline_text_render", async () => {
  /** Real isolated Chrome/MP4/font lifecycle and native output-pixel comparisons. */

  const root = await mkdtemp(
    join(tmpdir(), "opendirector-creation-text-render-"),
  );
  const evidence =
    process.env.TIMELINE_TEXT_EVIDENCE ??
    (await mkdtemp(join(tmpdir(), "opendirector-text-render-evidence-")));
  await mkdir(evidence, { recursive: true });
  const apiPort = process.env.TEXT_RENDER_API_PORT ?? "8044",
    webPort = process.env.TEXT_RENDER_WEB_PORT ?? "5194";
  const api = `http://127.0.0.1:${apiPort}`,
    base = `http://127.0.0.1:${webPort}`;
  let server,
    web,
    browser,
    logs = "";
  function run(command, args, env = {}) {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (logs += d));
    child.stderr.on("data", (d) => (logs += d));
    return child;
  }
  async function until(check) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try {
        if (await check()) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("Isolated server did not start: " + logs.slice(-1500));
  }
  async function stop(child) {
    await stopOwned(child);
  }
  function ffmpeg(args) {
    return execFileSync(executable("ffmpeg"), ["-v", "error", "-y", ...args], {
      maxBuffer: 30 * 1024 * 1024,
    });
  }
  try {
    server = run(
      pythonExecutable(),
      ["tests/browser/creation_server.py", "--port", apiPort, "--root", root],
      { PYTHONPATH: sourcePythonPath() },
    );
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    web = run(
      "node",
      [
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        webPort,
        "--strictPort",
      ],
      { OPENDIRECTOR_API_URL: api },
    );
    await until(async () => (await fetch(base)).ok);
    browser = await launchBrowser();
    const page = await browser.newPage({ locale: "en-US" });
    // Extended lane: dismiss the welcome even though this page stays on a fixture document.
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    page.setDefaultTimeout(180000);
    await page.route(base + "/text-render-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Text rendering fixture</title>",
      }),
    );
    await page.goto(base + "/text-render-fixture", {
      waitUntil: "domcontentloaded",
    });
    const result = await page.evaluate(async () => {
      const { prepareTimelineFonts, drawTimelineText } =
        await import("/src/features/timeline/timelineTextRenderer.ts");
      const { renderTimelineMp4 } = await import("/src/features/timeline/timelineRender.ts");
      const { layoutTimelineText } =
        await import("/src/features/timeline/timelineTextLayout.ts");
      const canvas = document.createElement("canvas");
      canvas.width = 640;
      canvas.height = 360;
      const ctx = canvas.getContext("2d");
      const image = document.createElement("canvas");
      image.width = 64;
      image.height = 36;
      const imageCtx = image.getContext("2d");
      imageCtx.fillStyle = "#142850";
      imageCtx.fillRect(0, 0, 64, 36);
      const wav = new ArrayBuffer(44 + 48000 * 5 * 2),
        v = new DataView(wav);
      const str = (offset, text) =>
        [...text].forEach((c, i) => v.setUint8(offset + i, c.charCodeAt(0)));
      str(0, "RIFF");
      v.setUint32(4, wav.byteLength - 8, true);
      str(8, "WAVEfmt ");
      v.setUint32(16, 16, true);
      v.setUint16(20, 1, true);
      v.setUint16(22, 1, true);
      v.setUint32(24, 48000, true);
      v.setUint32(28, 96000, true);
      v.setUint16(32, 2, true);
      v.setUint16(34, 16, true);
      str(36, "data");
      v.setUint32(40, wav.byteLength - 44, true);
      for (let i = 0; i < 48000 * 5; i++)
        v.setInt16(
          44 + i * 2,
          Math.round(Math.sin((2 * Math.PI * 440 * i) / 48000) * 10000),
          true,
        );
      const audioUrl = URL.createObjectURL(
        new Blob([wav], { type: "audio/wav" }),
      );
      const font = {
        id: "noto",
        title: "Noto",
        src: "/fonts/NotoSansCJKsc-Regular.otf",
        mimeType: "font/otf",
      };
      const text = (id, start, end, content, color, y = 0.2) => ({
        id,
        start,
        end,
        text: content,
        x: 0.1,
        y,
        maxWidth: 0.6,
        fontId: "noto",
        style: {
          fontSize: 32,
          color: "#ffffff",
          align: "left",
          lineHeight: 1.2,
          background: { color, opacity: 1, padding: 4 },
          stroke: { color: "#000000", width: 1 },
        },
      });
      const timeline = {
        width: 640,
        height: 360,
        fps: 24,
        fonts: [font],
        overlays: [
          text(
            "base",
            1,
            3,
            "中文标题中文标题中文标题中文标题\nHello world",
            "#c03030",
          ),
          text("top", 2, 3, "上层", "#208040"),
          text("tail", 3, 4, "片尾文字", "#303090", 0.6),
        ],
        tracks: [
          {
            id: "v",
            kind: "visual",
            title: "visual",
            muted: false,
            clips: [
              {
                id: "i",
                resource: {
                  id: "r",
                  kind: "image",
                  title: "image",
                  src: image.toDataURL(),
                },
                inPoint: 0,
                outPoint: 1,
                speed: 1,
                volume: 1,
                muted: false,
              },
            ],
          },
          {
            id: "a",
            kind: "audio",
            title: "audio",
            muted: false,
            clips: [
              {
                id: "s",
                resource: {
                  id: "s",
                  kind: "audio",
                  title: "tone",
                  src: audioUrl,
                  durationSeconds: 5,
                },
                start: 0,
                inPoint: 0,
                outPoint: 4.125,
                speed: 1,
                volume: 0.5,
                muted: false,
              },
            ],
          },
        ],
      };
      const before = document.fonts.size;
      const fonts = await prepareTimelineFonts(
        timeline,
        new AbortController().signal,
      );
      const other = await prepareTimelineFonts(
        timeline,
        new AbortController().signal,
      );
      const firstFamily = fonts.family("noto");
      other.dispose();
      if (!document.fonts.check(`32px "${firstFamily}"`))
        throw Error("Disposing another consumer removed active font");
      const frames = [23, 24, 47, 48, 71, 72, 95, 96],
        expected = {};
      for (const frame of frames) {
        ctx.fillStyle = frame < 24 ? "#142850" : "#000000";
        ctx.fillRect(0, 0, 640, 360);
        drawTimelineText(ctx, timeline, frame, fonts);
        expected[frame] = canvas.toDataURL("image/png").split(",")[1];
      }
      const originalMeasure = ctx.measureText.bind(ctx);
      let measurements = 0;
      ctx.measureText = (value) => {
        measurements++;
        return originalMeasure(value);
      };
      drawTimelineText(
        ctx,
        {
          ...timeline,
          overlays: timeline.overlays.map((o) => ({ ...o, end: o.end + 0.01 })),
        },
        47,
        fonts,
      );
      if (measurements !== 0)
        throw Error("Playhead/time-only changes repeated unchanged text layout");
      ctx.measureText = originalMeasure;

      const RefreshRuntime = (await import("/@react-refresh")).default;
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
      const React = (await import("/node_modules/.vite/deps/react.js")).default;
      const { createRoot } = (
        await import("/node_modules/.vite/deps/react-dom_client.js")
      ).default;
      const { TimelineTextPreview } =
        await import("/src/features/timeline/TimelineTextPreview.tsx");
      const host = document.createElement("div");
      document.body.append(host);
      const reactRoot = createRoot(host),
        previewErrors = [];
      const waitFor = async (predicate) => {
        for (let i = 0; i < 300; i++) {
          if (predicate()) return;
          await new Promise((r) => setTimeout(r, 10));
        }
        throw Error("Preview did not settle");
      };
      const mount = (value, position) =>
        reactRoot.render(
          React.createElement(TimelineTextPreview, {
            timeline: value,
            position,
            onError: (error) => previewErrors.push(error.message),
          }),
        );
      // Archive/clipboard fonts are supported inline resources. Reading/serializing
      // their large src again on each playhead render is an observable hot-path bug.
      const inlineBlob = await (await fetch(font.src)).blob();
      const inlineSource = await new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(reader.result);
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(inlineBlob);
      });
      if (inlineSource.length < 16000000)
        throw Error("Expected a representative large inline CJK font");
      let inlineSourceReads = 0;
      const inlineFont = { ...font };
      Object.defineProperty(inlineFont, "src", {
        enumerable: true,
        get() {
          inlineSourceReads++;
          return inlineSource;
        },
      });
      const inlineTimeline = { ...timeline, fonts: [inlineFont] };
      mount(inlineTimeline, 1);
      await waitFor(
        () =>
          host
            .querySelector("canvas")
            ?.getContext("2d")
            .getImageData(65, 73, 1, 1).data[3] > 0,
      );
      inlineSourceReads = 0;
      for (const position of [4, 1, 4, 1]) {
        mount(inlineTimeline, position);
        await waitFor(() => {
          const alpha = host
            .querySelector("canvas")
            .getContext("2d")
            .getImageData(65, 73, 1, 1).data[3];
          return position === 4 ? alpha === 0 : alpha > 0;
        });
      }
      if (inlineSourceReads !== 0)
        throw Error(
          `Position-only React preview updates reread/serialized large inline font src ${inlineSourceReads} times`,
        );
      const positionOnlyFontSourceReads = inlineSourceReads;
      const previewCanvas = host.querySelector("canvas");
      if (previewCanvas.width !== 640 || previewCanvas.height !== 360)
        throw Error("Preview did not use native output resolution");
      ctx.fillStyle = "#000000";
      ctx.fillRect(0, 0, 640, 360);
      ctx.drawImage(previewCanvas, 0, 0);
      const reference = new Image();
      reference.src = "data:image/png;base64," + expected[24];
      await reference.decode();
      const previewPixels = ctx.getImageData(0, 0, 640, 360).data;
      ctx.drawImage(reference, 0, 0);
      const exportPixels = ctx.getImageData(0, 0, 640, 360).data;
      let previewDifference = 0;
      for (let i = 0; i < previewPixels.length; i++)
        previewDifference += Math.abs(previewPixels[i] - exportPixels[i]);
      if (previewDifference / previewPixels.length > 0.1)
        throw Error(
          "React preview differs from export drawing path: " +
            previewDifference / previewPixels.length,
        );
      mount(inlineTimeline, 4);
      await waitFor(
        () =>
          host.querySelector("canvas").getContext("2d").getImageData(65, 73, 1, 1)
            .data[3] === 0,
      );
      // A same-ID resource replacement must invalidate the compact token too.
      mount(timeline, 1);
      await waitFor(
        () =>
          host.querySelector("canvas").getContext("2d").getImageData(65, 73, 1, 1)
            .data[3] > 0,
      );
      mount(timeline, 4);
      await waitFor(
        () =>
          host.querySelector("canvas").getContext("2d").getImageData(65, 73, 1, 1)
            .data[3] === 0,
      );
      mount(
        {
          ...timeline,
          fonts: [{ ...font, id: "noto2" }],
          overlays: timeline.overlays.map((o) => ({ ...o, fontId: "noto2" })),
        },
        1,
      );
      await waitFor(
        () =>
          host.querySelector("canvas").getContext("2d").getImageData(65, 73, 1, 1)
            .data[3] > 0,
      );
      reactRoot.unmount();
      host.remove();
      if (previewErrors.length)
        throw Error(
          "Preview font replacement raised stale-session error: " +
            previewErrors.join(";"),
        );
      ctx.font = `32px "${firstFamily}"`;
      const layout = layoutTimelineText(
        timeline.overlays[0],
        timeline,
        (s) => ctx.measureText(s).width,
      );
      if (
        layout.lines.map((l) => l.text).join("|") !==
        "中文标题中文标题中文标题|中文标题|Hello world"
      )
        throw Error("Unexpected real font line layout");
      const blob = await renderTimelineMp4(
        timeline,
        new AbortController().signal,
        () => {},
      );
      const pure = await renderTimelineMp4(
        { ...timeline, tracks: [{ ...timeline.tracks[0], clips: [] }] },
        new AbortController().signal,
        () => {},
      );
      let failed = false;
      try {
        await prepareTimelineFonts(
          { ...timeline, fonts: [{ ...font, src: "data:font/otf;base64,YmFk" }] },
          new AbortController().signal,
        );
      } catch {
        failed = true;
      }
      if (!failed) throw Error("Invalid font silently fell back");
      const loadingController = new AbortController();
      const loading = prepareTimelineFonts(timeline, loadingController.signal);
      loadingController.abort();
      let loadCancelled = false;
      try {
        await loading;
      } catch (error) {
        loadCancelled = error.name === "AbortError";
      }
      if (!loadCancelled)
        throw Error("In-flight font load did not honor cancellation");
      let missingRejected = false;
      try {
        await prepareTimelineFonts(
          { ...timeline, fonts: [{ ...font, src: undefined }] },
          new AbortController().signal,
        );
      } catch {
        missingRejected = true;
      }
      if (!missingRejected) throw Error("Missing font source silently fell back");
      const controller = new AbortController();
      controller.abort();
      let cancelled = false;
      try {
        await renderTimelineMp4(timeline, controller.signal, () => {});
      } catch (e) {
        cancelled = e.name === "AbortError";
      }
      const exportController = new AbortController();
      let interrupted = false;
      try {
        await renderTimelineMp4(timeline, exportController.signal, (fraction) => {
          if (fraction > 0) exportController.abort();
        });
      } catch (error) {
        interrupted = error.name === "AbortError";
      }
      if (!interrupted) throw Error("Mid-encode cancellation did not reject");
      fonts.dispose();
      if (document.fonts.size !== before)
        throw Error("FontFace leak after repeated render/dispose");
      URL.revokeObjectURL(audioUrl);
      const bytes = async (b) => {
        let s = "";
        for (const x of new Uint8Array(await b.arrayBuffer()))
          s += String.fromCharCode(x);
        return btoa(s);
      };
      return {
        mp4: await bytes(blob),
        pure: await bytes(pure),
        expected,
        failed,
        cancelled,
        inlineFontBytes: inlineBlob.size,
        inlineSourceChars: inlineSource.length,
        positionOnlyFontSourceReads,
        browser: navigator.userAgent,
      };
    });
    assert.equal(result.failed, true);
    assert.equal(result.cancelled, true);
    const mp4 = join(evidence, "text.mp4"),
      pure = join(evidence, "pure-text.mp4");
    await writeFile(mp4, Buffer.from(result.mp4, "base64"));
    await writeFile(pure, Buffer.from(result.pure, "base64"));
    const probe = JSON.parse(
      execFileSync(executable("ffprobe"), [
        "-v",
        "error",
        "-show_streams",
        "-of",
        "json",
        mp4,
      ]),
    );
    assert.ok(
      probe.streams.some((s) => s.codec_type === "audio"),
      "Audio must survive text rendering",
    );
    const audioPcm = ffmpeg([
      "-i",
      mp4,
      "-vn",
      "-ac",
      "1",
      "-ar",
      "48000",
      "-f",
      "s16le",
      "pipe:1",
    ]);
    let audioPower = 0;
    for (let i = 0; i < audioPcm.length; i += 2)
      audioPower += audioPcm.readInt16LE(i) ** 2;
    const audioRms = Math.sqrt(audioPower / (audioPcm.length / 2));
    assert.ok(
      audioRms > 2000 && audioRms < 4500,
      `Mixed audio unexpectedly silent or wrong volume: ${audioRms}`,
    );
    const comparisons = [];
    for (const frame of [23, 24, 47, 48, 71, 72, 95, 96]) {
      const png = join(evidence, `preview-${frame}.png`);
      await writeFile(png, Buffer.from(result.expected[frame], "base64"));
      const actual = ffmpeg([
        "-i",
        mp4,
        "-vf",
        `select=eq(n\\,${frame})`,
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      const expected = ffmpeg([
        "-i",
        png,
        "-frames:v",
        "1",
        "-pix_fmt",
        "rgb24",
        "-f",
        "rawvideo",
        "pipe:1",
      ]);
      assert.equal(actual.length, 640 * 360 * 3);
      ffmpeg([
        "-i",
        mp4,
        "-vf",
        `select=eq(n\\,${frame})`,
        "-frames:v",
        "1",
        join(evidence, `decoded-${frame}.png`),
      ]);
      // Compare full-resolution title ROI. A single average pixel cannot pass this.
      let difference = 0,
        count = 0,
        whiteActual = [],
        whiteExpected = [];
      for (let y = 60; y < 300; y++)
        for (let x = 50; x < 470; x++) {
          const i = (y * 640 + x) * 3;
          for (let c = 0; c < 3; c++) {
            difference += Math.abs(actual[i + c] - expected[i + c]);
            count++;
          }
          if (actual[i] > 210 && actual[i + 1] > 210 && actual[i + 2] > 210)
            whiteActual.push([x, y]);
          if (expected[i] > 210 && expected[i + 1] > 210 && expected[i + 2] > 210)
            whiteExpected.push([x, y]);
        }
      const layerSample =
        frame === 23
          ? [64, 70, [20, 40, 80]]
          : [24, 47].includes(frame)
            ? [64, 70, [192, 48, 48]]
            : [48, 71].includes(frame)
              ? [64, 70, [32, 128, 64]]
              : [72, 95].includes(frame)
                ? [64, 214, [48, 48, 144]]
                : [64, 70, [0, 0, 0]];
      const pixelOffset = (layerSample[1] * 640 + layerSample[0]) * 3;
      assert.ok(
        layerSample[2].every(
          (value, channel) => Math.abs(actual[pixelOffset + channel] - value) < 8,
        ),
        `frame ${frame} wrong absolute background/layer color`,
      );
      const mae = difference / count;
      assert.ok(mae < 5, `frame ${frame} ROI error ${mae}`);
      const bounds = (points) => [
        Math.min(...points.map((p) => p[0])),
        Math.min(...points.map((p) => p[1])),
        Math.max(...points.map((p) => p[0])),
        Math.max(...points.map((p) => p[1])),
      ];
      if ([24, 47, 48, 71, 72, 95].includes(frame)) {
        assert.ok(whiteActual.length > 150, `Missing glyphs on frame ${frame}`);
        const a = bounds(whiteActual),
          e = bounds(whiteExpected);
        assert.ok(
          a.every((v, i) => Math.abs(v - e[i]) <= 1),
          `frame ${frame} glyph position ${a} vs ${e}`,
        );
      } else
        assert.equal(
          whiteActual.length,
          0,
          `Unexpected text at exclusive boundary ${frame}`,
        );
      comparisons.push({ frame, mae, glyphPixels: whiteActual.length });
    }
    const tail = ffmpeg([
      "-i",
      pure,
      "-vf",
      "select=eq(n\\,72)",
      "-frames:v",
      "1",
      "-pix_fmt",
      "rgb24",
      "-f",
      "rawvideo",
      "pipe:1",
    ]);
    assert.ok(
      [...tail].filter((v) => v > 200).length > 300,
      "Pure text MP4 must contain actual glyphs",
    );
    const regression = run(process.execPath, ["tests/browser/timeline/mp4_export.mjs"], {
      CREATION_WEB_URL: base,
    });
    const [regressionExit] = await once(regression, "exit");
    assert.equal(
      regressionExit,
      0,
      "Existing native MP4/audio regression failed: " + logs.slice(-2000),
    );
    const report = {
      passed: true,
      evidence,
      browser: result.browser,
      comparisons,
      audio: true,
      audioRms,
      preview: true,
      inlineFontBytes: result.inlineFontBytes,
      inlineSourceChars: result.inlineSourceChars,
      positionOnlyFontSourceReads: result.positionOnlyFontSourceReads,
      layoutCache: true,
      pureText: true,
    };
    await writeFile(
      join(evidence, "report.json"),
      JSON.stringify(report, null, 2),
    );
    console.log(JSON.stringify(report));
  } catch (error) {
    console.error(String(error));
    console.error(logs.slice(-2000));
    throw error;
  } finally {
    await browser?.close();
    await stop(web);
    await stop(server);
  }
});

test("timeline_text_coverage", async () => {
  /** Actual draft coverage, Inspector measurement, and independent font consumers. */

  const root = await mkdtemp(
    join(tmpdir(), "opendirector-creation-text-coverage-"),
  );
  const evidence =
    process.env.TIMELINE_TEXT_EVIDENCE ??
    (await mkdtemp(join(tmpdir(), "opendirector-text-coverage-evidence-")));
  await mkdir(evidence, { recursive: true });
  const apiPort = process.env.TEXT_COVERAGE_API_PORT ?? "8060",
    webPort = process.env.TEXT_COVERAGE_WEB_PORT ?? "5210";
  const api = `http://127.0.0.1:${apiPort}`,
    base = `http://127.0.0.1:${webPort}`;
  let server,
    web,
    browser,
    logs = "";
  function run(command, args, env = {}) {
    const child = spawn(command, args, {
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (d) => (logs += d));
    child.stderr.on("data", (d) => (logs += d));
    return child;
  }
  async function until(check) {
    const end = Date.now() + 30000;
    while (Date.now() < end) {
      try {
        if (await check()) return;
      } catch {}
      await new Promise((r) => setTimeout(r, 100));
    }
    throw Error("Isolated server did not start: " + logs.slice(-1500));
  }
  async function stop(child) {
    await stopOwned(child);
  }
  try {
    server = run(
      pythonExecutable(),
      ["tests/browser/creation_server.py", "--port", apiPort, "--root", root],
      { PYTHONPATH: sourcePythonPath() },
    );
    await until(
      async () =>
        (
          await fetch(api + "/api/creation-test-health", {
            headers: { "X-OpenDirector-Request": "1" },
          })
        ).ok,
    );
    web = run(
      "node",
      [
        "node_modules/vite/bin/vite.js",
        "--host",
        "127.0.0.1",
        "--port",
        webPort,
        "--strictPort",
      ],
      { OPENDIRECTOR_API_URL: api },
    );
    await until(async () => (await fetch(base)).ok);
    browser = await launchBrowser();
    const page = await browser.newPage();
    // Extended lane: dismiss the welcome even though this page stays on a fixture document.
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    page.setDefaultTimeout(180000);
    await page.route(base + "/text-render-fixture", (route) =>
      route.fulfill({
        contentType: "text/html",
        body: "<!doctype html><title>Text rendering fixture</title>",
      }),
    );
    await page.goto(base + "/text-render-fixture", {
      waitUntil: "domcontentloaded",
    });
    const latin = execFileSync(
      pythonExecutable(),
      [
        "-c",
        `
import base64, runpy, tempfile
from pathlib import Path
m = runpy.run_path('tests/python/timeline/test_timeline_fonts.py')
with tempfile.TemporaryDirectory() as d:
 print(base64.b64encode(m['tiny_font'](Path(d) / 'latin.ttf', characters='A ').read_bytes()).decode())
`,
      ],
      {
        env: {
          ...process.env,
          PYTHONPATH: sourcePythonPath("tests", "tests/support", "tests/python/creation", "tests/python/timeline"),
        },
      },
    )
      .toString()
      .trim();
    const result = await page.evaluate(async (latin) => {
      const RefreshRuntime = (await import("/@react-refresh")).default;
      RefreshRuntime.injectIntoGlobalHook(window);
      window.$RefreshReg$ = () => {};
      window.$RefreshSig$ = () => (type) => type;
      window.__vite_plugin_react_preamble_installed__ = true;
      const React = (await import("/node_modules/.vite/deps/react.js")).default;
      const { createRoot } = (
        await import("/node_modules/.vite/deps/react-dom_client.js")
      ).default;
      const { TimelineTextPreview } =
        await import("/src/features/timeline/TimelineTextPreview.tsx");
      const { TimelineTextInspector } =
        await import("/src/features/timeline/TimelineTextInspector.tsx");
      const { I18nProvider } = await import("/src/i18n/I18nProvider.tsx");
      const { setActiveLocale } = await import("/src/i18n/messages.ts");
      const { updateTimelineText } = await import("/src/features/timeline/timelineText.ts");
      const delay = () => new Promise((r) => setTimeout(r, 30));
      const settle = async (predicate) => {
        for (let n = 0; n < 200; n++) {
          if (predicate()) return;
          await delay();
        }
      };
      const findings = [];
      const fonts = [
        {
          id: "noto",
          title: "Noto",
          src: "/fonts/NotoSansCJKsc-Regular.otf",
          mimeType: "font/otf",
          missing: "😀",
          language: "en-US",
        },
        {
          id: "latin",
          title: "New custom font",
          src: "data:font/ttf;base64," + latin,
          mimeType: "font/ttf",
          missing: "中文",
          language: "zh-CN",
        },
      ];
      for (const font of fonts) {
        localStorage.setItem("opendirector.locale.v1", font.language);
        setActiveLocale(font.language);
        const host = document.createElement("div");
        document.body.append(host);
        const reactRoot = createRoot(host),
          errors = [];
        const timeline = {
          width: 640,
          height: 360,
          fps: 24,
          tracks: [
            { id: "v", kind: "visual", title: "", muted: false, clips: [] },
          ],
          fonts: [font],
          overlays: [
            {
              id: "cue",
              text: "A",
              start: 0,
              end: 3,
              x: 0.1,
              y: 0.2,
              maxWidth: 0.8,
              fontId: font.id,
              style: {
                fontSize: 64,
                color: "#ffffff",
                align: "left",
                lineHeight: 1.2,
              },
            },
          ],
        };
        const render = (value) =>
          reactRoot.render(
            React.createElement(TimelineTextPreview, {
              timeline: value,
              position: 1,
              onError: (e) => errors.push(e.message),
            }),
          );
        const pixels = () => {
          const c = host.querySelector("canvas");
          if (!c) return 0;
          const p = c.getContext("2d").getImageData(0, 0, 640, 360).data;
          let count = 0;
          for (let i = 3; i < p.length; i += 4) if (p[i]) count++;
          return count;
        };
        render(timeline);
        await settle(() => pixels() > 0);
        const loaded = pixels() > 0,
          faces = document.fonts.size;
        const edited = updateTimelineText(timeline, "cue", {
          text: font.missing,
        });
        render(edited);
        await settle(() => errors.length > 0);
        await delay();
        const missingPixels = pixels(),
          diagnostic = errors.at(-1) ?? "";
        const retained = edited.overlays[0].text === font.missing;
        const sameSession = document.fonts.size === faces;
        render(timeline);
        await settle(() => pixels() > 0);
        const recovered = pixels() > 0;
        findings.push({
          font: font.id,
          loaded,
          missingPixels,
          diagnostic,
          retained,
          sameSession,
          recovered,
        });
        reactRoot.unmount();
        host.remove();
        // Inspector measures drafts independently of the preview; no Canvas fallback
        // is allowed even when the user has not blurred the textarea yet.
        const inspector = document.createElement("div");
        document.body.append(inspector);
        const inspectorRoot = createRoot(inspector),
          inspectorErrors = [];
        let badMeasurements = 0;
        const measure = CanvasRenderingContext2D.prototype.measureText;
        CanvasRenderingContext2D.prototype.measureText = function (text) {
          if ([...font.missing].some((char) => text.includes(char)))
            badMeasurements++;
          return measure.call(this, text);
        };
        const validity = [];
        const props = {
          timeline,
          overlay: timeline.overlays[0],
          onChange: () => {},
          onDelete: () => {},
          onReorder: () => {},
          onDraftChange: () => {},
          onValidityChange: (valid) => validity.push(valid),
          onError: (e) => inspectorErrors.push(e.message),
        };
        inspectorRoot.render(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(TimelineTextInspector, props),
          ),
        );
        await settle(
          () => inspector.querySelector("textarea") && document.fonts.size > 0,
        );
        await new Promise((r) => setTimeout(r, 300));
        // Replacing an overlay with the same font session must revalidate too.
        inspectorRoot.render(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(TimelineTextInspector, {
              ...props,
              timeline: edited,
              overlay: edited.overlays[0],
            }),
          ),
        );
        await settle(() => inspectorErrors.length > 0);
        await delay();
        findings.at(-1).inspector = {
          badMeasurements,
          diagnostic: inspectorErrors.at(-1) ?? "",
          retained: inspector.querySelector("textarea")?.value === font.missing,
        };
        // Recover, then type an invalid uncommitted body without onChange/blur.
        inspectorRoot.render(
          React.createElement(
            I18nProvider,
            null,
            React.createElement(TimelineTextInspector, {
              ...props,
              timeline: {
                ...timeline,
                fonts: timeline.fonts.map((f) => ({ ...f })),
              },
            }),
          ),
        );
        await settle(
          () =>
            inspector.querySelector("textarea")?.value === "A" &&
            validity.at(-1) === true,
        );
        const textarea = inspector.querySelector("textarea");
        const editBody = (value) => {
          Object.getOwnPropertyDescriptor(
            HTMLTextAreaElement.prototype,
            "value",
          ).set.call(textarea, value);
          textarea.dispatchEvent(new Event("input", { bubbles: true }));
        };
        const errorCount = inspectorErrors.length;
        editBody(font.missing);
        await settle(
          () => inspectorErrors.length > errorCount && validity.at(-1) === false,
        );
        findings.at(-1).inspector.uncommittedRejected =
          inspectorErrors.length > errorCount &&
          validity.at(-1) === false &&
          textarea.value === font.missing;
        editBody("A");
        await settle(() => validity.at(-1) === true);
        findings.at(-1).inspector.recovered = validity.at(-1) === true;
        findings.at(-1).inspector.badMeasurements = badMeasurements;
        inspectorRoot.unmount();
        inspector.remove();
        CanvasRenderingContext2D.prototype.measureText = measure;
      }
      return findings;
    }, latin);
    // A fresh page has a fresh immutable coverage cache. Keep the real endpoint,
    // delay only delivery to exercise two overlapping consumers and cancellation.
    const consumers = await browser.newPage();
    await consumers.route(base + "/coverage-consumers", (r) =>
      r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await consumers.goto(base + "/coverage-consumers");
    let inspections = 0;
    await consumers.route("**/api/creation/fonts/inspect", async (route) => {
      inspections++;
      const response = await route.fetch();
      await new Promise((r) => setTimeout(r, 400));
      await route.fulfill({ response });
    });
    const cancellation = await consumers.evaluate(async (latin) => {
      const { prepareTimelineFonts } =
        await import("/src/features/timeline/timelineTextRenderer.ts");
      const t = {
        fonts: [
          {
            id: "f",
            title: "Fixture",
            mimeType: "font/ttf",
            src: "data:font/ttf;base64," + latin,
          },
        ],
        overlays: [{ fontId: "f" }],
      };
      const first = new AbortController(),
        second = new AbortController();
      const a = prepareTimelineFonts(t, first.signal),
        b = prepareTimelineFonts(t, second.signal);
      setTimeout(() => first.abort(), 150);
      const values = await Promise.allSettled([a, b]);
      let valid = false;
      if (values[1].status === "fulfilled") {
        values[1].value.assertText("f", "A\n\t");
        valid = true;
        values[1].value.dispose();
      }
      if (values[0].status === "fulfilled") values[0].value.dispose();
      return {
        first: values[0].status,
        second: values[1].status,
        valid,
        faces: document.fonts.size,
      };
    }, latin);
    assert.deepEqual(cancellation, {
      first: "rejected",
      second: "fulfilled",
      valid: true,
      faces: 0,
    });
    assert.equal(
      inspections,
      1,
      "Consumers must share coverage without sharing cancellation",
    );
    await consumers.close();
    const retry = await browser.newPage();
    await retry.route(base + "/coverage-retry", (r) =>
      r.fulfill({ contentType: "text/html", body: "<!doctype html>" }),
    );
    await retry.goto(base + "/coverage-retry");
    let attempts = 0;
    await retry.route("**/api/creation/fonts/inspect", async (route) => {
      attempts++;
      const response = await route.fetch();
      if (attempts === 1) {
        const data = await response.json();
        data.fingerprint = "sha256:" + "0".repeat(64);
        await route.fulfill({ json: data });
      } else await route.fulfill({ response });
    });
    const retried = await retry.evaluate(async (latin) => {
      const { prepareTimelineFonts } =
        await import("/src/features/timeline/timelineTextRenderer.ts");
      const t = {
        fonts: [
          {
            id: "f",
            title: "Fixture",
            mimeType: "font/ttf",
            src: "data:font/ttf;base64," + latin,
            coverage: "all characters",
          },
        ],
        overlays: [{ fontId: "f" }],
      };
      let rejected = false;
      try {
        const s = await prepareTimelineFonts(t, new AbortController().signal);
        s.dispose();
      } catch {
        rejected = true;
      }
      const s = await prepareTimelineFonts(t, new AbortController().signal);
      s.assertText("f", "A");
      let missingRejected = false;
      try {
        s.assertText("f", "中");
      } catch {
        missingRejected = true;
      }
      s.dispose();
      return { rejected, missingRejected, faces: document.fonts.size };
    }, latin);
    assert.deepEqual(retried, {
      rejected: true,
      missingRejected: true,
      faces: 0,
    });
    assert.equal(attempts, 2, "Failed/mismatched inspection must be retryable");
    await retry.close();
    console.log(JSON.stringify({ cancellation, inspections, retried, attempts }));
    console.log(JSON.stringify(result, null, 2));
    await writeFile(
      join(evidence, "coverage.json"),
      JSON.stringify(result, null, 2),
    );
    for (const item of result) {
      assert.equal(item.loaded, true);
      assert.equal(
        item.missingPixels,
        0,
        item.font + " silently drew fallback glyphs",
      );
      assert.match(
        item.diagnostic,
        item.font === "noto" ? /cover all text characters/ : /未覆盖全部文字字符/,
      );
      assert.equal(item.retained, true);
      assert.equal(item.sameSession, true);
      assert.equal(item.recovered, true);
      assert.equal(item.inspector.badMeasurements, 0);
      assert.match(
        item.inspector.diagnostic,
        item.font === "noto" ? /cover all text characters/ : /未覆盖全部文字字符/,
      );
      assert.equal(item.inspector.retained, true);
      assert.equal(item.inspector.uncommittedRejected, true);
      assert.equal(item.inspector.recovered, true);
    }
  } finally {
    await browser?.close();
    await stop(web);
    await stop(server);
  }
});
