import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const api = process.env.CREATION_API_URL ?? "http://127.0.0.1:8019";
const headers = { "X-OpenDirector-Request": "1", "Content-Type": "application/json" };

async function call(path, body) {
  const response = await fetch(api + path, {
    headers,
    ...(body ? { method: "POST", body: JSON.stringify(body) } : {}),
  });
  assert.ok(response.ok, await response.clone().text());
  return response.json();
}

async function dragSnapshot(page, selectors, points = []) {
  return page.evaluate(({ selectors, points }) => {
    const drag = [];
    const noDrag = [];
    for (const element of document.querySelectorAll("*")) {
      const style = getComputedStyle(element);
      const region = (style.getPropertyValue("-webkit-app-region") || style.appRegion || "").trim();
      if (region !== "drag" && region !== "no-drag") continue;
      if (style.display === "none" || style.visibility === "hidden" || style.visibility === "collapse") continue;
      const rect = element.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) continue;
      (region === "drag" ? drag : noDrag).push(rect);
    }
    const contains = (rect, x, y) =>
      x >= rect.left && x <= rect.right && y >= rect.top && y <= rect.bottom;
    const at = (x, y) => ({
      x,
      y,
      drag: drag.some((rect) => contains(rect, x, y)) && !noDrag.some((rect) => contains(rect, x, y)),
      dragRegion: drag.some((rect) => contains(rect, x, y)),
      noDragRegion: noDrag.some((rect) => contains(rect, x, y)),
    });
    const elements = {};
    for (const selector of selectors) {
      const element = document.querySelector(selector);
      if (!element) {
        elements[selector] = null;
        continue;
      }
      const rect = element.getBoundingClientRect();
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      const hit = document.elementFromPoint(x, y);
      elements[selector] = {
        ...at(x, y),
        appRegion: (getComputedStyle(element).getPropertyValue("-webkit-app-region") || "").trim(),
        hit: Boolean(hit) && (hit === element || element.contains(hit)),
        rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
      };
    }
    return {
      elements,
      points: Object.fromEntries(points.map(([name, x, y]) => [name, at(x, y)])),
    };
  }, { selectors, points });
}

async function realClick(page, locator) {
  const box = await locator.boundingBox();
  assert.ok(box, "target must have a visible box");
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.down();
  await page.mouse.up();
}

async function waitForWorkspaceReady(page, platform, pageErrors) {
  try {
    await page.waitForFunction(() => {
      const workspace = document.querySelector('.cw-workspace[data-desktop-sidebar="open"][aria-busy="false"]');
      const saved = document.querySelector(".cw-save-status i.saved");
      return Boolean(workspace && saved);
    }, null, { timeout: 15000 });
  } catch (error) {
    const state = await page.evaluate(() => {
      const workspace = document.querySelector(".cw-workspace");
      const status = document.querySelector(".cw-save-status");
      return {
        url: location.href,
        workspace: workspace
          ? {
              sidebar: workspace.getAttribute("data-desktop-sidebar"),
              busy: workspace.getAttribute("aria-busy"),
              editMode: workspace.getAttribute("data-edit-mode"),
              mode: workspace.getAttribute("data-workspace-mode"),
            }
          : null,
        statusText: status?.textContent?.trim() ?? null,
        statusHtml: status?.outerHTML ?? null,
        bodySnippet: document.body?.innerText?.slice(0, 800) ?? "",
      };
    }).catch((evalError) => ({ evalError: String(evalError) }));
    throw new Error(
      `${platform}: workspace did not become ready with saved status: ${JSON.stringify({ ...state, pageErrors })}`,
      { cause: error },
    );
  }
  const statusText = (await page.locator(".cw-save-status").textContent())?.trim();
  const workspaceState = await page.locator(".cw-workspace").evaluate((workspace) => ({
    sidebar: workspace.getAttribute("data-desktop-sidebar"),
    busy: workspace.getAttribute("aria-busy"),
    editMode: workspace.getAttribute("data-edit-mode"),
  }));
  assert.equal(
    workspaceState.sidebar,
    "open",
    `${platform}: desktop sidebar must be open (${JSON.stringify(workspaceState)})`,
  );
  assert.equal(
    workspaceState.busy,
    "false",
    `${platform}: workspace must finish loading (${JSON.stringify(workspaceState)})`,
  );
  assert.equal(
    workspaceState.editMode,
    "edit",
    `${platform}: project must open in edit mode, not preview (${JSON.stringify(workspaceState)})`,
  );
  assert.equal(statusText, "已保存到本机", `${platform}: expected saved status in zh-CN (${statusText})`);
}

