import test from "node:test";
import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { readZip } from "../../../apps/web/src/features/library/zipArchive.ts";
import { launchBrowser } from "../engine.mjs";
import { addCanvasNode } from "../canvas_creation.mjs";
import { basename } from "node:path";

test("heif_import", async () => {
  /** Real HEIF bytes through the UI and project storage; generation uses the fixture provider. */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  const clipboardModifier = process.platform === "darwin" ? "Meta" : "Control";
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  async function call(path, body) {
    const response = await fetch(api + path, { headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  async function until(read, check, label) {
    const deadline = Date.now() + 30000;
    for (;;) {
      const value = await read();
      if (check(value)) return value;
      assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const health = await call("/api/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal(health.provider, "fixture");
  assert.equal((await (await fetch(base + "/api/creation-test-health", { headers })).json()).root, health.root);
  const models = [];
  for (const modelId of ["MiniMax-H3-Image", "MiniMax-H3-Image-Highspeed"])
    models.push((await call("/api/model-configs")).find(model => model.modelId === modelId) ??
      await call("/api/model-configs", { kind: "image", url: "https://api.minimax.cn/v1", modelId,
        apiKey: "fixture-only", protocol: "openai", connectionType: "api", authMode: "bearer" }));
  const heic = await readFile(new URL("../../fixtures/heif/oriented.heic", import.meta.url));
  const heif = await readFile(new URL("../../fixtures/heif/oriented.heif", import.meta.url));
  const projectId = crypto.randomUUID();
  const project = `/api/creation/projects/${projectId}`;
  await call(project + "/commands", { commandId: crypto.randomUUID(), projectId,
    type: "project.create", payload: { name: `HEIF import ${projectId.slice(0, 8)}` } });
  const targetId = crypto.randomUUID(), targetName = `HEIF paste ${targetId.slice(0, 8)}`;
  await call(`/api/creation/projects/${targetId}/commands`, { commandId: crypto.randomUUID(), projectId: targetId,
    type: "project.create", payload: { name: targetName } });
  const snapshot = () => call(project);
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await mkdir("test-results/heif", { recursive: true });
  // A reload restores the last persisted viewport, which may not include a node created
  // off-screen through the client. Fit all content the way a user would (Shift+1) and
  // wait until the target sits inside the canvas and the viewport has stopped moving.
  async function reveal(id) {
    await page.getByText(/^(Saved on this device|已保存到本机)$/).waitFor();
    const node = page.locator(`.react-flow__node[data-id="${id}"]`);
    await node.waitFor();
    for (let attempt = 1; ; attempt++) {
      await page.locator(".cw-workspace").focus();
      await page.keyboard.press("Shift+1");
      try {
        await page.waitForFunction(id => {
          const pane = document.querySelector(".react-flow")?.getBoundingClientRect();
          const target = document.querySelector(`.react-flow__node[data-id="${id}"]`)?.getBoundingClientRect();
          const transform = document.querySelector(".react-flow__viewport")?.style.transform;
          const stable = transform === window.heifRevealTransform;
          window.heifRevealTransform = transform;
          return Boolean(pane && target && stable && target.width > 0 && target.left >= pane.left &&
            target.top >= pane.top && target.right <= pane.right && target.bottom <= pane.bottom);
        }, id, { timeout: 5000 });
        return node;
      } catch (error) {
        if (attempt === 3) {
          const state = await page.evaluate(id => ({ transform: document.querySelector(".react-flow__viewport")?.style.transform,
            pane: document.querySelector(".react-flow")?.getBoundingClientRect().toJSON(),
            node: document.querySelector(`.react-flow__node[data-id="${id}"]`)?.getBoundingClientRect().toJSON() }), id);
          throw new Error(`node ${id} stayed outside the canvas after fitting: ${JSON.stringify(state)}`, { cause: error });
        }
      }
    }
  }
  try {
    await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await page.getByLabel("选择本地素材文件", { exact: true }).setInputFiles({
      name: "portrait.HEIC", mimeType: "application/octet-stream", buffer: heic });
    await until(snapshot, value => value.canvasItems.length === 1 && value.assets.length === 1, "HEIC upload");
    await page.evaluate(async encoded => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], "portrait.heif"));
      const canvas = document.createElement("canvas");
      canvas.width = canvas.height = 128;
      canvas.getContext("2d").fillRect(0, 0, 128, 128);
      for (const [suffix, type] of [["png", "image/png"], ["jpg", "image/jpeg"], ["webp", "image/webp"]]) {
        const blob = await new Promise(resolve => canvas.toBlob(resolve, type));
        transfer.items.add(new File([blob], `reference.${suffix}`, { type }));
      }
      document.querySelector(".react-flow__pane").dispatchEvent(new DragEvent("drop", {
        bubbles: true, cancelable: true, dataTransfer: transfer, clientX: 400, clientY: 650 }));
    }, heif.toString("base64"));
    const imported = await until(snapshot, value => value.canvasItems.length === 5 && value.assets.length === 5, "mixed drop");
    assert.deepEqual(imported.canvasItems.map(item => item.title),
      ["portrait.HEIC", "portrait.heif", "reference.png", "reference.jpg", "reference.webp"]);
    const orderedAssets = imported.canvasItems.map(item => imported.assets.find(asset => item.binding.objectRef.assetId === asset.id));
    const originals = imported.assets.filter(asset => /image\/hei[cf]/.test(asset.metadata.mimeType));
    assert.equal(originals.length, 2);
    for (const asset of originals) {
      assert.deepEqual([asset.metadata.width, asset.metadata.height], [192, 320]);
      const response = await fetch(api + project + `/assets/${asset.id}/content`, { headers });
      assert.deepEqual(Buffer.from(await response.arrayBuffer()), asset.metadata.mimeType === "image/heic" ? heic : heif);
    }
    for (const locale of ["zh-CN", "en-US"]) {
      await page.locator(".cw-language-toggle").getByRole("button", { name: locale === "en-US" ? "EN" : "中文", exact: true }).click();
      await page.reload();
      await page.getByText(locale === "en-US" ? "Saved on this device" : "已保存到本机", { exact: true }).waitFor();
      for (const asset of originals) {
        const node = imported.canvasItems.find(item => item.binding.objectRef?.assetId === asset.id);
        assert.ok(node, JSON.stringify(imported.canvasItems));
        const revealed = await reveal(node.id);
        const pixels = await revealed.locator("img.cw-image-preview").evaluate(async image => {
          await image.decode();
          const canvas = document.createElement("canvas");
          canvas.width = image.naturalWidth; canvas.height = image.naturalHeight;
          const ctx = canvas.getContext("2d"); ctx.drawImage(image, 0, 0);
          return { size: [canvas.width, canvas.height], red: ctx.getImageData(96, 40, 1, 1).data[0],
            blue: ctx.getImageData(96, 280, 1, 1).data[2] };
        });
        assert.deepEqual(pixels.size, [192, 320]);
        assert.ok(pixels.red > 200 && pixels.blue > 200);
      }
      // An orphaned display PNG must not become a file named *.heic.
      await page.evaluate(async projectId => {
        const { creationClient } = await import("/src/backend/creationClient.ts");
        const client = creationClient(projectId);
        window.restoreHeifSource = () => { client.assetForSource = original; };
        const original = client.assetForSource;
        client.assetForSource = () => undefined;
      }, projectId);
      const unexpectedDownloads = [];
      const onDownload = download => unexpectedDownloads.push(download);
      page.on("download", onDownload);
      try {
        await page.locator(`.react-flow__node[data-id="${imported.canvasItems[0].id}"]`).click({ button: "right" });
        await page.getByRole("menuitem", { name: locale === "en-US" ? "Download asset" : "下载素材", exact: true }).click();
        await page.getByText(locale === "en-US" ? /Could not read the canvas media/ : /无法读取画布素材/).waitFor();
        assert.equal(unexpectedDownloads.length, 0);
      } finally {
        page.off("download", onDownload);
        await page.evaluate(() => { window.restoreHeifSource(); delete window.restoreHeifSource; });
      }
      await page.getByLabel(locale === "en-US" ? "Choose local asset files" : "选择本地素材文件", { exact: true }).setInputFiles({
        name: "corrupt.heic", mimeType: "image/heic", buffer: heic.subarray(0, 100) });
      await page.getByText(locale === "en-US" ? /image could not be decoded/ : /无法读取图片/).waitFor();
      const tooLarge = await page.evaluate(() => {
        const canvas = document.createElement("canvas");
        canvas.width = 5001; canvas.height = 5000;
        return canvas.toDataURL("image/png").split(",")[1];
      });
      await page.getByLabel(locale === "en-US" ? "Choose local asset files" : "选择本地素材文件", { exact: true }).setInputFiles({
        name: "too-large.heif", mimeType: "image/heif", buffer: Buffer.from(tooLarge, "base64") });
      await page.getByText(locale === "en-US" ? /25 million pixels/ : /2500 万/).waitFor();
      assert.equal((await snapshot()).assets.length, 5);
      await page.screenshot({ path: `test-results/heif/${locale}.png`, fullPage: true });
    }
    const originalNode = imported.canvasItems[0];
    await page.locator(`.react-flow__node[data-id="${originalNode.id}"]`).click({ button: "right" });
    const originalDownload = page.waitForEvent("download");
    await page.getByRole("menuitem", { name: "Download asset", exact: true }).click();
    assert.deepEqual(await readFile(await (await originalDownload).path()), heic);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Export canvas", exact: true }).click();
    const archiveFile = await (await download).path();
    const archive = await readZip(await readFile(archiveFile));
    for (const [suffix, bytes] of [["HEIC", heic], ["heif", heif]]) {
      const entry = [...archive].find(([path]) => path.endsWith(`.${suffix}`));
      assert.ok(entry, JSON.stringify([...archive.keys()]));
      assert.deepEqual(Buffer.from(entry[1]), bytes);
    }
    for (const model of models) {
      const created = await page.evaluate(async ({ projectId, model, sources }) => {
        const { creationClient } = await import("/src/backend/creationClient.ts");
        const client = creationClient(projectId);
        await client.refresh();
        const specId = crypto.randomUUID(), itemId = crypto.randomUUID();
        const receipt = await client.command("canvas.createGeneration", {
          spec: { id: specId, projectId, kind: "image", purpose: "generation", modelConfigId: model.id,
            prompt: "Combine references in order", parameters: { size: "auto" } },
          item: { id: itemId, projectId, kind: "image", title: model.modelId,
            position: { x: 500, y: 1000 }, binding: { role: "generation", objectRef: { id: specId } } },
          references: sources.map((asset, order) => ({ id: crypto.randomUUID(), projectId, targetSpecId: specId,
            binding: "pinned", order, source: { assetId: asset.id, revision: asset.revision, fingerprint: asset.fingerprint, kind: "image" } })),
        });
        if (receipt.status !== "applied") throw Error(JSON.stringify(receipt));
        return { itemId, specId };
      }, { projectId, model, sources: orderedAssets });
      await page.reload();
      await (await reveal(created.itemId)).click();
      await page.getByRole("button", { name: "Generate", exact: true }).click();
      const completed = await until(snapshot, value => value.jobs.some(job => job.inputSnapshot.spec.id === created.specId && job.status === "succeeded"), "image edit");
      const job = completed.jobs.find(job => job.inputSnapshot.spec.id === created.specId);
      assert.equal(job.adopted, true);
      assert.deepEqual(job.inputSnapshot.references.map(reference => reference.asset.assetId), orderedAssets.map(asset => asset.id));
    }
    const freshCopy = await page.evaluate(async ({ projectId, assetId }) => {
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const { CreationProjection } = await import("/src/backend/creationProjection.ts");
      const client = creationClient(projectId);
      await client.refresh();
      const copied = await new CreationProjection(client).importResource({
        kind: "image", title: "Copied output.heic", src: await client.mediaUrl(assetId), fresh: true,
        identity: "publication:heif-fixture" });
      return client.snapshot.assets.find(asset => asset.id === copied.assetId);
    }, { projectId, assetId: originalNode.binding.objectRef.assetId });
    assert.notEqual(freshCopy.id, originalNode.binding.objectRef.assetId);
    assert.equal(freshCopy.metadata.mimeType, "image/heic");
    const freshBytes = await fetch(api + project + `/assets/${freshCopy.id}/content`, { headers });
    assert.deepEqual(Buffer.from(await freshBytes.arrayBuffer()), heic);
    const timelineId = await page.evaluate(async ({ projectId, assets }) => {
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const client = creationClient(projectId), itemId = crypto.randomUUID(), editorId = crypto.randomUUID();
      const resources = assets.map(asset => ({ title: "Photo", asset: {
        assetId: asset.id, kind: "image", revision: asset.revision, fingerprint: asset.fingerprint } }));
      const receipt = await client.command("creation.batch", { operations: [
        { type: "editor.create", payload: { document: { id: editorId, projectId, kind: "timeline", data: {
          fps: 24, width: 640, height: 360, importedAssets: resources,
          tracks: [{ id: "visual", kind: "visual", title: "Visual", clips: resources.map((resource, index) => ({
            id: `clip-${index}`, resource, inPoint: 0, outPoint: 1 })) }] } } } },
        { type: "canvas.show", payload: { item: { id: itemId, projectId, kind: "timeline", title: "HEIF timeline",
          position: { x: 700, y: 100 }, binding: { role: "editor", objectRef: { id: editorId, kind: "timeline" } } } } },
      ] });
      if (receipt.status !== "applied") throw Error(JSON.stringify(receipt));
      return itemId;
    }, { projectId, assets: originals });
    await page.reload();
    await (await reveal(timelineId)).click({ button: "right" });
    await page.getByRole("menuitem", { name: "Open editor", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor();
    const [timelineDownload] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "XML + media ZIP", exact: true }).click(),
    ]);
    const timelineFiles = await readZip(await readFile(await timelineDownload.path()));
    for (const [suffix, bytes] of [["heic", heic], ["heif", heif]]) {
      const entry = [...timelineFiles].find(([path]) => path.endsWith(`.${suffix}`));
      assert.ok(entry);
      assert.deepEqual(Buffer.from(entry[1]), bytes);
    }
    await page.locator(".cw-timeline-dialog").getByRole("button", { name: "Close editor", exact: true }).click();
    await page.locator(".cw-timeline-dialog").waitFor({ state: "hidden" });
    await page.locator(`.react-flow__node[data-id="${originalNode.id}"]`).click();
    await page.locator(".cw-workspace").focus();
    await page.keyboard.press(`${clipboardModifier}+c`);
    await page.getByRole("button", { name: "Switch project", exact: true }).click();
    await page.getByRole("menuitemradio", { name: targetName, exact: true }).click();
    await page.locator(".cw-project-name").filter({ hasText: targetName }).waitFor();
    await page.getByText("Saved on this device", { exact: true }).waitFor();
    // A missing source forces the fallback to use bytes captured before switching.
    await page.route("**/uploads/*/copy", route => route.fulfill({ status: 404,
      contentType: "application/json", body: JSON.stringify({ detail: "Source unavailable" }) }));
    await page.locator(".cw-workspace").focus();
    await page.keyboard.press(`${clipboardModifier}+v`);
    const pasted = await until(() => call(`/api/creation/projects/${targetId}`),
      value => value.canvasItems.length === 1 && value.assets.length === 1, "HEIF cross-project paste");
    const pastedBytes = await fetch(`${api}/api/creation/projects/${targetId}/assets/${pasted.assets[0].id}/content`, { headers });
    assert.deepEqual(Buffer.from(await pastedBytes.arrayBuffer()), heic);
    const pastedNode = await reveal(pasted.canvasItems[0].id);
    const copiedImage = pastedNode.locator("img.cw-image-preview");
    assert.deepEqual(await copiedImage.evaluate(async image => {
      await image.decode(); return [image.naturalWidth, image.naturalHeight];
    }), [192, 320]);
    await page.locator('input[type="file"][accept=".canvas,application/zip"]').setInputFiles(archiveFile);
    await page.waitForFunction(() => document.querySelectorAll(".react-flow__node").length === 5);
    for (const node of imported.canvasItems.slice(0, 2)) {
      const revealed = await reveal(node.id);
      const image = revealed.locator("img.cw-image-preview");
      assert.deepEqual(await image.evaluate(async image => {
        await image.decode(); return [image.naturalWidth, image.naturalHeight];
      }), [192, 320]);
    }
    assert.deepEqual(errors, []);
    console.log(JSON.stringify({ passed: true, projectId, checks: ["upload", "mixed drop", "orientation", "reload", "bilingual rejection", "orphaned preview download rejection", "original download and archive round trip", "FCPXML original bytes", "both model submissions with fixture results", "cross-project paste fallback"] }));
  } finally {
    await browser.close();
  }
});

