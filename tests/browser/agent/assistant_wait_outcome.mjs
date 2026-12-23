import assert from "node:assert/strict";
import { launchBrowser } from "../engine.mjs";

const base = process.env.CREATION_WEB_URL ?? "http://127.0.0.1:5179";
const browser = await launchBrowser();
const page = await browser.newPage({ locale: "en-US", viewport: { width: 900, height: 900 } });
page.setDefaultTimeout(10000);
const errors = [];
page.on("pageerror", (error) => errors.push(error.message));
const tools = [
  {
    id: "cli:1", name: "opendirector job wait", textOffset: 0, status: "complete",
    arguments: { type: "job.status", waitSeconds: 60, until: "all" },
    waitOutcome: { kind: "job.status", settled: false, satisfied: false, until: "all", waitSeconds: 60, statuses: { running: 2 } },
  },
  {
    id: "cli:2", name: "opendirector job wait", textOffset: 0, status: "complete",
    arguments: { type: "job.status", waitSeconds: 60, until: "any" },
    waitOutcome: { kind: "job.status", settled: false, satisfied: true, until: "any", waitSeconds: 60, statuses: { succeeded: 1, running: 1 } },
  },
  {
    id: "cli:3", name: "opendirector query", textOffset: 0, status: "complete",
    arguments: { type: "job.status", waitSeconds: 0 },
    waitOutcome: { kind: "job.status", settled: false, satisfied: true, until: "all", waitSeconds: 0, statuses: { running: 1 } },
  },
  {
    id: "cli:4", name: "opendirector job wait", textOffset: 0, status: "complete",
    arguments: { type: "job.status", waitSeconds: 60, until: "all" },
    waitOutcome: { kind: "job.status", settled: true, satisfied: true, until: "all", waitSeconds: 60, statuses: { succeeded: 2 } },
  },
  { id: "cli:5", name: "opendirector project show", textOffset: 0, status: "complete" },
];
const reply = { id: "reply", role: "assistant", status: "complete", text: "Both images are ready.", tools };
const streamingReply = { ...reply, status: "streaming", text: "" };
const expected = {
  "en-US": {
    streamingSummary: "5/5 complete · 1 wait not finished · 2 with jobs still running",
    terminalSummary: "5/5 complete",
    unsettled: "Not finished",
    jobsRunning: "Jobs running",
    done: "Complete",
  },
  "zh-CN": {
    streamingSummary: "5/5 已完成 · 1 次等待未结束 · 2 次返回时仍有任务运行",
    terminalSummary: "5/5 已完成",
    unsettled: "未结束",
    jobsRunning: "仍有任务运行",
    done: "已完成",
  },
};
const mount = (value, locale) => page.evaluate(async ({ value, locale }) => {
  if (window.replyFixture) window.replyFixture.unmount();
  const { mountReply } = await import("/tests/browser/assistant_activity_fixture.tsx");
  window.replyFixture = mountReply(document.getElementById("activity-test"));
  window.replyFixture.render(value, false, locale);
}, { value, locale });
const renderInPlace = (value, locale) => page.evaluate(({ value, locale }) => {
  window.__historyNode = document.querySelector(".cw-chat-execution-history");
  window.__waitOutcomesBefore = JSON.stringify(value.tools.map((tool) => tool.waitOutcome ?? null));
  window.__transitionValue = value;
  window.replyFixture.render(value, false, locale);
}, { value, locale });
const openDetails = async () => {
  const history = page.locator(".cw-chat-execution-history");
  if (await history.getAttribute("open") === null) await history.locator(":scope > summary").click();
  const segments = page.locator(".cw-chat-segments > .cw-chat-segment");
  await segments.first().waitFor();
  assert.equal(await segments.count(), 1);
  const segment = segments.first();
  if (await segment.getAttribute("open") === null) await segment.locator(":scope > summary").click();
  const records = segment.locator(".cw-chat-segment-calls > details");
  await records.first().waitFor();
  return { history, records };
};
const assertStreamingState = async (locale, text) => {
  const history = page.locator(".cw-chat-execution-history");
  await history.locator(":scope > summary .cw-chat-long").getByText(text.streamingSummary, { exact: true }).waitFor();
  const { records } = await openDetails();
  assert.equal(await records.count(), 5);
  assert.equal(await page.locator(".cw-chat-execution-history .cw-chat-execution-history").count(), 0);
  await records.first().locator(":scope > summary small").getByText(text.unsettled, { exact: true }).waitFor();
  assert.deepEqual(await records.evaluateAll((items) => items.map((item) => item.className)), [
    "cw-chat-activity is-unsettled",
    "cw-chat-activity is-jobs-running",
    "cw-chat-activity is-jobs-running",
    "cw-chat-activity is-complete",
    "cw-chat-activity is-complete",
  ]);
  assert.deepEqual(await records.locator(":scope > summary small").allInnerTexts(),
    [text.unsettled, text.jobsRunning, text.jobsRunning, text.done, text.done]);
  const other = locale === "en-US" ? expected["zh-CN"] : expected["en-US"];
  assert.equal(await page.getByText(other.unsettled, { exact: true }).count(), 0);
  assert.equal(await page.getByText(other.jobsRunning, { exact: true }).count(), 0);
};
const assertTerminalRows = async (text, records) => {
  assert.equal(await page.locator(".cw-chat-execution-history .cw-chat-execution-history").count(), 0);
  assert.equal(await records.count(), 5);
  assert.deepEqual(await records.evaluateAll((items) => items.map((item) => item.className)),
    Array(5).fill("cw-chat-activity is-complete"));
  assert.deepEqual(await records.locator(":scope > summary small").allInnerTexts(), Array(5).fill(text.done));
  assert.equal(await page.getByText(text.unsettled, { exact: true }).count(), 0);
  assert.equal(await page.getByText(text.jobsRunning, { exact: true }).count(), 0);
};
try {
  await page.goto(base + "/tests/browser/assistant_activity.html");
  for (const [locale, text] of Object.entries(expected)) {
    for (const status of ["complete", "interrupted"]) {
      await mount({ ...reply, status }, locale);
      const history = page.locator(".cw-chat-execution-history");
      await history.locator(":scope > summary .cw-chat-long").getByText(text.terminalSummary, { exact: true }).waitFor();
      const { records } = await openDetails();
      await assertTerminalRows(text, records);
    }

    await mount(streamingReply, locale);
    await assertStreamingState(locale, text);

    for (const status of ["complete", "interrupted"]) {
      await mount(streamingReply, locale);
      await assertStreamingState(locale, text);
      await renderInPlace({ ...reply, status }, locale);
      const history = page.locator(".cw-chat-execution-history");
      await history.locator(":scope > summary .cw-chat-long").getByText(text.terminalSummary, { exact: true }).waitFor();
      await page.waitForFunction(() => {
        const node = document.querySelector(".cw-chat-execution-history");
        return node !== null && !node.hasAttribute("open");
      });
      const state = await page.evaluate(() => ({
        sameNode: window.__historyNode === document.querySelector(".cw-chat-execution-history"),
        waitOutcomesBefore: window.__waitOutcomesBefore,
        waitOutcomesAfter: JSON.stringify(window.__transitionValue.tools.map((tool) => tool.waitOutcome ?? null)),
      }));
      assert.equal(state.sameNode, true);
      assert.equal(state.waitOutcomesAfter, state.waitOutcomesBefore);
      assert.match(state.waitOutcomesAfter, /"settled":false/);
      const { records } = await openDetails();
      await assertTerminalRows(text, records);
    }
  }
  assert.deepEqual(errors, []);
  console.log("assistant wait outcome: streaming waits shown and terminal replies converged in en-US and zh-CN");
} finally {
  await page.evaluate(() => window.replyFixture?.unmount()).catch(() => {});
  await browser.close();
}
