import assert from "node:assert/strict";
import test from "node:test";
// @ts-expect-error -- plain JS extension loaded by Pi's jiti loader
import piCompactionExtension, { buildSummaryPrompt } from "../../../packages/core/src/opendirector/agent/pi_compaction.js";
import { attachChat, type ChatEvent } from "../../../apps/web/src/backend/chat.ts";
import { nextCompactingNow } from "../../../apps/web/src/features/assistant/compactionState.ts";

// Pi Compaction

type CompactionHandler = (event: any, ctx: any) => Promise<any>;

function captureHandler(): CompactionHandler {
  let handler: CompactionHandler | undefined;
  const register = piCompactionExtension as (pi: { on: (name: string, callback: CompactionHandler) => void }) => void;
  register({
    on(name, callback) {
      if (name === "session_before_compact") handler = callback;
    },
  });
  assert.equal(typeof handler, "function");
  return handler!;
}

function preparation(overrides = {}) {
  return {
    firstKeptEntryId: "entry-42",
    tokensBefore: 120000,
    isSplitTurn: false,
    previousSummary: "Previous checkpoint with old details.",
    messagesToSummarize: [
      { role: "user", content: [{ type: "text", text: "Create the opening scene" }] },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Editing the script." },
          { type: "toolCall", name: "edit", arguments: { path: "/project/script.md" } },
        ],
      },
      {
        role: "toolResult",
        content: [{ type: "text", text: "updated" }],
      },
      {
        role: "assistant",
        content: [
          { type: "toolCall", name: "read", arguments: { path: "/project/notes.md" } },
          { type: "toolCall", name: "write", arguments: { path: "/project/script.md" } },
        ],
      },
    ],
    turnPrefixMessages: [],
    fileOps: {
      read: new Set(["/project/notes.md", "/project/script.md"]),
      edited: new Set(["/project/script.md"]),
      written: new Set(),
    },
    settings: { enabled: true, reserveTokens: 16384, keepRecentTokens: 20000 },
    ...overrides,
  };
}

function captureContext(response: any, model: any = { id: "model-1", maxTokens: 32000 }): { calls: any[]; ctx: any } {
  const calls: any[] = [];
  return {
    calls,
    ctx: {
      model,
      modelRegistry: {
        streamSimple(streamModel: any, context: any, options: any) {
          calls.push({ model: streamModel, context, options });
          return {
            async result() {
              return response;
            },
          };
        },
      },
    },
  };
}