assert.equal((await call("/api/creation-test-health")).isolated, true);
const browser = await launchBrowser();
try {
  for (const platform of ["win32", "darwin"]) {
    const projectId = crypto.randomUUID();
    await call(`/api/creation/projects/${projectId}/commands`, {
      projectId,
      commandId: crypto.randomUUID(),
      type: "project.create",
      payload: { name: `Desktop drag regions ${platform} ${projectId.slice(0, 8)}` },
    });
    const page = await browser.newPage({
      locale: "zh-CN",
      viewport: { width: 1440, height: 960 },
    });
    const pageErrors = [];
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    try {
      page.setDefaultTimeout(15000);
      await page.addInitScript((platform) => {
        localStorage.setItem("opendirector.locale.v1", "zh-CN");
        localStorage.setItem("opendirector.modelSetup.v1", "dismissed");
        localStorage.setItem("opendirector.desktop.sidebar.v1", "open");
        window.opendirectorDesktop = { registerSession() {}, setLocale() {}, setExporting() {} };
        const mark = () => {
          document.documentElement.dataset.desktopPlatform = platform;
          document.documentElement.dataset.desktopChrome = "";
        };
        if (document.documentElement) mark();
        else window.addEventListener("DOMContentLoaded", mark, { once: true });
      }, platform);
      await page.goto(`${base}/ai-tool/ai-canvas/${projectId}?creation=unified`);
      await waitForWorkspaceReady(page, platform, pageErrors);

      const closed = await dragSnapshot(page, [".od-project-sidebar", ".cw-topbar"]);
      assert.equal(closed.elements[".od-project-sidebar"].appRegion, "drag");
      assert.equal(closed.elements[".cw-topbar"].appRegion, "drag");

      await realClick(page, page.locator(".od-sidebar-settings .cw-icon-button"));
      const settings = page.locator("dialog#settings-dialog[open]");
      await settings.waitFor();
      const navButtons = settings.locator(".cw-settings-navigation button");
      assert.equal(await navButtons.count(), 3);

      const selectors = [
        "dialog#settings-dialog[open]",
        ".cw-settings-navigation button:nth-child(1)",
        ".cw-settings-navigation button:nth-child(2)",
        ".cw-settings-navigation button:nth-child(3)",
        ".cw-settings-close",
      ];
      const open = await dragSnapshot(page, selectors);
      for (const selector of selectors) {
        const item = open.elements[selector];
        assert.ok(item, `${platform}: ${selector} must exist`);
        assert.equal(item.hit, true, `${platform}: ${selector} must be the topmost element at its center`);
        assert.equal(
          item.drag,
          false,
          `${platform}: ${selector} must not fall inside a native drag region (${JSON.stringify(item)})`,
        );
      }
      for (const selector of selectors) {
        assert.equal(
          open.elements[selector].appRegion,
          "no-drag",
          `${platform}: ${selector} must opt out of native drag`,
        );
      }

      const clickCategory = async (name, current) => {
        await realClick(page, settings.getByRole("button", { name, exact: true }));
        await page.waitForFunction(
          (current) =>
            document.querySelector(".cw-settings-navigation button[aria-current='page']")?.textContent?.trim() ===
            current,
          current,
        );
      };
      await clickCategory("通用", "通用");
      await clickCategory("模型接入", "模型接入");
      await clickCategory("关于", "关于");
      await clickCategory("模型接入", "模型接入");

      await realClick(page, settings.locator(".cw-settings-close"));
      await settings.waitFor({ state: "hidden" });

      const restored = await dragSnapshot(page, [".od-project-sidebar", ".cw-topbar"]);
      assert.equal(restored.elements[".od-project-sidebar"].appRegion, "drag");
      assert.equal(restored.elements[".cw-topbar"].appRegion, "drag");

      await realClick(page, page.locator('.cw-rail button[aria-haspopup="dialog"]'));
      await page.locator(".cw-lib-overlay").waitFor();
      const library = await dragSnapshot(
        page,
        [".cw-lib-overlay", '.cw-lib-overlay [role="tab"]'],
        [[".cw-lib-overlay-sidebar-point", 120, 300]],
      );
      assert.equal(library.elements[".cw-lib-overlay"].appRegion, "no-drag");
      assert.equal(library.elements[".cw-lib-overlay"].drag, false);
      assert.equal(library.elements['.cw-lib-overlay [role="tab"]'].drag, false);
      assert.equal(library.points[".cw-lib-overlay-sidebar-point"].drag, false);
      await page.mouse.click(120, 300);
      await page.locator(".cw-lib-overlay").waitFor({ state: "hidden" });

      const projectRow = page.locator(".od-sidebar-project-row").first();
      await projectRow.hover();
      await realClick(page, projectRow.locator(".od-sidebar-project-more"));
      await page.locator(".od-sidebar-project-menu button").waitFor();
      await realClick(page, page.locator(".od-sidebar-project-menu button"));
      const projectDialog = page.locator("dialog.cw-project-dialog[open]");
      await projectDialog.waitFor();
      const projectSnapshot = await dragSnapshot(page, ["dialog.cw-project-dialog[open]"]);
      assert.equal(projectSnapshot.elements["dialog.cw-project-dialog[open]"].appRegion, "no-drag");
      assert.equal(projectSnapshot.elements["dialog.cw-project-dialog[open]"].drag, false);
      await realClick(page, projectDialog.getByRole("button", { name: "取消", exact: true }));
      await projectDialog.waitFor({ state: "hidden" });
    } finally {
      await page.close();
    }
  }
  console.log("Desktop drag regions stay off settings dialogs, project dialogs and full-window overlays");
} finally {
  await browser.close();
}
