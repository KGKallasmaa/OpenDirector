import assert from "node:assert/strict";
import test from "node:test";
import { attachChat, type ChatEvent } from "../../../apps/web/src/backend/chat.ts";
import { nextCompactingNow } from "../../../apps/web/src/features/assistant/compactionState.ts";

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