test("heif_upload_recovery", async () => {
  /** HEIF upload failures and save acknowledgements, including the production build. */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
  const file = process.env.HEIF_REVIEW_FILE ?? new URL("../../fixtures/heif/oriented.heic", import.meta.url);
  const name = typeof file === "string" ? basename(file) : "oriented.heic";
  const bytes = await readFile(file);
  const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };
  async function call(path, body) {
    const response = await fetch(api + path, { headers,
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}) });
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  }
  async function until(read, check, label) {
    const deadline = Date.now() + 20000;
    for (;;) {
      const value = await read();
      if (check(value)) return value;
      assert.ok(Date.now() < deadline, `${label}: ${JSON.stringify(value)}`);
      await new Promise(resolve => setTimeout(resolve, 100));
    }
  }
  const health = await call("/api/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal((await (await fetch(base + "/api/creation-test-health", { headers })).json()).root, health.root);
  const browser = await launchBrowser();
  const page = await browser.newPage({ locale: "zh-CN", viewport: { width: 1600, height: 1000 } });
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
  const errors = [];
  page.on("pageerror", error => errors.push(error.message));
  await mkdir("test-results/heif/recovery", { recursive: true });
  try {
    for (const locale of ["en-US", "zh-CN"]) {
      const en = locale === "en-US";
      const saved = en ? "Saved on this device" : "已保存到本机";
      for (const mode of ["staging-response-loss", "staging-incomplete-response", "registration-failure", "oversized-jpeg", "oversized-file", "interrupted", "upload", "drop", "node", "reference", "video-reference", "failure"]) {
        const reference = mode === "reference" || mode === "video-reference";
        const id = crypto.randomUUID(), project = `/api/creation/projects/${id}`;
        await call(project + "/commands", { commandId: crypto.randomUUID(), projectId: id,
          type: "project.create", payload: { name: `HEIF ${mode} ${locale} ${id.slice(0, 8)}` } });
        const snapshot = () => call(project);
        await page.goto(`${base}/ai-tool/ai-canvas/${id}?creation=unified`);
        await page.locator(".cw-language-toggle").getByRole("button", { name: en ? "EN" : "中文", exact: true }).click();
        await page.getByText(saved, { exact: true }).waitFor();
        const picker = page.getByLabel(en ? "Choose local asset files" : "选择本地素材文件", { exact: true });
        if (mode === "staging-response-loss" || mode === "staging-incomplete-response") {
          const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
          const file = { name: "board.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") };
          const uploads = `**${project}/uploads/*`;
          const attempts = [];
          await page.route(uploads, async route => {
            const request = route.request();
            if (request.method() !== "PUT") return route.continue();
            attempts.push(request.url());
            if (attempts.length !== 1) return route.continue();
            const staged = await route.fetch();
            assert.equal(staged.status(), 200);
            assert.equal((await staged.json()).status, "ready");
            if (mode === "staging-incomplete-response")
              await route.fulfill({ status: staged.status(), contentType: "application/json", body: "{" });
            else await route.abort("failed");
          });
          try {
            await picker.setInputFiles(file);
            await page.getByText(en ? /Imported 0 assets/ : /已导入 0 个素材/).waitFor();
            const failed = await snapshot();
            assert.equal(failed.assets.length, 0);
            assert.equal(failed.canvasItems.length, 0);
            await page.reload();
            await page.getByText(saved, { exact: true }).waitFor();
            await picker.setInputFiles(file);
            const savedUpload = await until(snapshot, value => value.canvasItems.length === 1, `${mode}: retry after reload`);
            assert.equal(savedUpload.assets.length, 1);
            assert.equal(savedUpload.canvasItems[0].binding.objectRef.assetId, savedUpload.assets[0].id);
            assert.deepEqual(attempts, [attempts[0], attempts[0]]);
          } finally {
            await page.unroute(uploads);
          }
          continue;
        }
        if (mode === "registration-failure") {
          const png = await page.evaluate(() => document.createElement("canvas").toDataURL().split(",")[1]);
          const commands = `**${project}/commands`;
          await page.route(commands, route => route.request().postDataJSON().type === "asset.import"
            ? route.abort("failed") : route.continue());
          try {
            await picker.setInputFiles({ name: "board.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") });
            const imported = en ? "Imported 1 asset" : "已导入 1 个素材";
            assert.equal(await page.locator(".cw-toast > span", { hasText: imported }).textContent(), imported);
            await page.locator(".cw-save-status", { hasText: en ? "Save failed" : "保存失败" }).waitFor();
            const stored = await snapshot();
            assert.equal(stored.assets.length, 0);
            assert.equal(stored.canvasItems.length, 0);
          } finally {
            await page.unroute(commands);
          }
          continue;
        }
        if (mode === "interrupted") {
          const png = await page.evaluate(() => {
            const read = FileReader.prototype.readAsDataURL;
            FileReader.prototype.readAsDataURL = function (blob) {
              if (blob.name !== "second.png") return read.call(this, blob);
              FileReader.prototype.readAsDataURL = read;
              window.secondReadPending = true;
            };
            return document.createElement("canvas").toDataURL().split(",")[1];
          });
          const first = { name: "first.png", mimeType: "image/png", buffer: Buffer.from(png, "base64") };
          await picker.setInputFiles([first, { ...first, name: "second.png" }]);
          await page.waitForFunction(() => window.secondReadPending);
          assert.equal((await snapshot()).assets.length, 0);
          const discarded = page.waitForResponse(r => r.request().method() === "DELETE" && r.url().includes(project + "/uploads/"));
          await picker.setInputFiles(first);
          assert.ok((await discarded).ok());
          const stored = await until(snapshot, value => value.canvasItems.length === 1, "retry interrupted batch");
          assert.equal(stored.assets.length, 1);
          assert.equal(stored.canvasItems[0].binding.objectRef.assetId, stored.assets[0].id);
          continue;
        }
        if (mode === "oversized-jpeg" || mode === "oversized-file") {
          const jpeg = await page.evaluate(() => {
            const canvas = document.createElement("canvas");
            canvas.width = 6240; canvas.height = 4160;
            return canvas.toDataURL("image/jpeg").split(",")[1];
          });
          const file = mode === "oversized-jpeg"
            ? { name: "oversized.jpg", mimeType: "image/jpeg" }
            : { name: "oversized", mimeType: "application/octet-stream" };
          let uploads = 0;
          const countUploads = request => {
            if (request.method() === "PUT" && request.url().includes(project + "/uploads/")) uploads++;
          };
          page.on("request", countUploads);
          await picker.setInputFiles({ ...file, buffer: Buffer.from(jpeg, "base64") });
          const rejection = page.getByText(en ? /25 million pixels/ : /2500 万/);
          assert.doesNotMatch(await rejection.innerText(), /saved on this device|保存在本机/i);
          assert.equal(await page.locator(".react-flow__node").count(), 0);
          await addCanvasNode(page, en ? "Video" : "视频");
          const stored = await until(snapshot, value => value.canvasItems.length === 1, "save after image rejection");
          assert.equal(stored.assets.length, 0);
          assert.equal(stored.canvasItems[0].kind, "video");
          await page.reload();
          await page.locator(`.react-flow__node[data-id="${stored.canvasItems[0].id}"]`).waitFor();
          page.off("request", countUploads);
          assert.equal(uploads, 1);
          continue;
        }
        let targetNodeId;
        let uploadStarted;
        const uploading = new Promise(resolve => { uploadStarted = resolve; });
        const onRequest = request => {
          if (request.method() === "PUT" && request.url().includes(project + "/uploads/")) uploadStarted();
        };
        page.on("request", onRequest);
        const commandRoute = async route => {
          const command = route.request().postDataJSON();
          if (command.type === "creation.batch" && command.payload.operations.some(op => op.type === "canvas.show"))
            await uploading;
          await route.continue();
        };
        const previewRoute = async route => {
          if (mode === "failure") {
            await route.fulfill({ status: 404, contentType: "application/json", body: JSON.stringify({ detail: "Preview unavailable" }) });
            return;
          }
          await until(snapshot, value => value.canvasItems.some(item => item.id === targetNodeId), "initial target node save");
          await page.getByText(saved, { exact: true }).waitFor();
          await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
          await page.unroute("**/browser-image", previewRoute);
          await route.continue();
        };
        const freshNode = mode === "node" || reference;
        try {
          if (freshNode) {
            await page.route("**/commands", commandRoute);
            await page.route("**/browser-image", previewRoute);
            const label = mode === "video-reference" ? (en ? "Video" : "视频") : (en ? "Image" : "图片");
            await addCanvasNode(page, label);
            targetNodeId = await page.locator(".react-flow__node").getAttribute("data-id");
            assert.ok(targetNodeId, "capture the original upload target identity");
          } else if (mode === "failure") await page.route("**/browser-image", previewRoute);
          const upload = { name, mimeType: "application/octet-stream", buffer: bytes };
          if (mode === "node") {
            const node = page.locator(".react-flow__node");
            await node.hover();
            const choosing = page.waitForEvent("filechooser");
            await node.getByRole("button", { name: en ? "Upload Image" : "上传图片", exact: true }).click();
            await (await choosing).setFiles(upload);
          } else if (reference) {
            await page.getByLabel(en ? "Upload node reference" : "上传节点参考", { exact: true }).setInputFiles(upload);
          } else if (mode === "drop") {
            await page.evaluate(({ encoded, name }) => {
              const transfer = new DataTransfer();
              transfer.items.add(new File([Uint8Array.from(atob(encoded), c => c.charCodeAt(0))], name));
              document.querySelector(".react-flow__pane").dispatchEvent(new DragEvent("drop", {
                bubbles: true, cancelable: true, dataTransfer: transfer, clientX: 500, clientY: 400 }));
            }, { encoded: bytes.toString("base64"), name });
          } else await page.getByLabel(en ? "Choose local asset files" : "选择本地素材文件", { exact: true }).setInputFiles(upload);

          if (mode === "failure") {
            await page.getByText(/Preview unavailable/).waitFor();
            const failed = await snapshot();
            assert.equal(failed.assets.length, 1, "the original remains available");
            assert.equal(failed.canvasItems.length, 0, "no empty generation item or false success");
            assert.equal(await page.locator(".react-flow__node").count(), 0);
          } else {
            const stored = await until(snapshot, value => reference
              ? value.references.some(ref => ref.active)
              : value.canvasItems.some(item => (!targetNodeId || item.id === targetNodeId) && item.binding.role === "material"), mode);
            assert.equal(stored.assets.length, 1);
            const asset = stored.assets[0];
            assert.equal(asset.metadata.mimeType, "image/heic");
            const original = await fetch(api + project + `/assets/${asset.id}/content`, { headers });
            assert.deepEqual(Buffer.from(await original.arrayBuffer()), bytes);
            for (const reloaded of [false, true]) {
              if (reloaded) {
                await page.reload();
                await page.getByText(saved, { exact: true }).waitFor();
                if (reference) await page.locator(".react-flow__node").click();
              }
              const image = page.locator(reference ? ".cw-chat-reference img" : "img.cw-image-preview").first();
              await image.waitFor();
              assert.deepEqual(await image.evaluate(async img => {
                await img.decode(); return [img.naturalWidth, img.naturalHeight];
              }), [asset.metadata.width, asset.metadata.height]);
            }
            if (reference) {
              const ref = stored.references.find(ref => ref.active);
              const source = stored.canvasItems.find(item => item.id === ref.source.id);
              assert.equal(source.binding.objectRef.assetId, asset.id);
            } else {
              assert.equal(stored.canvasItems.length, 1);
              const item = stored.canvasItems[0];
              if (targetNodeId) assert.equal(item.id, targetNodeId);
              assert.equal(item.binding.objectRef.assetId, asset.id);
            }
          }
          await page.screenshot({ path: `test-results/heif/recovery/${mode}-${locale}.png`, fullPage: true });
          console.log(`PASS ${mode} ${locale} ${name}`);
        } finally {
          uploadStarted();
          page.off("request", onRequest);
          await page.unroute("**/commands", commandRoute);
          await page.unroute("**/browser-image", previewRoute);
        }
      }
    }
    assert.deepEqual(errors, []);
  } finally {
    await page.unrouteAll({ behavior: "ignoreErrors" });
    await browser.close();
  }
});

