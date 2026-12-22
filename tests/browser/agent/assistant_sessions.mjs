import test from "node:test";
import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";

test("assistant_sessions", async () => {
  /** Real UI, session APIs and disk persistence; only model replies are fixtures.
   * Start creation_server.py with --assistant-fixture before running this check.
   */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = {
    "X-OpenDirector-Request": "1",
    "X-OpenDirector-Session": crypto.randomUUID(),
  };
  async function api(path, value) {
    const response = await fetch(base + "/api" + path, {
      headers: { ...headers, "Content-Type": "application/json" },
      ...(value ? { method: "POST", body: JSON.stringify(value) } : {}),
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const health = await api("/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal(health.assistantFixture, true);
  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1440, height: 1000 },
    });
    // Skip the first-run model setup welcome; it covers the canvas.
    await page.addInitScript(() =>
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed"),
    );
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(/\/assistant\/runtimes(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: [
          {
            id: "default",
            label: "Default",
            group: "default",
            modelSource: "settings",
            available: true,
            status: "ready",
            modelOverride: false,
            supportsSkills: true,
          },
        ],
      }),
    );
    const projectId = crypto.randomUUID();
    await api(`/creation/projects/${projectId}/commands`, {
      type: "project.create",
      projectId,
      commandId: crypto.randomUUID(),
      payload: { name: "会话测试 " + projectId.slice(0, 8) },
    });
    await page.addInitScript(
      (id) =>
        localStorage.setItem("opendirector.lastUnifiedFilesystemProject", id),
      projectId,
    );
    await page.goto(base);
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    headers["X-OpenDirector-Client-Partition"] = await page.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? "");
    const panel = page.getByRole("complementary", {
      name: "AI 对话",
      exact: true,
    });
    const show = async () => {
      if (!(await panel.isVisible()))
        await page
          .getByRole("button", { name: "与 AI 对话", exact: true })
          .click();
      await panel
        .getByRole("textbox", { name: "消息内容", exact: true })
        .waitFor();
    };
    await show();
    const editor = panel.getByRole("textbox", { name: "消息内容", exact: true });
    const editorText = async () =>
      (await editor.textContent()).replaceAll("\u200b", "");
    const create = panel.getByRole("button", { name: "新建会话", exact: true });
    const history = panel.getByRole("button", { name: "历史会话", exact: true });
    const picker = panel.getByRole("dialog", { name: "历史会话", exact: true });
    const path = `/creation/projects/${projectId}/assistant`;
    const first = await until(
      () => api(path),
      (value) => !!value.modelSelections.agent,
      "Default model must be saved",
    );
    // #246: repeated New on an empty or whitespace-only composer must not
    // accumulate sessions. The current browser editor normalizes blank input
    // to an empty draft; also click New while the composer still shows spaces.
    const historyCount = async () => (await api(path + "/conversations")).items.length;
    await create.click();
    await create.click();
    assert.equal(await historyCount(), 1, "New on an empty session must be reused");
    assert.equal((await api(path)).conversationId, first.conversationId);
    await editor.fill("   \n  ");
    await create.click();
    assert.equal(await historyCount(), 1, "Whitespace-only input must not open a second session");
    assert.equal((await api(path)).conversationId, first.conversationId);
    await editor.fill("");
    await until(editorText, (value) => value === "", "Composer must be cleared before the first send");
    await editor.fill("海边短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => api(path),
      (value) =>
        value.messages.at(-1)?.status === "complete" &&
        value.activeTurnId === undefined,
      "First reply must be persisted and release the active turn",
    );
    await panel
      .getByText("已收到创作要求。这是隔离测试回复。", { exact: true })
      .waitFor();
    await panel.getByRole("button", { name: "停止回复", exact: true }).waitFor({ state: "hidden" });

    await editor.fill("海边草稿");
    // Keep the real upload in flight across both layouts. Check its handle and
    // registration, so a restart or an accepted upload with lost draft is visible.
    const uploadPath = `**/projects/${projectId}/uploads/*`;
    const uploadRequests = [];
    let releaseUpload;
    const uploadGate = new Promise((resolve) => { releaseUpload = resolve; });
    const holdUpload = async (route) => {
      const request = route.request();
      uploadRequests.push({ method: request.method(), url: request.url() });
      if (request.method() === "PUT") await uploadGate;
      return route.continue();
    };
    await page.route(uploadPath, holdUpload);
    const imports = [];
    const recordImport = (request) => {
      if (request.method() !== "POST" || !request.url().endsWith("/commands")) return;
      const command = request.postDataJSON();
      if (command.type === "asset.import") imports.push(command);
    };
    page.on("request", recordImport);
    const messagesBeforeUpload = (await api(path)).messages;
    try {
      await panel.getByLabel("选择对话参考文件", { exact: true }).setInputFiles({
        name: "story-reference.txt",
        mimeType: "text/plain",
        buffer: Buffer.from("A private reference for the first session"),
      });
      await until(() => uploadRequests.length, Boolean, "Reference upload starts");
      for (const mode of ["agent", "canvas"]) {
        await page.getByTestId(`workspace-mode-${mode}`).click();
        await until(
          () => page.locator(".cw-workspace").getAttribute("data-workspace-mode"),
          (value) => value === mode,
          `Upload-time switch to ${mode} (page errors: ${errors.join(", ")})`,
        );
        const current = await api(path);
        assert.equal(current.conversationId, first.conversationId);
        assert.deepEqual(current.messages, messagesBeforeUpload);
        assert.equal(current.assets.length, 0, "unacknowledged upload stays pending");
      }
    } finally {
      releaseUpload();
      await page.unroute(uploadPath, holdUpload);
    }
    const draft = await until(
      () => api(path),
      (value) => value.draft.includes("海边草稿") && value.assets.length === 1,
      "Reference draft must persist",
    );
    page.off("request", recordImport);
    assert.deepEqual(uploadRequests.map(({ method }) => method), ["PUT"]);
    assert.equal(imports.length, 1);
    assert.equal(imports[0].projectId, projectId);
    assert.equal(imports[0].payload.uploadHandle, uploadRequests[0].url.split("/").at(-1));
    const imported = (await api(`/creation/projects/${projectId}`)).assets.find(
      (asset) => asset.name === "story-reference.txt",
    );
    assert.equal(draft.assets[0].id, imported.id);
    assert.equal(draft.conversationId, first.conversationId);
    assert.deepEqual(draft.messages, messagesBeforeUpload);
    await create.click();
    const second = await until(
      () => api(path),
      (value) => value.conversationId !== first.conversationId,
      "New session must activate",
    );
    await until(
      editorText,
      (value) => value === "",
      "New session composer must be empty",
    );
    assert.equal(second.messages.length, 0);
    assert.equal(second.assets.length, 0);
    assert.deepEqual(second.modelSelections, draft.modelSelections);
    await editor.press("ControlOrMeta+z");
    assert.equal(
      await editorText(),
      "",
      "Editor undo must not restore another session's input",
    );

    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("森林短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    assert.equal(await create.getAttribute("aria-disabled"), "true");
    await history.click();
    await until(
      () => picker.locator(".cw-assistant-session-row").count(),
      (value) => value === 2,
      "Two stored sessions must be listed",
    );
    assert.equal(
      await picker.locator(".cw-assistant-session-row:enabled").count(),
      2,
      "Historical sessions stay browsable read-only while a reply runs",
    );
    assert.ok(
      (await picker
        .locator(".cw-assistant-session-item .cw-assistant-session-action:enabled")
        .count()) > 0,
      "Rename and delete stay available while a reply runs",
    );
    await picker.getByRole("button", { name: /海边短片/ }).click();
    await panel.getByText("会话预览", { exact: true }).waitFor();
    assert.equal((await api(path)).conversationId, second.conversationId);
    await panel.getByRole("button", { name: "切换到此会话" }).click();
    await until(editorText, (value) => value.includes("海边草稿"), "Draft restored while another reply runs");
    assert.ok((await api(path + "/conversations/" + second.conversationId)).activeTurnId);
    await history.click();
    await picker.getByRole("button", { name: /森林短片/ }).click();
    await panel.getByRole("button", { name: "停止回复", exact: true }).waitFor();
    assert.ok(await panel.isVisible());
    assert.equal(await picker.count(), 0);
    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    await panel.getByText("已停止回复", { exact: true }).waitFor();
    await api("/creation-test-assistant-gate", { open: true });
    await editor.fill("森林草稿");

    await history.click();
    await picker
      .getByRole("textbox", { name: "搜索会话", exact: true })
      .fill("海边");
    await until(
      () => picker.locator(".cw-assistant-session-row").count(),
      (value) => value === 1,
      "Search must filter history",
    );
    await picker.getByRole("button", { name: /海边短片/ }).click();
    const restored = await until(
      () => api(path),
      (value) => value.conversationId === first.conversationId,
      "Original session must restore",
    );
    assert.equal(restored.draft, draft.draft);
    assert.deepEqual(restored.assets, draft.assets);
    assert.deepEqual(restored.modelSelections, draft.modelSelections);
    await until(
      editorText,
      (value) => value.includes("海边草稿") && value.includes("story-reference"),
      "Draft and reference chip must restore",
    );
    assert.equal(await panel.getByText("森林短片", { exact: true }).count(), 0);
    assert.ok(await panel.getByText("海边短片", { exact: true }).count());

    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await until(
      editorText,
      (value) => value.includes("海边草稿"),
      "Active session draft must survive reload",
    );
    assert.equal((await api(path)).conversationId, first.conversationId);

    // A listing failure is recoverable and must not disable the working conversation.
    await page.route(/\/assistant\/conversations$/, (route) =>
      route.request().method() === "GET"
        ? route.fulfill({ status: 503, json: { detail: "测试历史列表暂不可用" } })
        : route.continue(),
    );
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await until(
      editorText,
      (value) => value.includes("海边草稿"),
      "A history-list failure must not block loading the active chat",
    );
    assert.equal(await create.getAttribute("aria-disabled"), "false");
    await history.click();
    await picker.getByRole("alert").waitFor();
    await page.unroute(/\/assistant\/conversations$/);
    await picker.getByRole("button", { name: "重试", exact: true }).click();
    await picker.getByRole("button", { name: /森林短片/ }).waitFor();
    await picker
      .getByRole("textbox", { name: "搜索会话", exact: true })
      .fill("不存在的标题");
    await picker.getByText("没有找到匹配的会话", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    assert.ok(
      await history.evaluate((element) => element === document.activeElement),
    );
    assert.ok(await panel.isVisible());

    const sessions = () => api(path + "/conversations");
    await history.click();
    await picker.locator(".cw-assistant-session-row").first().waitFor();
    const listedNow = await sessions();
    const otherId = listedNow.items.find((item) => item.id !== listedNow.activeId).id;
    const otherRow = () =>
      picker.locator(".cw-assistant-session-item:not([data-active])").first();
    const renameInput = picker.locator(".cw-assistant-session-rename-input");
    const renamedRow = () =>
      picker
        .locator(".cw-assistant-session-item:not([data-active])")
        .filter({ hasText: "私藏森林分镜" });
    await otherRow().hover();
    await otherRow().getByRole("button", { name: "重命名", exact: true }).click();
    await renameInput.fill("私藏森林分镜");
    await picker.getByRole("button", { name: "保存", exact: true }).click();
    await until(
      () => sessions(),
      (value) => value.items.some((item) => item.id === otherId &&
        item.title === "私藏森林分镜" && item.titleCustom),
      "Renaming must store the custom title",
    );
    await renamedRow().getByRole("button", { name: /私藏森林分镜/ }).waitFor();
    await page.keyboard.press("Escape");
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await until(
      editorText,
      (value) => value.includes("海边草稿"),
      "The active conversation draft must load before opening history",
    );
    await history.click();
    await renamedRow().getByRole("button", { name: /私藏森林分镜/ }).waitFor();
    await renamedRow().hover();
    await renamedRow().getByRole("button", { name: "重命名", exact: true }).click();
    await renameInput.fill("");
    await picker.getByRole("button", { name: "保存", exact: true }).click();
    const cleared = await until(
      () => sessions(),
      (value) => value.items.some((item) => item.id === otherId && !item.titleCustom),
      "Clearing the title must restore the derived one",
    );
    const derived = cleared.items.find((item) => item.id === otherId);
    assert.equal(derived.title, "森林短片", "The derived title must come back, never an empty one");
    await otherRow().hover();
    await otherRow().getByRole("button", { name: "重命名", exact: true }).click();
    await renameInput.fill("不应保存");
    await picker
      .locator(".cw-assistant-session-rename")
      .getByRole("button", { name: "取消", exact: true })
      .click();
    assert.equal(
      (await sessions()).items.find((item) => item.id === otherId).title,
      "森林短片",
      "Cancelling a rename must keep the current title",
    );
    await otherRow().getByRole("button", { name: /森林短片/ }).waitFor();
    await page.keyboard.press("Escape");

    // Saving the outgoing draft is a prerequisite; failure preserves it and avoids creating a thread.
    await page.route(/\/assistant\/draft$/, (route) =>
      route.fulfill({ status: 503, json: { detail: "测试草稿保存失败" } }),
    );
    await create.click();
    await panel
      .getByRole("alert")
      .filter({ hasText: "测试草稿保存失败" })
      .waitFor();
    assert.equal((await api(path)).conversationId, first.conversationId);
    assert.equal((await api(path + "/conversations")).items.length, 2);
    assert.ok((await editorText()).includes("海边草稿"));
    await page.unroute(/\/assistant\/draft$/);
    await history.click();
    await picker.getByRole("button", { name: /森林短片/ }).waitFor();
    await picker
      .getByRole("textbox", { name: "搜索会话", exact: true })
      .fill("森林");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await until(
      editorText,
      (value) => value === "森林草稿",
      "Second session draft must remain independent",
    );
    const contexts = (await api("/creation-test-health")).assistantContexts;
    assert.ok(contexts.length >= 2);
    assert.ok(
      !JSON.stringify(contexts.at(-1)).includes("海边短片"),
      "New session model context must not contain the old story",
    );

    // Release the turn only after the full list has arrived in the stream.
    const suggestions = panel.getByRole("group", { name: "建议回复", exact: true });
    const send = panel.getByRole("button", { name: "发送消息", exact: true });
    const choice = "展开海边重逢的完整分镜";
    const listItems = panel.locator(".cw-chat-markdown ul").filter({ hasText: choice }).getByRole("listitem");
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("建议回复验收");
    await send.click();
    await listItems.nth(3).waitFor();
    assert.equal(await suggestions.count(), 0);
    await api("/creation-test-assistant-gate", { open: true });
    const options = suggestions.getByRole("button");
    await options.last().waitFor();
    assert.equal(await options.count(), 3);

    const resize = panel.getByRole("separator", { name: "调整 AI 对话宽度" });
    const dock = await page.locator(".cw-workspace").getAttribute("data-chat-dock");
    const widen = dock === "right" ? -1 : 1;
    const bounds = await resize.boundingBox();
    const x = bounds.x + bounds.width / 2;
    const y = bounds.y + bounds.height / 2;
    const rows = () => options.evaluateAll((buttons) =>
      new Set(buttons.map((button) => button.getBoundingClientRect().top)).size,
    );
    await page.mouse.move(x, y);
    await page.mouse.down();
    await page.mouse.move(x + widen * 240, y, { steps: 5 });
    await page.mouse.up();
    const wideRows = await rows();
    const wideBounds = await resize.boundingBox();
    await page.mouse.move(wideBounds.x + wideBounds.width / 2, y);
    await page.mouse.down();
    await page.mouse.move(x - widen * 170, y, { steps: 5 });
    await page.mouse.up();
    assert.ok(await rows() > wideRows, "Suggested reply buttons should wrap as the panel narrows");
    await resize.press("End");

    const choiceButton = suggestions.getByRole("button", { name: choice, exact: true });
    let turnRequests = 0;
    page.on("request", (item) => {
      if (item.method() === "POST" && item.url().endsWith("/assistant/turns")) turnRequests++;
    });
    await editor.fill("我想自己回复");
    const typedDraft = await until(() => api(path), (value) => value.draft === "我想自己回复", "Save typed draft");
    assert.ok(await choiceButton.isVisible(), "Suggestions should remain visible while drafting");
    assert.equal(await choiceButton.getAttribute("title"), "用这条建议填写草稿");
    await choiceButton.click();
    const replacement = await until(() => api(path), (value) => value.draft === choice, "Save suggested text as a draft");
    assert.deepEqual(replacement.messages, typedDraft.messages);
    assert.equal(await editorText(), choice);
    assert.ok(await editor.evaluate((element) => element === document.activeElement));
    await editor.press("ControlOrMeta+z");
    assert.equal(await editorText(), "我想自己回复");
    await editor.fill("");
    const beforeChoice = await until(() => api(path), (value) => value.draft === "", "Clear previous draft");
    await choiceButton.click();
    assert.equal(await editorText(), choice, "Selecting a suggestion should fill the empty composer");
    const revised = choice + "！";
    await page.keyboard.insertText("！");
    const filled = await until(() => api(path), (value) => value.draft === revised, "Save the user's edit before sending");
    assert.deepEqual(filled.messages, beforeChoice.messages);
    assert.equal(turnRequests, 0);
    const request = page.waitForRequest((item) =>
      item.method() === "POST" && item.url().endsWith("/assistant/turns"),
    );
    await send.click();
    const submitted = (await request).postDataJSON();
    assert.equal(submitted.text, revised);
    assert.deepEqual(submitted.content, filled.draftContent);
    assert.deepEqual(submitted.assets, []);
    const afterChoice = await until(
      () => api(path),
      (value) => value.messages.length === beforeChoice.messages.length + 2 &&
        value.messages.at(-1)?.status === "complete",
      "Manually sending a suggested reply must persist one ordinary user turn",
    );
    assert.equal(afterChoice.messages.at(-2).role, "user");
    assert.equal(afterChoice.messages.at(-2).text, revised);
    assert.equal(turnRequests, 1);
    await suggestions.waitFor({ state: "detached" });
    await listItems.nth(3).waitFor();

    // A reference-only draft is editable too. Keep the attachment through replacement, reload and Send.
    await editor.fill("建议回复验收");
    await send.click();
    await choiceButton.waitFor();
    const chooser = page.waitForEvent("filechooser");
    await panel.getByRole("button", { name: "上传参考", exact: true }).click();
    await (await chooser).setFiles({
      name: "shot-notes.txt", mimeType: "text/plain", buffer: Buffer.from("Storyboard notes"),
    });
    const attached = await until(() => api(path), (value) => value.assets.length === 1, "Save attachment");
    await choiceButton.click();
    await until(() => api(path), (value) => value.draft.includes(choice), "Save choice with attachment");
    await panel.getByRole("button", { name: "使用技能", exact: true }).click();
    await panel.getByRole("option", { name: /character-replacement/ }).click();
    const alternate = "换一个安静克制的结尾";
    await suggestions.getByRole("button", { name: alternate, exact: true }).click();
    const edited = await until(() => api(path), (value) => value.draft.includes(alternate), "Replace the draft again");
    assert.deepEqual(edited.messages, attached.messages);
    assert.deepEqual(edited.assets, attached.assets);
    assert.deepEqual(edited.draftContent.filter((part) => part.type === "reference"),
      attached.draftContent.filter((part) => part.type === "reference"));
    assert.deepEqual(edited.skills, ["character-replacement"]);
    assert.deepEqual(edited.draftContent.filter((part) => part.type === "text").map((part) => part.text.trim()), [alternate]);
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await until(editorText, (text) => text.includes(alternate) && text.includes("shot-notes.txt") &&
      text.includes("/character-replacement"), "Restore edited draft");
    const manualRequest = page.waitForRequest((item) => item.method() === "POST" && item.url().endsWith("/assistant/turns"));
    await send.click();
    const manual = (await manualRequest).postDataJSON();
    assert.equal(manual.text, edited.draft);
    assert.deepEqual(manual.content, edited.draftContent);
    assert.deepEqual(manual.skills, edited.skills);
    assert.deepEqual(manual.assets, edited.assets.map((asset) => asset.id));
    await until(() => api(path), (value) => value.messages.length === edited.messages.length + 2 &&
      value.messages.at(-1)?.status === "complete", "Complete the manually submitted turn");

    await history.click();
    await picker.locator(".cw-assistant-session-row").first().waitFor();
    const activeBefore = await until(
      () => api(path),
      (value) => !!value.conversationId,
      "Read the active conversation before deleting it",
    );
    const listedBefore = await api(path + "/conversations");
    const activeItem = picker.locator(".cw-assistant-session-item[data-active]");
    await activeItem.hover();
    await activeItem.locator(".cw-assistant-session-action").last().click();
    await activeItem.locator(".cw-assistant-session-confirm").waitFor();
    let activateAttempts = 0;
    const activatePattern = /\/assistant\/conversations\/[^/]+\/activate$/;
    await page.route(activatePattern, async (route) => {
      activateAttempts += 1;
      await route.fulfill({ status: 500, json: { detail: "activate failed" } });
    });
    await activeItem.locator(".cw-assistant-session-action.is-danger").click();
    const listedAfter = await until(
      () => api(path + "/conversations"),
      (value) => value.items.length === listedBefore.items.length - 1,
      "Deleting the active conversation must persist",
    );
    assert.ok(
      !listedAfter.items.some((item) => item.id === activeBefore.conversationId),
      "The deleted conversation must be gone from the server list",
    );
    await until(
      () => activateAttempts,
      (value) => value === 1,
      "Deleting the active conversation must attempt to promote exactly one replacement",
    );
    await page.keyboard.press("Escape");
    if (await picker.isVisible()) await history.click();
    const loadError = panel.getByRole("alert").filter({ hasText: "读取对话失败" });
    await loadError.waitFor();
    assert.equal(
      await editor.getAttribute("aria-disabled"),
      "true",
      "The composer must stay disabled while the deleted conversation is still shown",
    );
    assert.ok(
      await send.isDisabled(),
      "Sending must stay blocked after the promote step failed",
    );
    const reload = panel.getByRole("button", { name: "重新加载", exact: true });
    await reload.waitFor();
    await page.unroute(activatePattern);
    await reload.click();
    await until(
      () => editor.getAttribute("aria-disabled"),
      (value) => value !== "true",
      "Reloading must re-enable the composer once the promoted conversation loads",
    );
    await loadError.waitFor({ state: "detached" });
    const promoted = await until(
      () => api(path),
      (value) => !!value.conversationId && value.conversationId !== activeBefore.conversationId,
      "The server must promote another conversation",
    );
    assert.ok(promoted.conversationId);

    await create.click();
    await until(
      () => api(path),
      (value) => value.messages.length === 0,
      "A new empty conversation must be active",
    );
    if (!(await picker.isVisible())) await history.click();
    const emptyRow = picker.locator(".cw-assistant-session-item[data-active]");
    await emptyRow.waitFor();
    await emptyRow.hover();
    await emptyRow.getByRole("button", { name: "重命名", exact: true }).click();
    await picker.locator(".cw-assistant-session-rename-input").fill("空白会话标题");
    await picker.getByRole("button", { name: "保存", exact: true }).click();
    await until(
      () => api(path + "/conversations"),
      (value) =>
        value.items.some(
          (item) =>
            item.title === "空白会话标题" && item.titleCustom && !item.messageCount,
        ),
      "The empty conversation must take the custom title",
    );
    if (await picker.isVisible()) await history.click();
    await until(
      () => picker.count(),
      (value) => value === 0,
      "The history must close before the header is read",
    );
    await until(
      () => panel.getByRole("heading", { level: 2 }).textContent(),
      (value) => value?.includes("空白会话标题") ?? false,
      "The session header must show the custom title of an empty conversation",
    );

    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("生成中删除");
    await send.click();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    const before = (await api(path + "/conversations")).items.length;
    if (!(await picker.isVisible())) await history.click();
    const streamingRow = picker.locator(".cw-assistant-session-item[data-active]");
    await streamingRow.waitFor();
    assert.equal(
      await streamingRow.locator(".cw-assistant-session-row").isDisabled(),
      false,
      "Historical session rows stay browsable read-only while a reply runs (P2C-03)",
    );
    await streamingRow.hover();
    await streamingRow.getByRole("button", { name: "重命名", exact: true }).click();
    await picker.locator(".cw-assistant-session-rename-input").fill("生成中改名");
    await picker.getByRole("button", { name: "保存", exact: true }).click();
    await until(
      () => api(path + "/conversations"),
      (value) => value.items.some((item) => item.title === "生成中改名" && item.titleCustom),
      "Renaming must not wait for the reply to finish",
    );
    await streamingRow.hover();
    await streamingRow.getByRole("button", { name: "删除", exact: true }).click();
    await picker.locator(".cw-assistant-session-confirm").waitFor();
    await streamingRow.locator(".cw-assistant-session-action.is-danger").click();
    await until(
      () => api(path + "/conversations"),
      (value) => value.items.length === (before === 1 ? 1 : before - 1),
      "Deleting the generating conversation must remove it",
    );
    await until(
      () => api(path),
      (value) => value.activeTurnId === undefined && !value.messages.some((item) => item.status === "streaming"),
      "Its turn must be recorded as stopped",
    );
    await until(
      () => editor.getAttribute("aria-disabled"),
      (value) => value !== "true",
      "The composer must come back after the generating conversation is gone",
    );
    await api("/creation-test-assistant-gate", { open: true });

    const secret = "sk-T2fixture7f3a9c2e1b4d8f6a0c5e9b2d7f1a3c8e";
    const shownText = () => panel.getByRole("log", { name: "对话消息", exact: true }).innerText();
    const showKey = panel.getByRole("button", { name: "显示密钥", exact: true });
    await create.click();
    await until(
      () => api(path),
      (value) => value.messages.length === 0,
      "A new conversation must open for the key check",
    );
    await editor.fill(`接入密钥 ${secret}`);
    await send.click();
    const keyed = await until(
      () => api(path),
      (value) =>
        value.messages.at(-1)?.status === "complete" && value.activeTurnId === undefined,
      "The keyed reply must finish",
    );
    assert.ok(keyed.messages[0].text.includes(secret), "Stored text keeps the original key");
    await until(shownText, (value) => value.includes("sk-T…3c8e"), "The bubble must mask the key");
    assert.ok(!(await shownText()).includes(secret));
    await showKey.click();
    await until(shownText, (value) => value.includes(secret), "The eye must reveal the key");
    await create.click();
    await until(
      () => api(path),
      (value) => value.conversationId !== keyed.conversationId,
      "Another conversation must activate",
    );
    if (!(await picker.isVisible())) await history.click();
    const keyedRow = picker.getByRole("button", { name: /接入密钥 sk-T…/ });
    assert.ok(!(await keyedRow.innerText()).includes(secret.slice(0, 12)), "The history title must mask the key");
    await keyedRow.click();
    await until(
      () => api(path),
      (value) => value.conversationId === keyed.conversationId,
      "The keyed conversation must restore",
    );
    await showKey.waitFor();
    await until(shownText, (value) => value.includes("sk-T…3c8e"), "Returning must mask the key again");
    assert.ok(!(await shownText()).includes(secret));
    if (await picker.isVisible()) await page.keyboard.press("Escape");

    // History stays inside a narrow assistant, closes outside, and all header controls fit.
    await panel.evaluate((element) =>
      element.style.setProperty("--assistant-width", "300px"),
    );
    await history.click();
    await picker.locator(".cw-assistant-session-row").first().waitFor();
    const panelBox = await panel.boundingBox();
    for (const control of await panel
      .locator(".cw-assistant-header button")
      .all()) {
      const box = await control.boundingBox();
      assert.ok(
        box.x >= panelBox.x && box.x + box.width <= panelBox.x + panelBox.width,
      );
    }
    await panel.screenshot({
      path:
        process.env.ASSISTANT_SCREENSHOT ??
        "/tmp/opendirector-assistant-sessions.png",
    });
    await editor.click();
    assert.equal(await picker.count(), 0);

    await create.click();
    await until(() => api(path), (state) => state.conversationId !== keyed.conversationId &&
      state.messages.length === 0, "Start a fresh review conversation");
    const script = "## 场1 夜 内 车站\n出场：林夏\n林夏：明天见。";
    await page.getByLabel("选择本地素材文件", { exact: true }).setInputFiles({
      name: "station.txt", mimeType: "text/plain", buffer: Buffer.from(script),
    });
    const openScript = async () => {
      await page.locator(".cw-script-card").click();
      await page.getByRole("button", { name: "展开编辑", exact: true }).click();
      await page.getByRole("button", { name: "剧本助手", exact: true }).click();
      await page.locator("[data-pending-references] summary").click();
    };
    await openScript();
    const review = panel.getByRole("button", { name: "审稿", exact: true });
    await review.waitFor();
    await editor.click();
    await panel.locator("[data-pending-references]").waitFor({ state: "hidden" });
    await until(
      () => editor.evaluate((element) =>
        element.isContentEditable && element.getAttribute("aria-disabled") !== "true"),
      Boolean,
      "The editor must be editable after inserting the pending reference",
    );
    await editor.focus();
    await until(
      () => editor.evaluate((element) => element === document.activeElement),
      Boolean,
      "The editor must regain focus after inserting the pending reference",
    );
    const chip = editor.locator("[data-reference]");
    const originalChip = await chip.getAttribute("data-reference");
    const updatedScript = script.replace("明天见", "周日见");
    await page.keyboard.insertText("请重点看时间。");
    await until(
      () => editorText(),
      (text) => text.includes("请重点看时间。"),
      "The typed draft must be written into the editor",
    );
    assert.match(await editorText(), /请重点看时间/);
    await page.locator(".cw-script-card").click();
    await page.getByRole("button", { name: "展开编辑", exact: true }).click();
    await page.getByRole("button", { name: "编辑本场", exact: true }).click();
    await page.locator(".cw-text-window textarea").fill(updatedScript);
    await page.getByRole("button", { name: "剧本", exact: true }).click();
    await page.getByRole("button", { name: "剧本助手", exact: true }).click();
    await page.locator("[data-pending-references] summary").click();
    await review.click();
    const update = panel.getByRole("button", { name: "更新引用并继续", exact: true });
    await update.waitFor();
    const pending = panel.locator("[data-pending-references]");
    await pending.getByRole("button", { name: "取消", exact: true }).click();
    assert.equal(await chip.getAttribute("data-reference"), originalChip);
    assert.doesNotMatch(await editor.innerText(), /审阅引用的剧本/);
    await review.click();
    await update.click();
    await editor.getByText(/审阅引用的剧本/).waitFor();
    assert.match(await editor.innerText(), /请重点看时间/);
    assert.equal(await chip.count(), 1);
    const reference = JSON.parse(await chip.getAttribute("data-reference"));
    assert.equal(reference.nodeId, JSON.parse(originalChip).nodeId);
    assert.notEqual(reference.assetId, JSON.parse(originalChip).assetId);
    const projectPath = `/creation/projects/${projectId}`;
    const beforeReview = await api(projectPath);
    const item = beforeReview.canvasItems.find((node) => node.id === reference.nodeId);
    assert.equal(item.binding.objectRef.assetId, reference.assetId);
    await send.click();
    const reviewed = await until(() => api(path), (state) => state.messages.length === 2 &&
      state.messages[1].status === "complete" && !state.activeTurnId, "Complete the screenplay review");
    const [reviewTurn, reply] = reviewed.messages;
    assert.equal(reviewTurn.role, "user");
    assert.match(reviewTurn.text, /只在对话里回复，不修改工程/);
    assert.deepEqual(reviewTurn.skills, ["screenplay"]);
    assert.deepEqual(reviewTurn.content.filter((part) => part.type === "reference"), [reference]);
    assert.equal(reviewTurn.turnReferences.length, 1);
    assert.deepEqual(reviewTurn.turnReferences[0].asset, item.binding.objectRef);
    assert.deepEqual(reviewTurn.turnReferences[0].sourceVersion,
      { objectType: "canvas_item", id: item.id, revision: item.revision });
    assert.equal(reply.role, "assistant");
    assert.equal(reply.text, "已收到创作要求。这是隔离测试回复。");
    await panel.getByText(reply.text, { exact: true }).waitFor();
    const afterReview = await api(projectPath);
    assert.deepEqual(afterReview.canvasItems, beforeReview.canvasItems);
    assert.deepEqual(afterReview.jobs, beforeReview.jobs);
    const content = await fetch(`${base}/api${projectPath}/assets/${reference.assetId}/content`, { headers });
    assert.equal(content.status, 200);
    assert.equal(await content.text(), updatedScript);

    await create.click();
    await until(editorText, (text) => text === "", "Wait for the new composer");
    await editor.fill("晨雾中的码头");
    const harbor = await until(() => api(path), (chat) => chat.draft === "晨雾中的码头", "Save harbor prompt");
    await create.click();
    await until(editorText, (text) => text === "", "Wait for the new composer");
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("雨夜的车站");
    await send.click();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    const station = await api(path);
    assert.ok(station.activeTurnId);
    const readChat = (chat) => api(path + "/conversations/" + chat.conversationId);
    await history.click();
    await picker.getByRole("button", { name: /晨雾中的码头/ }).click();
    await panel.getByRole("button", { name: "切换到此会话" }).click();
    await until(editorText, (text) => text === harbor.draft, "Restore harbor prompt");
    await send.click();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    await editor.fill("保留码头远景，下一镜切到渡船");
    const runningHarbor = await until(() => readChat(harbor),
      (chat) => chat.activeTurnId && chat.draft === "保留码头远景，下一镜切到渡船", "Save draft during reply");
    assert.notEqual(runningHarbor.activeTurnId, station.activeTurnId);
    await history.click();
    await until(() => picker.getByText(/回复中/).count(), (count) => count === 2, "Both chats must be running");
    await picker.getByRole("button", { name: /雨夜的车站/ }).click();
    await panel.getByRole("button", { name: "切换到此会话" }).click();
    await panel.getByRole("log").getByText("雨夜的车站", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    await panel.getByText("已停止回复", { exact: true }).waitFor();
    assert.equal((await readChat(harbor)).activeTurnId, runningHarbor.activeTurnId);
    await api("/creation-test-assistant-gate", { open: true });
    const completedHarbor = await until(() => readChat(harbor),
      (chat) => !chat.activeTurnId && chat.messages.at(-1)?.status === "complete", "Harbor finishes independently");
    assert.equal(completedHarbor.messages.at(-1).text, "已收到创作要求。这是隔离测试回复。");
    assert.equal(completedHarbor.draft, runningHarbor.draft);
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await panel.getByText("已停止回复", { exact: true }).waitFor();
    const stoppedStation = await api(path);
    assert.equal(stoppedStation.conversationId, station.conversationId);
    assert.equal(stoppedStation.messages.at(-1).status, "stopped");
    assert.equal(stoppedStation.messages.at(-1).text, "已收到创作要求。");
    await history.click();
    await picker.getByRole("button", { name: /晨雾中的码头/ }).click();
    await panel.getByText(completedHarbor.messages.at(-1).text, { exact: true }).waitFor();
    await until(editorText, (text) => text === runningHarbor.draft, "Reopen completed reply and unsent draft");
    assert.equal((await api(path)).conversationId, harbor.conversationId);

    await create.click();
    await until(editorText, (text) => text === "", "Start an empty chat for queue handoff");
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("第一镜");
    const starting = page.waitForRequest((req) => req.url().endsWith("/assistant/turns") && req.method() === "POST");
    await send.click();
    const sent = await starting;
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    const followupId = crypto.randomUUID();
    const queued = await fetch(base + "/api" + path + "/messages", {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/json",
        "X-OpenDirector-Session": sent.headers()["x-opendirector-session"] },
      body: JSON.stringify({ ...sent.postDataJSON(), id: followupId, text: "第二镜", content: [{ type: "text", text: "第二镜" }],
        expectedRevision: (await api(path)).revision }),
    });
    assert.equal(queued.status, 202, await queued.text());
    await editor.fill("留给第三镜的草稿");
    await until(() => api(path), (chat) => chat.draft === "留给第三镜的草稿", "Persist a newer draft");
    await api("/creation-test-assistant-gate", { open: true, once: true });
    await panel.getByRole("log").getByText("第二镜", { exact: true }).waitFor();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    assert.equal((await api(path)).activeTurnId, followupId);
    const stopping = page.waitForRequest((req) => req.url().includes("/stop?") && req.method() === "POST");
    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    assert.ok((await stopping).url().includes("/turns/" + followupId + "/stop?"));
    await panel.getByText("已停止回复", { exact: true }).waitFor();
    assert.equal(await editorText(), "留给第三镜的草稿");
    const afterStop = await api(path);
    assert.equal(afterStop.draft, "留给第三镜的草稿");
    assert.deepEqual(afterStop.messages.map((message) => message.status), ["complete", "complete", "complete", "stopped"]);

    await create.click();
    await until(editorText, (text) => text === "", "Open a chat for the cleanup failure");
    await editor.fill("测试停止后的进程清理");
    await send.click();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    const warning = panel.getByText(/无法确认 Agent CLI 进程树已退出/);
    await warning.waitFor();
    const interrupted = await api(path);
    assert.equal(interrupted.messages.at(-1).errorCode, "agent_cli_cleanup_failed");
    assert.equal(interrupted.messages.at(-1).status, "interrupted");
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await warning.waitFor();
    await panel.getByText("已收到创作要求。", { exact: true }).waitFor();
    await page.getByRole("button", { name: "EN", exact: true }).click();
    await page.getByText(/The Agent CLI process tree may still be running/).waitFor();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await warning.waitFor();
    await api("/creation-test-assistant-gate", { open: true });
    await editor.fill("继续整理下一镜");
    await send.click();
    await panel.getByText("已收到创作要求。这是隔离测试回复。", { exact: true }).waitFor();
    const resumed = await until(() => api(path),
      (chat) => !chat.activeTurnId && chat.messages.at(-1)?.status === "complete", "Complete another turn after cleanup failure");
    assert.equal(resumed.conversationId, interrupted.conversationId);

    await create.click();
    await until(editorText, (text) => text === "", "Fresh conversation for failed workspace setup");
    await editor.fill("工作区拒绝测试");
    await send.click();
    const blocked = await until(() => api(path),
      chat => chat.messages.at(-1)?.errorCode === "dsh_workspace_denied" && !chat.activeTurnId,
      "Persist failed setup before a retry");
    const directory = "agent-work/" + projectId + "/" + blocked.messages[0].id + "/work";
    await panel.getByRole("log").getByText(/未启动 DeepSeek Harness/).waitFor();
    await page.getByRole("button", { name: "EN", exact: true }).click();
    const error = page.getByRole("log").getByText(/DeepSeek Harness did not start/);
    await error.waitFor();
    assert.ok((await error.innerText()).includes(directory));
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await page.reload();
    await page.getByText("已保存到本机", { exact: true }).waitFor();
    await show();
    await panel.getByRole("button", { name: "编辑并重发", exact: true }).click();
    await until(editorText, text => text === "工作区拒绝测试", "Recover the original input");
    assert.equal((await api(path)).messages.length, 2);
    await editor.fill("重试同一任务");
    await send.click();
    const retried = await until(() => api(path),
      chat => !chat.activeTurnId && chat.messages.at(-1)?.status === "complete", "Retry after access restored");
    assert.equal(retried.conversationId, blocked.conversationId);
    assert.equal(retried.messages.filter(m => m.text === "重试同一任务").length, 1);

    assert.deepEqual(errors, []);
    console.log(
      "Assistant sessions: create, switch, rename, delete, reopen, drafts, attachments, model context, streaming guard, retry, undo isolation, narrow layout and screenplay review passed.",
    );
  } finally {
    await api("/creation-test-assistant-gate", { open: true });
    await browser.close();
  }
});