test("Pi Compaction — preparation", async () => {
  // rewrites a bounded fresh summary through streamSimple and preserves file operations
  {
    const { calls, ctx } = captureContext({
      stopReason: "stop",
      content: [{ type: "text", text: "## Goal\nFinish the video." }],
      usage: { input: 100, output: 20 },
    });
    const handler = captureHandler();
    const result = await handler({
      preparation: preparation({
        messagesToSummarize: [
          { role: "user", content: [{ type: "text", text: "Create the opening scene" }] },
          { role: "assistant", content: "Plain assistant string content." },
        ],
      }),
      customInstructions: "Keep shot numbering",
      signal: new AbortController().signal,
      sessionId: "session-1",
    }, ctx);
    assert.equal(calls.length, 1);
    const [{ model, context, options }] = calls;
    assert.equal(model.id, "model-1");
    assert.equal(options.maxTokens, 4096);
    assert.equal("reasoning" in options, false);
    assert.equal(options.cacheRetention, "none");
    assert.equal(options.sessionId, "session-1");
    assert.match(
      context.systemPrompt,
      /^You are a context summarization assistant\. Your task is to read a conversation/,
    );
    assert.equal(context.messages.length, 1);
    assert.equal(context.messages[0].role, "user");
    const prompt = context.messages[0].content[0].text;
    assert.match(prompt, /Previous checkpoint with old details/);
    assert.match(prompt, /Create the opening scene/);
    assert.match(prompt, /Plain assistant string content\./);
    assert.match(prompt, /Rewrite and compress/);
    assert.match(prompt, /Do NOT preserve every detail/);
    assert.doesNotMatch(prompt, /PRESERVE all existing information/);
    assert.match(prompt, /Keep shot numbering/);
    assert.ok(result);
    assert.equal(result.compaction.firstKeptEntryId, "entry-42");
    assert.equal(result.compaction.tokensBefore, 120000);
    assert.deepEqual(result.compaction.usage, { input: 100, output: 20 });
    assert.deepEqual(result.compaction.details, {
      readFiles: ["/project/notes.md"],
      modifiedFiles: ["/project/script.md"],
    });
    assert.match(result.compaction.summary, /^## Goal\nFinish the video\./);
    assert.match(result.compaction.summary, /<read-files>\n\/project\/notes\.md\n<\/read-files>/);
    assert.match(result.compaction.summary, /<modified-files>\n\/project\/script\.md\n<\/modified-files>/);
  }
  // explains a character budget derived from the output token limit
  {
    assert.match(
      buildSummaryPrompt(preparation()),
      /under roughly 2048 tokens and at most 3072 characters/,
    );
  }
  // clips oversized summaries and file lists to the derived character budget
  {
    const { ctx } = captureContext({
      stopReason: "stop",
      content: [{ type: "text", text: "旧".repeat(10000) }],
    });
    const withoutFiles = preparation({
      fileOps: { read: new Set(), edited: new Set(), written: new Set() },
    });
    const result = await captureHandler()(
      { preparation: withoutFiles, signal: new AbortController().signal },
      ctx,
    );
    assert.ok(result);
    assert.ok(result.compaction.summary.length <= 3072);
    assert.match(result.compaction.summary, /more characters truncated/);

    const manyFiles = preparation({
      fileOps: {
        read: new Set(Array.from({ length: 400 }, (_, index) => `/project/${"very-long-folder/".repeat(8)}read-${index}.md`)),
        edited: new Set(),
        written: new Set(),
      },
    });
    const shortSummary = captureContext({
      stopReason: "stop",
      content: [{ type: "text", text: "## Goal\nKeep going." }],
    });
    const bounded = await captureHandler()(
      { preparation: manyFiles, signal: new AbortController().signal },
      shortSummary.ctx,
    );
    assert.ok(bounded);
    assert.ok(bounded.compaction.summary.length <= 3072);
    assert.equal(bounded.compaction.details.readFiles.length, 400);
  }
  // bounds CJK prompt inputs by the model context window
  {
    const { calls, ctx } = captureContext(
      { stopReason: "stop", content: [{ type: "text", text: "## 目标\n继续。" }] },
      { id: "small-context", maxTokens: 16384, contextWindow: 12000 },
    );
    const result = await captureHandler()({
      preparation: preparation({
        previousSummary: "旧".repeat(25000),
        messagesToSummarize: [{ role: "user", content: "中".repeat(50000) }],
        fileOps: { read: new Set(), edited: new Set(), written: new Set() },
      }),
      customInstructions: "重".repeat(5000),
      signal: new AbortController().signal,
    }, ctx);
    assert.ok(result);
    assert.equal(calls[0].options.maxTokens, 4096);
    const prompt = calls[0].context.messages[0].content[0].text;
    const previousMatch = prompt.match(/<previous-summary>\n([\s\S]*?)\n<\/previous-summary>/);
    const conversationMatch = prompt.match(/<conversation>\n([\s\S]*?)\n<\/conversation>/);
    const focusMatch = prompt.match(/Additional focus: ([\s\S]*)$/);
    assert.ok(previousMatch && conversationMatch && focusMatch);
    assert.ok(previousMatch[1].length <= 1200);
    assert.ok(conversationMatch[1].length <= 4000);
    assert.ok(focusMatch[1].length <= 900);
    assert.match(prompt, /more characters truncated/);
    assert.ok(prompt.length < calls[0].context.systemPrompt.length + 12000);
    assert.ok(previousMatch[1].length < 25000);
    assert.ok(conversationMatch[1].length < 50000);
    assert.ok(focusMatch[1].length < 5000);
  }
});

test("Pi Compaction — captureHandler / preparation", async () => {
  // falls back to Pi compaction for missing model, errors, truncation, or empty text
  {
    const handler = captureHandler();
    const event = { preparation: preparation(), signal: new AbortController().signal };
    assert.equal(await handler(event, { model: null, modelRegistry: { streamSimple() {} } }), undefined);
    assert.equal(await handler(event, { model: { maxTokens: 4096 }, modelRegistry: { complete() {} } }), undefined);
    for (const response of [
      undefined,
      { stopReason: "error", content: [{ type: "text", text: "partial" }] },
      { stopReason: "length", content: [{ type: "text", text: "truncated" }] },
      { stopReason: "aborted", content: [{ type: "text", text: "aborted" }] },
      { stopReason: "stop", content: [{ type: "text", text: "   " }] },
    ]) {
      const { ctx } = captureContext(response);
      assert.equal(await handler(event, ctx), undefined);
    }
    for (const streamSimple of [
      () => {
        throw new Error("setup failed");
      },
      () => ({
        async result() {
          throw new Error("upstream failed");
        },
      }),
    ]) {
      const ctx = { model: { maxTokens: 4096 }, modelRegistry: { streamSimple } };
      assert.equal(await handler(event, ctx), undefined);
    }
  }
  // uses the smaller model output limit when below the cap
  {
    const { calls, ctx } = captureContext(
      { stopReason: "stop", content: [{ type: "text", text: "summary" }] },
      { id: "small", maxTokens: 512 },
    );
    await captureHandler()({
      preparation: preparation(),
      signal: new AbortController().signal,
    }, ctx);
    assert.equal(calls[0].options.maxTokens, 512);
    assert.match(
      calls[0].context.messages[0].content[0].text,
      /under roughly 256 tokens and at most 384 characters/,
    );
    const tiny = captureContext(
      { stopReason: "stop", content: [{ type: "text", text: "summary" }] },
      { id: "tiny", maxTokens: 128 },
    );
    await captureHandler()({
      preparation: preparation(),
      signal: new AbortController().signal,
    }, tiny.ctx);
    assert.equal(tiny.calls[0].options.maxTokens, 128);
    assert.match(
      tiny.calls[0].context.messages[0].content[0].text,
      /under roughly 64 tokens and at most 96 characters/,
    );
  }
});

// Assistant Compaction Stream
const sse = (events: unknown[]) =>
  new Response(
    events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
    { headers: { "Content-Type": "text/event-stream" } },
  );

test("useAssistantChat compaction state follows streamed compaction events", async (t) => {
  const saved = {
    messages: [],
    draft: "",
    assets: [],
    thinking: "auto",
    modelSelections: {},
  };
  t.mock.method(globalThis, "fetch", async () =>
    sse([
      { type: "start", conversation: saved },
      { type: "compaction", active: true, reason: "threshold" },
      { type: "sources", sources: [{ id: "s", url: "https://example.test", title: "Source" }] },
      { type: "plan", entries: [] },
      { type: "delta", text: "working" },
      { type: "compaction", active: true, reason: "threshold" },
      { type: "thinking" },
      { type: "compaction", active: true, reason: "threshold" },
      { type: "tool", id: "tool-1", name: "read", status: "running", textOffset: 0 },
      { type: "compaction", active: true, reason: "threshold" },
      { type: "end", conversation: saved, error: null },
    ]),
  );
  let active = true;
  const states: boolean[] = [];
  await attachChat("project", "turn-1", new AbortController().signal, (event: ChatEvent) => {
    active = nextCompactingNow(active, event);
    states.push(active);
  });
  assert.deepEqual(states, [
    false,
    true,
    true,
    true,
    false,
    true,
    false,
    true,
    false,
    true,
    false,
  ]);
});