test("canvas_png_alpha", async () => {
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const health = await fetch(`${base}/api/creation-test-health`, {
    headers: { "X-OpenDirector-Request": "1" },
  });
  assert.ok(health.ok && (await health.json()).isolated, "Requires an isolated creation API");
  const browser = await launchBrowser();

  try {
    const page = await browser.newPage({ locale: "en-US", viewport: { width: 1360, height: 940 }, deviceScaleFactor: 1 });
    await page.addInitScript(() => localStorage.setItem("opendirector.modelSetup.v1", "dismissed"));
    await page.route((url) => url.pathname === "/", (route) =>
      route.fulfill({ contentType: "text/html", body: "<html><body></body></html>" }));
    await page.goto(`${base}/`);
    const fixture = await page.evaluate(async () => {
      const { createDocument, createNode } = await import("/src/features/providers/model.ts");
      const { importWorkspaceDocument } = await import("/src/backend/workspace.ts");
      const { creationClient } = await import("/src/backend/creationClient.ts");
      const { releaseBackendProject } = await import("/src/backend/projects.ts");
      function picture(overlay) {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = 100;
        const context = canvas.getContext("2d");
        if (overlay) {
          context.fillStyle = "rgba(255,0,0,0.5)";
          context.fillRect(0, 20, 100, 25);
          context.fillStyle = "#fff";
          context.fillRect(0, 60, 100, 35);
        } else {
          context.fillStyle = "#00dc90";
          context.fillRect(0, 0, 100, 100);
        }
        return canvas.toDataURL("image/png");
      }
      const doc = createDocument(`PNG alpha ${crypto.randomUUID().slice(0, 8)}`);
      const image = (title, x, src) => createNode("image", { x, y: 180 }, {
        title, mediaRole: "asset", src, mimeType: "image/png", assetState: "ready",
      });
      const underlay = image("Opaque image", 150, picture(false));
      const overlay = image("Transparent PNG", 225, picture(true));
      const empty = createNode("image", { x: 690, y: 180 }, { title: "Empty image" });
      doc.nodes = [underlay, overlay, empty];
      const imported = await importWorkspaceDocument(doc);
      await creationClient(imported.id).view({ viewport: { x: 0, y: 0, zoom: 1 } });
      await releaseBackendProject();
      return { id: imported.id, underlay: underlay.id, overlay: overlay.id, empty: empty.id };
    });
    await page.goto(`${base}/ai-tool/ai-canvas/${fixture.id}`);
    const frame = (id) => page.locator(`.react-flow__node[data-id="${id}"] .cw-node`);
    const picture = (id) => frame(id).locator(".cw-image-preview");
    const sampleAt = (box, x, y) => [Math.round(box.x + box.width * x), Math.round(box.y + box.height * y)];
    for (const theme of ["dark", "light"]) {
      await page.evaluate((value) => { document.documentElement.dataset.theme = value; }, theme);
      for (const image of [picture(fixture.underlay), picture(fixture.overlay)]) {
        await image.waitFor();
        await image.evaluate((element) => element.decode());
      }
      const underlay = await picture(fixture.underlay).boundingBox();
      const overlay = await picture(fixture.overlay).boundingBox();
      const points = [
        sampleAt(underlay, 0.1, 0.12),
        sampleAt(overlay, 0.12, 0.12),
        sampleAt(overlay, 0.34, 0.79),
        sampleAt(overlay, 0.12, 0.3),
      ];
      const screenshot = await page.screenshot({
        path: process.env.CANVAS_ALPHA_SCREENSHOT
          ? `${process.env.CANVAS_ALPHA_SCREENSHOT}-${theme}.png`
          : undefined,
      });
      const [plain, transparent, opaque, translucent] = await page.evaluate(async ({ png, points }) => {
        const captured = new Image();
        captured.src = png;
        await captured.decode();
        const canvas = document.createElement("canvas");
        canvas.width = captured.width;
        canvas.height = captured.height;
        const context = canvas.getContext("2d");
        context.drawImage(captured, 0, 0);
        return points.map(([x, y]) => Array.from(context.getImageData(x, y, 1, 1).data));
      }, { png: `data:image/png;base64,${screenshot.toString("base64")}`, points });
      console.log(theme, { plain, transparent, opaque, translucent });
      assert.deepEqual(plain, [0, 220, 144, 255]);
      assert.deepEqual(transparent, plain, `${theme}: the lower image should be visible through transparent pixels`);
      assert.deepEqual(opaque, [255, 255, 255, 255], `${theme}: opaque pixels should cover the lower image`);
      assert.ok(
        translucent.every((channel, index) => Math.abs(channel - [128, 110, 72, 255][index]) <= 2),
        `${theme}: red at half opacity should blend with the lower image`,
      );
      assert.match(await frame(fixture.empty).evaluate((node) => getComputedStyle(node).backgroundImage), /linear-gradient/);
    }
  } finally {
    await browser.close();
  }
});