test("assistant_run_navigation", async () => {
  /** Switching projects while the Agent replies only detaches the view: the run
   * keeps going, the reply resumes on return, and only Stop stops it (#81).
   * Start creation_server.py with --assistant-fixture before running this check.
   */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = {
    "X-OpenDirector-Request": "1",
    "X-OpenDirector-Session": crypto.randomUUID(),
  };
  async function api(path, value) {
    const response = await fetch(base + "/api" + path, {
      headers: { ...headers, "Content-Type": "application/json" },
      ...(value ? { method: "POST", body: JSON.stringify(value) } : {}),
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
  const health = await api("/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal(health.assistantFixture, true);
  const create = async (name) => {
    const projectId = crypto.randomUUID();
    await api(`/creation/projects/${projectId}/commands`, {
      type: "project.create",
      projectId,
      commandId: crypto.randomUUID(),
      payload: { name },
    });
    return projectId;
  };
  const tag = crypto.randomUUID().slice(0, 8);
  const nameA = `导航 A ${tag}`,
    nameB = `导航 B ${tag}`,
    nameC = `导航 C ${tag}`;
  const projectA = await create(nameA);
  const projectB = await create(nameB);
  await create(nameC);
  const path = `/creation/projects/${projectA}/assistant`;
  const otherPath = `/creation/projects/${projectB}/assistant`;
  const videoModel = (modelId) =>
    api("/model-configs", {
      kind: "video",
      modelId,
      url: "http://127.0.0.1:12345/v1",
      apiKey: "",
      connectionType: "self_hosted",
      protocol: "vllm_omni",
      authMode: "none",
      capabilityAutoCheck: false,
    });
  const firstVideo = await videoModel(`a-navigation-video-${tag}`);
  const chosenVideo = await videoModel(`z-navigation-video-${tag}`);

  const browser = await launchBrowser();
  try {
    const context = await browser.newContext({
      locale: "zh-CN",
      viewport: { width: 1440, height: 1000 },
    });
    const page = await context.newPage();
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    const stops = [];
    page.on("request", (request) => {
      if (/\/assistant\/turns\/[^/]+\/stop$/.test(request.url()))
        stops.push(request.url());
    });
    await page.route(/\/assistant\/runtimes(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: [
          {
            id: "default",
            label: "Default",
            group: "default",
            modelSource: "settings",
            available: true,
            status: "ready",
            modelOverride: false,
            supportsSkills: true,
          },
        ],
      }),
    );
    await page.addInitScript((id) => {
      const key = "opendirector.lastUnifiedFilesystemProject";
      if (!localStorage.getItem(key)) localStorage.setItem(key, id);
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      localStorage.setItem("opendirector.locale.v1", "zh-CN");
    }, projectA);
    await page.goto(base);
    await page
      .getByText("已保存到本机", { exact: true })
      .waitFor({ state: "attached" });
    headers["X-OpenDirector-Client-Partition"] = await page.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? "");
    const panel = page.getByRole("complementary", {
      name: "AI 对话",
      exact: true,
    });
    const editor = panel.getByRole("textbox", { name: "消息内容", exact: true });
    const show = async () => {
      await page.locator('[data-testid="canvas-workspace"][aria-busy="false"]').waitFor();
      const openChat = page.getByRole("button", { name: "与 AI 对话", exact: true, expanded: false });
      if (await openChat.isVisible()) await openChat.click();
      await editor.waitFor();
    };
    const switchTo = async (name) => {
      await page.getByRole("button", { name: "切换项目", exact: true }).click();
      await page.getByRole("menuitemradio", { name, exact: true }).click();
      await page
        .locator('[data-testid="canvas-workspace"][aria-busy="false"] .cw-project-heading')
        .getByText(name, { exact: true })
        .waitFor();
    };
    const videoOption = async (model) => {
      await show();
      await panel
        .getByRole("button", { name: "模型配置：媒体模型", exact: true })
        .click();
      await panel.getByRole("tab", { name: /^视频/ }).click();
      return panel.getByRole("option", { name: model.modelId, exact: true });
    };
    const assertSelectedVideo = async (model) => {
      const option = await videoOption(model);
      await until(
        () => option.getAttribute("aria-selected"),
        (selected) => selected === "true",
        `Expected selected video model ${model.modelId}`,
      );
      await option.press("Escape");
    };
    await show();
    await until(
      () => api(path),
      (value) => !!value.modelSelections.agent,
      "Default model must be saved",
    );

    // Hold the fixture reply after its first sentence.
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("海边短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await panel.getByText("已收到创作要求。", { exact: false }).waitFor();
    assert.equal((await api(path)).messages.at(-1).status, "streaming");

    const preview = await context.newPage();
    try {
      const attempts = [];
      preview.on("request", (request) => {
        if (/\/assistant\/turns\/[^/]+\/(events|stop)/.test(request.url())) attempts.push(request.url());
      });
      await preview.route("**" + path, async (route) => {
        const response = await route.fetch();
        const snapshot = await response.json();
        delete snapshot.activeTurnId;
        await route.fulfill({ response, json: snapshot });
      });
      await preview.goto(base);
      await preview.locator('[data-testid="canvas-workspace"][data-edit-mode="preview"][aria-busy="false"]').waitFor();
      await preview.getByTestId("workspace-mode-agent").click();
      await preview.locator(".cw-chat-waiting").waitFor();
      assert.equal(await preview.getByText("回复已中断", { exact: true }).count(), 0);
      assert.equal(await preview.getByRole("button", { name: "停止回复", exact: true }).count(), 0);
      assert.deepEqual(attempts, []);
    } finally {
      await preview.close();
    }

    // Leaving the project does not stop the run.
    await switchTo(nameB);
    await until(
      () =>
        page.evaluate(() =>
          localStorage.getItem("opendirector.lastUnifiedFilesystemProject"),
        ),
      (id) => id && id !== projectA,
      "Project B must open",
    );
    const initialB = await until(
      () => api(otherPath),
      (value) => !!value.modelSelections.video,
      "Project B must first persist its automatic video default",
    );
    assert.notEqual(initialB.modelSelections.video, chosenVideo.id);
    const away = await api(path);
    assert.equal(away.messages.at(-1).status, "streaming", "reply after leaving");
    assert.ok(away.activeTurnId, "the run continues while away");

    // Returning re-attaches: the reply is still running, not stopped.
    await switchTo(nameA);
    await show();
    await panel.getByText("已收到创作要求。", { exact: false }).waitFor();
    await panel.getByRole("button", { name: "停止回复", exact: true }).waitFor();
    assert.equal(await panel.getByText("已停止回复").count(), 0);

    // The re-attached view receives the rest of the reply.
    await api("/creation-test-assistant-gate", { open: true });
    await panel
      .getByText("已收到创作要求。这是隔离测试回复。", { exact: true })
      .waitFor();
    // The reply is persisted before the Agent releases the active turn.
    await until(
      () => api(path),
      (value) =>
        value.messages.at(-1)?.status === "complete" &&
        value.activeTurnId === undefined,
      "Reply must complete and release the active turn",
    );
    assert.deepEqual(stops, [], "navigation must not call stop");

    // An explicit stop after leaving and returning still stops the run.
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("森林短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => api(path),
      (value) =>
        value.messages.length === 4 &&
        value.messages.at(-1).status === "streaming",
      "Second reply must start",
    );
    await switchTo(nameB);
    await page.waitForTimeout(800);
    await switchTo(nameA);
    await show();
    const stop = panel.getByRole("button", { name: "停止回复", exact: true });
    await until(() => stop.isEnabled(), Boolean, "Stop must be available");
    await stop.click();
    await until(
      () => api(path),
      (value) =>
        value.messages.at(-1)?.status === "stopped" &&
        value.activeTurnId === undefined,
      "Explicit stop must persist and release the active turn",
    );
    await panel.getByText("已停止回复").waitFor();

    // An explicit media preference supersedes an auto-filled model in another project.
    await (await videoOption(chosenVideo)).click();
    await until(
      () => api(path),
      (value) => value.modelSelections.video === chosenVideo.id,
      "Project A must store the selected video model",
    );
    await page.reload();
    await assertSelectedVideo(chosenVideo);
    await switchTo(nameB);
    await assertSelectedVideo(chosenVideo);

    await api("/creation-test-assistant-gate", { open: true });
    const submit = page.waitForRequest(
      (request) => request.method() === "POST" &&
        request.url().endsWith(`${otherPath}/turns`),
    );
    await editor.fill("媒体模型默认值验收");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    assert.equal((await submit).postDataJSON().modelSelections.video, chosenVideo.id);
    await until(
      () => api(otherPath),
      (value) => value.messages.at(-1)?.status === "complete",
      "Project B reply must finish before changing its preferred model",
    );

    await switchTo(nameC);
    await assertSelectedVideo(chosenVideo);
    await switchTo(nameB);

    // A new explicit choice in B must not overwrite A's own choice.
    await (await videoOption(firstVideo)).click();
    await page.reload();
    await assertSelectedVideo(firstVideo);
    await switchTo(nameA);
    await assertSelectedVideo(chosenVideo);
    assert.deepEqual(errors, []);
    console.log("assistant run navigation ok");
  } finally {
    await api("/creation-test-assistant-gate", { open: true }).catch(() => {});
    await browser.close();
  }
});

test("assistant_turn_timing", async () => {
  /** Turn timing (#468): Chat and Trace show the same recorded duration, legacy turns show none.
   * Real UI and API with the local assistant fixture; only model replies are fixtures.
   * Start creation_server.py with --assistant-fixture before running this check.
   */

  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = {
    "X-OpenDirector-Request": "1",
    "X-OpenDirector-Session": crypto.randomUUID(),
  };
  async function api(path, value) {
    const response = await fetch(base + "/api" + path, {
      headers: { ...headers, "Content-Type": "application/json" },
      ...(value ? { method: "POST", body: JSON.stringify(value) } : {}),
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
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
  const health = await api("/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal(health.assistantFixture, true);
  await api("/creation-test-assistant-gate", { open: true });

  const copy = {
    "en-US": {
      saved: "Saved on this device", panel: "AI chat", toolbar: "Chat with AI",
      editor: "Message content", send: "Send message", done: "Completed",
      unavailable: "Unavailable", turns: "Turns", stopped: "Reply stopped", interrupted: "Reply interrupted", reply: "已收到创作要求。这是隔离测试回复。",
      messages: ["Beach film", "Forest film"],
    },
    "zh-CN": {
      saved: "已保存到本机", panel: "AI 对话", toolbar: "与 AI 对话",
      editor: "消息内容", send: "发送消息", done: "已完成",
      unavailable: "不可用", turns: "轮次", stopped: "已停止回复", interrupted: "回复已中断", reply: "已收到创作要求。这是隔离测试回复。",
      messages: ["海边短片", "森林短片"],
    },
  };
  const duration = String.raw`(?:\d+ ms|\d+\.\d s|\d+m \d+s|\d+h \d+m)`;
  const runtimes = [{
    id: "default", label: "Default", group: "default", modelSource: "settings",
    available: true, status: "ready", modelOverride: false, supportsSkills: true,
  }];
  const stripTiming = (value) => {
    for (const item of value.messages ?? value.turns ?? [])
      for (const key of ["startedAt", "finishedAt", "durationMs"]) delete item[key];
    return value;
  };

  // An aborted fetch (React effect cleanup, page close) disposes the response mid-read.
  async function respondWithoutTiming(route) {
    if (route.request().method() !== "GET") return route.continue().catch(() => {});
    try {
      const response = await route.fetch();
      const body = stripTiming(await response.json());
      await route.fulfill({ status: response.status(), json: body });
    } catch (error) {
      if (process.env.DEBUG_TIMING) console.error(error.message);
      await route.continue().catch(() => {});
    }
  }

  const browser = await launchBrowser();
  try {
    for (const locale of ["en-US", "zh-CN"]) {
      const words = copy[locale];
      const newPage = async (projectId) => {
        const page = await browser.newPage({ locale, viewport: { width: 1440, height: 1000 } });
        page.setDefaultTimeout(15000);
        page.on("pageerror", (error) => assert.fail(error.message));
        await page.route(/\/assistant\/runtimes(?:\?.*)?$/, (route) => route.fulfill({ json: runtimes }));
        await page.addInitScript(([id, current]) => {
          localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
          localStorage.setItem("opendirector.locale.v1", current);
          localStorage.setItem("opendirector.lastUnifiedFilesystemProject", id);
        }, [projectId, locale]);
        return page;
      };
      const projectId = crypto.randomUUID();
      await api(`/creation/projects/${projectId}/commands`, {
        type: "project.create", projectId, commandId: crypto.randomUUID(),
        payload: { name: "Timing " + projectId.slice(0, 8) },
      });
      const path = `/creation/projects/${projectId}/assistant`;
      const openChat = async (page) => {
        await page.goto(base);
        return openPanel(page);
      };
      const openPanel = async (page) => {
        await page.getByText(words.saved, { exact: true }).waitFor({ state: "attached" }).catch(async (error) => {
          console.error(await page.locator("body").innerText());
          throw error;
        });
        const panel = page.getByRole("complementary", { name: words.panel, exact: true });
        if (!(await panel.isVisible()))
          await page.getByRole("button", { name: words.toolbar, exact: true }).click();
        await panel.getByRole("textbox", { name: words.editor, exact: true }).waitFor();
        return panel;
      };

      const page = await newPage(projectId);
      const panel = await openChat(page);
      const editor = panel.getByRole("textbox", { name: words.editor, exact: true });
      for (const [index, text] of words.messages.entries()) {
        await editor.fill(text);
        await panel.getByRole("button", { name: words.send, exact: true }).click();
        await until(
          () => api(path),
          (value) => value.messages.length === (index + 1) * 2 && value.messages.at(-1)?.status === "complete",
          "Reply must be persisted",
        );
      }
      const stored = await api(path);
      const replies = stored.messages.filter((message) => message.role === "assistant");
      for (const reply of replies) {
        assert.ok(Number.isInteger(reply.durationMs) && reply.durationMs >= 0, JSON.stringify(reply));
        assert.ok(reply.startedAt && reply.finishedAt);
      }
      // Chat: both the earlier reply and the latest reply carry a status and duration.
      const timings = panel.locator(".cw-assistant-turn-timing");
      await until(() => timings.count(), (count) => count === 2, "Both replies show timing");
      const chat = await timings.allTextContents();
      for (const text of chat) assert.match(text, new RegExp(`^${words.done} · ${duration}$`));

      // Trace: same durations, old behaviours intact.
      const conversationId = stored.conversationId;
      const first = stored.messages[0].id;
      const second = stored.messages[2].id;
      const traceUrl = `${base}/?${new URLSearchParams({
        traceProject: projectId, conversation: conversationId, turn: first, runtime: "opencode",
      })}`;
      const traceRequests = [];
      const tracePage = await newPage(projectId);
      tracePage.on("request", (request) => traceRequests.push(request.url()));
      await tracePage.goto(traceUrl);
      const rows = tracePage.locator(".cw-trace-turn");
      await until(() => rows.count(), (count) => count === 2, "Both turns listed");
      const traced = async () => tracePage.locator(".cw-trace-turn-duration").allTextContents();
      await until(traced, (value) => value.length === 2, "Both turns show a duration");
      const strip = (text) => text.split(" · ")[1];
      assert.deepEqual(await traced(), chat.map(strip));
      await tracePage.locator(".cw-trace-turn-meta").first().getByText(words.done, { exact: true }).waitFor();
      assert.equal(await rows.nth(0).evaluate((node) => node.open), true, "Deep link opens its turn");
      assert.equal(await rows.nth(1).evaluate((node) => node.open), false);
      assert.ok(!traceRequests.some((url) => url.includes(`/traces/${second}`)), "Collapsed turn must not load");
      await rows.nth(0).locator(":scope > summary").click();
      assert.equal(await rows.nth(0).evaluate((node) => node.open), false, "Turn collapses");
      await tracePage.getByRole("navigation", { name: words.turns, exact: true })
        .getByRole("button", { name: "2", exact: true }).click();
      assert.equal(await rows.nth(1).evaluate((node) => node.open), true, "Turn nav opens turn 2");
      await until(
        async () => traceRequests.some((url) => url.includes(`/traces/${second}`)),
        Boolean, "Opening a turn loads it",
      );
      await tracePage.reload();
      await until(traced, (value) => value.length === 2, "Durations survive reload");
      assert.deepEqual(await traced(), chat.map(strip));
      await tracePage.close();

      // Legacy turns recorded before timing: nothing invented in Chat, "Unavailable" in Trace.
      const legacyTrace = await newPage(projectId);
      await legacyTrace.route(/\/assistant\/conversations\/[^/]+\/trace$/, async (route) => {
        await respondWithoutTiming(route);
      });
      await legacyTrace.goto(traceUrl);
      await until(() => legacyTrace.locator(".cw-trace-turn-duration").allTextContents(),
        (value) => value.length === 2 && value.every((text) => text === words.unavailable),
        "Legacy turns show Unavailable");
      await legacyTrace.close();
      // Same tab (one editor tab per project): reload with the stored turns stripped of timing.
      await page.route(new RegExp(`/projects/${projectId}/assistant$`), respondWithoutTiming);
      await page.reload();
      const legacyPanel = await openPanel(page);
      await legacyPanel.getByText(words.reply, { exact: true }).first().waitFor();
      assert.equal(await legacyPanel.locator(".cw-assistant-turn-timing").count(), 0);
      // Stopped and interrupted replies: Chat shows the bare duration beside the panel's own status line.
      await page.unroute(new RegExp(`/projects/${projectId}/assistant$`), respondWithoutTiming);
      const ended = [["interrupted", 820], ["stopped", 3100]];
      await page.route(new RegExp(`/projects/${projectId}/assistant$`), async (route) => {
        if (route.request().method() !== "GET") return route.continue().catch(() => {});
        try {
          const response = await route.fetch();
          const body = await response.json();
          const assistant = body.messages.filter((message) => message.role === "assistant");
          for (const [index, [status, durationMs]] of ended.entries())
            Object.assign(assistant[index], { status, durationMs });
          await route.fulfill({ status: response.status(), json: body });
        } catch {
          await route.continue().catch(() => {});
        }
      });
      await page.reload();
      const endedPanel = await openPanel(page);
      const endedTimings = endedPanel.locator(".cw-assistant-turn-timing");
      await until(() => endedTimings.allTextContents(), (value) => value.length === 2, "Ended replies show timing");
      assert.deepEqual(await endedTimings.allTextContents(), ["820 ms", "3.1 s"]);
      assert.equal(await endedPanel.getByText(words.interrupted, { exact: true }).count(), 1);
      assert.equal(await endedPanel.getByText(words.stopped, { exact: true }).count(), 1);
      assert.equal(await endedPanel.getByText(words.done, { exact: false }).count(), 0, "Ended replies are not labelled Completed");
      await page.close();
    }
    console.log("assistant turn timing browser check passed");
  } finally {
    await browser.close();
  }
});

test("assistant_revision", async () => {
  const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
  const headers = {
    "X-OpenDirector-Request": "1",
    "X-OpenDirector-Session": crypto.randomUUID(),
  };
  async function api(path, value) {
    const response = await fetch(base + "/api" + path, {
      headers: { ...headers, "Content-Type": "application/json" },
      ...(value ? { method: "POST", body: JSON.stringify(value) } : {}),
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
  const health = await api("/creation-test-health");
  assert.equal(health.isolated, true);
  assert.equal(health.assistantFixture, true);
  const projectId = crypto.randomUUID();
  await api(`/creation/projects/${projectId}/commands`, {
    type: "project.create",
    projectId,
    commandId: crypto.randomUUID(),
    payload: { name: `修订 ${crypto.randomUUID().slice(0, 8)}` },
  });
  const path = `/creation/projects/${projectId}/assistant`;

  const browser = await launchBrowser();
  try {
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1440, height: 1000 },
    });
    page.setDefaultTimeout(15000);
    const errors = [];
    page.on("pageerror", (error) => errors.push(error.message));
    await page.route(/\/assistant\/runtimes(?:\?.*)?$/, (route) =>
      route.fulfill({
        json: [
          {
            id: "default",
            label: "Default",
            group: "default",
            modelSource: "settings",
            available: true,
            status: "ready",
            modelOverride: false,
            supportsSkills: true,
          },
        ],
      }),
    );
    await page.addInitScript((id) => {
      localStorage.setItem("opendirector.lastUnifiedFilesystemProject", id);
      localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
      localStorage.setItem("opendirector.locale.v1", "zh-CN");
    }, projectId);
    await page.goto(base);
    await page.getByText("已保存到本机", { exact: true }).waitFor({ state: "attached" });
    headers["X-OpenDirector-Client-Partition"] = await page.evaluate(() =>
      localStorage.getItem("opendirector.clientPartition.v1") ?? "");
    const panel = page.getByRole("complementary", { name: "AI 对话", exact: true });
    const editor = panel.getByRole("textbox", { name: "消息内容", exact: true });
    const editorText = async () =>
      (await editor.textContent()).replaceAll("\u200b", "");
    await page.locator('[data-testid="canvas-workspace"][aria-busy="false"]').waitFor();
    const openChat = page.getByRole("button", {
      name: "与 AI 对话",
      exact: true,
      expanded: false,
    });
    if (await openChat.isVisible()) await openChat.click();
    await editor.waitFor();
    await until(
      () => api(path),
      (value) => !!value.modelSelections.agent,
      "Default model must be saved",
    );

    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("第一版：海边短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await panel.getByText("已收到创作要求。", { exact: false }).waitFor();
    const streaming = await until(
      () => api(path),
      (value) => value.messages.at(-1)?.status === "streaming",
      "Reply must stream",
    );
    const original = streaming.messages[0].id;

    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    await until(
      () => api(path),
      (value) =>
        value.messages.at(-1)?.status === "stopped" &&
        value.activeTurnId === undefined,
      "Stop must persist",
    );
    await panel.getByText("已停止回复", { exact: true }).waitFor();
    const editButton = panel.getByRole("button", { name: "编辑并重发", exact: true });
    await editButton.waitFor();
    assert.equal(await panel.getByRole("button", { name: "编辑并重发", exact: true }).count(), 1);

    await editButton.click();
    await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true }).waitFor();
    assert.equal(await editorText(), "第一版：海边短片");

    await panel.getByRole("button", { name: "取消编辑", exact: true }).click();
    assert.equal(await editorText(), "");
    assert.equal(await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true }).count(), 0);

    await editButton.click();
    await editor.fill("第二版：森林");
    const saved = await api(path);
    const revisionKey = `opendirector.chat.revision.${saved.conversationId}`;
    const turns = new RegExp(`${path}/turns$`);
    const assistant = new RegExp(`${path}(?:\\?.*)?$`);
    let failedAttempt;
    const failTurns = async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      failedAttempt = route.request().postDataJSON();
      await route.fulfill({ status: 502, json: { detail: "gateway restarted" } });
    };
    await page.route(turns, failTurns);
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    const stored = await until(
      () => page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      (value) => value === failedAttempt?.id,
      "An unconfirmed edit keeps its pending turn id",
    );
    assert.equal(stored, failedAttempt.id, "the pending turn id survives the failed attempt");
    await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true }).waitFor();
    await page.unroute(turns, failTurns);

    await editor.fill("第二版：森林短片");
    await page.route(assistant, (route) => route.fulfill({ status: 502, json: { detail: "read failed" } }), { times: 1 });
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await panel.getByRole("alert").waitFor();
    await until(() => api(path), (value) => value.draft === "第二版：森林短片",
      "an edited revision must still autosave after a failed retry read");
    await api("/creation-test-assistant-gate", { open: true });
    const submit = page.waitForRequest(
      (request) =>
        request.method() === "POST" &&
        request.url().endsWith(`${path}/turns`),
    );
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    const body = (await submit).postDataJSON();
    assert.equal(body.id, failedAttempt.id, "the retry reuses the pending turn id");
    assert.equal(body.revisionOf, original, "the edit names the stopped turn");
    assert.equal(typeof body.expectedRevision, "number", "the edit carries the conversation revision");
    assert.equal(body.text, "第二版：森林短片");
    await until(
      () => page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      (value) => value === null,
      "Acceptance clears the pending turn id",
    );

    const revised = await until(
      () => api(path),
      (value) =>
        value.messages.length === 4 &&
        value.messages.at(-1)?.status === "complete",
      "The revised attempt must finish",
    );
    assert.deepEqual(
      revised.messages.map((message) => message.text),
      ["第一版：海边短片", "已收到创作要求。", "第二版：森林短片", "已收到创作要求。这是隔离测试回复。"],
      "both attempts stay in history",
    );
    assert.equal(revised.messages[2].revisionOf, original);
    const contexts = (await api("/creation-test-health")).assistantContexts;
    const seen = JSON.stringify(contexts.at(-1));
    assert.ok(seen.includes("第二版：森林短片"), "the revised text reaches the runtime");
    assert.ok(!seen.includes("第一版：海边短片"), "the replaced request leaves the active path");
    assert.equal(
      await panel.getByRole("button", { name: "编辑并重发", exact: true }).count(),
      0,
      "a completed reply cannot be revised",
    );

    // The POST can be committed by the server while its response never reaches
    // this client (a reload or a dropped stream). Retrying must re-read the
    // conversation and attach to that turn, not post the same turn again.
    await api("/creation-test-assistant-gate", { open: false });
    await editor.fill("第三版：沙漠短片");
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => api(path),
      (value) => value.messages.at(-1)?.status === "streaming",
      "Third turn must stream",
    );
    await panel.getByRole("button", { name: "停止回复", exact: true }).click();
    await until(
      () => api(path),
      (value) => value.messages.at(-1)?.status === "stopped" && value.activeTurnId === undefined,
      "Third turn stop must persist",
    );
    const editThird = panel.getByRole("button", { name: "编辑并重发", exact: true });
    await editThird.waitFor();
    await editThird.click();
    await editor.fill("第四版：雪山短片");
    await api("/creation-test-assistant-gate", { open: true });

    const browserSession = await page.evaluate(() =>
      sessionStorage.getItem("opendirector.session.v1"),
    );
    assert.ok(browserSession, "the browser owns a session");
    let committedBody;
    let turnPosts = 0;
    const commitTurn = async (body) => {
      const response = await fetch(base + "/api" + path + "/turns", {
        method: "POST",
        headers: {
          ...headers,
          "X-OpenDirector-Session": browserSession,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      });
      if (!response.ok) assert.fail(await response.text());
      await response.text();
    };
    const commitWithoutResponse = async (route) => {
      if (route.request().method() !== "POST") return route.fallback();
      turnPosts += 1;
      committedBody = route.request().postDataJSON();
      await commitTurn(committedBody);
      await route.abort("failed");
    };
    await page.route(turns, commitWithoutResponse);
    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => api(path),
      (value) =>
        value.messages.some((message) => message.text === "第四版：雪山短片") &&
        value.messages.at(-1)?.status === "complete" &&
        value.activeTurnId === undefined,
      "The server commits the turn the client never saw",
    );
    assert.equal(turnPosts, 1);
    assert.equal(
      await page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      committedBody.id,
      "the lost response keeps the pending turn id",
    );
    await page.unroute(turns, commitWithoutResponse);

    // The turn can also finish between the preflight GET (which reports it
    // active) and the attach request. Attach then ends immediately; the client
    // must re-read the saved conversation instead of restoring the preflight
    // snapshot, which does not have the final reply yet.
    const live = await api(path);
    let assistantReads = 0;
    const stalePreflight = async (route) => {
      if (route.request().method() !== "GET") return route.fallback();
      assistantReads += 1;
      // The first attach fails before its start frame, the next recovery read
      // fails, and the retry finally reads the live conversation after attach.
      if (assistantReads === 3) return route.abort("failed");
      if (assistantReads === 5) return route.fallback();
      await route.fulfill({
        json: { ...live, activeTurnId: committedBody.id, messages: live.messages.slice(0, -1) },
      });
    };
    await page.route(assistant, stalePreflight);
    let eventReads = 0;
    const failFirstAttach = async (route) => {
      eventReads += 1;
      if (eventReads === 1) return route.abort("failed");
      return route.fallback();
    };
    const events = new RegExp(`${path}/turns/[^/]+/events(?:\\?.*)?$`);
    await page.route(events, failFirstAttach);

    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => Promise.resolve(eventReads),
      (value) => value === 1,
      "The attach request is attempted",
    );
    await until(
      () => panel.getByRole("alert").count(),
      (count) => count === 1,
      "The attach failure is reported",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      await page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      committedBody.id,
      "The attach failure keeps the pending turn id",
    );
    await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true })
      .waitFor();
    assert.equal(turnPosts, 1, "The attach failure must not post the turn again");

    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await until(
      () => Promise.resolve(assistantReads),
      (value) => value === 3,
      "The recovery read is attempted",
    );
    await until(
      () => panel.getByRole("alert").count(),
      (count) => count === 1,
      "The failed recovery read is reported",
    );
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(
      await page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      committedBody.id,
      "The failed recovery read keeps the pending turn id",
    );
    await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true })
      .waitFor();
    assert.equal(turnPosts, 1, "The failed recovery read must not post the turn again");

    await panel.getByRole("button", { name: "发送消息", exact: true }).click();
    await panel.getByText("正在编辑已停止的消息，发送后会作为新的尝试。", { exact: true })
      .waitFor({ state: "hidden" });
    assert.equal(
      await panel.getByRole("alert").count(),
      0,
      "attaching to the committed turn clears the lost-response error",
    );
    await until(
      () => page.evaluate((key) => sessionStorage.getItem(key), revisionKey),
      (value) => value === null,
      "Attaching to the committed turn clears the pending id",
    );
    const recovered = await until(
      () => api(path),
      (value) => value.messages.length === 8 && value.messages.at(-1)?.status === "complete",
      "The committed revision is read back",
    );
    assert.equal(turnPosts, 1, "the retry must not post the turn again");
    assert.equal(
      recovered.messages.filter((message) => message.text === "第四版：雪山短片").length,
      1,
      "the committed revision appears once",
    );
    assert.equal(recovered.messages[6].revisionOf, recovered.messages[4].id);
    const reply = "已收到创作要求。这是隔离测试回复。";
    await panel.getByText(reply, { exact: true }).nth(1).waitFor();
    assert.equal(
      await panel.getByText(reply, { exact: true }).count(),
      2,
      "the final reply of the turn that ended during attach is shown",
    );
    assert.equal(
      assistantReads,
      5,
      "the retry attaches again and re-reads the conversation",
    );
    assert.equal(eventReads, 3, "each retry makes one attach request");
    await page.unroute(assistant, stalePreflight);
    await page.unroute(events, failFirstAttach);

    const send = panel.getByRole("button", { name: "发送消息", exact: true });
    const ordinary = [];
    const openHistory = async () => {
      await panel.getByRole("button", { name: "历史会话", exact: true }).click();
      await panel.locator(".cw-assistant-session-row").first().waitFor();
      await page.keyboard.press("Escape");
    };
    page.on("request", (request) => {
      if (request.method() === "POST" && turns.test(request.url())) ordinary.push(request.postDataJSON());
    });
    await editor.fill("Result card: timeline");
    await page.route(turns, commitWithoutResponse, { times: 1 });
    await send.click();
    await panel.getByRole("alert").waitFor();
    await openHistory();
    assert.equal((await api(path)).draft, "", "history must not restore an already submitted draft");
    await send.click();
    await panel.getByText("Timeline created.", { exact: true }).first().waitFor();
    await send.waitFor();
    assert.equal(ordinary.length, 1, "retrying a committed ordinary turn must not post again");
    const project = await api(`/creation/projects/${projectId}`);
    assert.equal(project.canvasItems.filter(item => item.kind === "timeline").length, 1);
    assert.equal(await editorText(), "");
    await editor.fill("Result card: timeline");
    await page.evaluate(() => {
      const set = Storage.prototype.setItem;
      Storage.prototype.setItem = function (key, value) {
        if (key.startsWith("opendirector.chat.send.")) throw new DOMException("Quota exceeded", "QuotaExceededError");
        set.call(this, key, value);
      };
    });
    await page.route(turns, failTurns, { times: 1 });
    await send.click();
    await panel.getByRole("alert").waitFor();
    assert.notEqual(ordinary[1].id, ordinary[0].id, "a deliberate repeat starts a new turn");
    await send.click();
    await panel.getByText("Timeline created.", { exact: true }).nth(1).waitFor();
    assert.equal(ordinary[2].id, ordinary[1].id, "an uncommitted retry keeps the original ID");

    await editor.fill("First draft");
    await page.route(turns, commitWithoutResponse, { times: 1 });
    await send.click();
    await panel.getByRole("alert").waitFor();
    await editor.fill("Changed draft");
    await send.click();
    await until(() => api(path), (value) => value.messages.some((item) => item.text === "Changed draft"),
      "the edited request must reach the server");
    assert.notEqual(ordinary[4].id, ordinary[3].id);
    await send.waitFor();
    await editor.fill("Result card: timeline");
    await page.route(turns, failTurns, { times: 1 });
    await send.click();
    await panel.getByRole("alert").waitFor();
    await editor.press("End");
    await editor.press("x");
    await editor.press("Backspace");
    assert.equal(await editorText(), "Result card: timeline");
    await page.route(assistant, async (route) => {
      const stale = await route.fetch();
      await commitTurn(failedAttempt);
      await route.fulfill({ response: stale });
    }, { times: 1 });
    const retry = page.waitForResponse((response) => turns.test(response.url()));
    await send.click();
    await retry;
    await send.waitFor();
    assert.equal(ordinary.at(-1).id, failedAttempt.id);
    await openHistory();
    assert.equal((await api(path)).draft, "", "a late first commit must not be overwritten by its retry");
    await send.click();
    await panel.getByText("Timeline created.", { exact: true }).nth(2).waitFor();
    assert.equal(await editorText(), "");
    await editor.fill("Restore after reload");
    await page.route(turns, commitWithoutResponse, { times: 1 });
    await send.click();
    await panel.getByRole("alert").waitFor();
    await openHistory();
    await page.reload();
    await page.locator('[data-testid="canvas-workspace"][aria-busy="false"]').waitFor();
    if (await openChat.isVisible()) await openChat.click();
    await panel.getByText("Restore after reload", { exact: true }).first().waitFor();
    assert.equal(await editorText(), "", "reload recovers the saved turn without restoring its submitted text");
    const reloaded = await api(`/creation/projects/${projectId}`);
    assert.equal(reloaded.canvasItems.filter(item => item.kind === "timeline").length, 3);
    await editor.fill("A new unsent draft");
    await openHistory();
    assert.equal((await api(path)).draft, "A new unsent draft");
    assert.deepEqual(errors, [], `page errors: ${errors.join("; ")}`);
    console.log(JSON.stringify({ passed: true, checks: 37 }));
  } finally {
    await browser.close();
  }
});
