import assert from "node:assert/strict";
import test from "node:test";
import { createCodexTraceProjection } from "../../../apps/web/src/features/assistant/codexTrace.ts";
import { normalizeAntigravityTrace } from "../../../apps/web/src/features/assistant/antigravityTrace.ts";
import { createTraceCursor } from "../../../apps/web/src/features/assistant/traceCursor.ts";
import { createClaudeTraceProjection } from "../../../apps/web/src/features/assistant/claudeTrace.ts";
import { createDeepseekTraceProjection } from "../../../apps/web/src/features/assistant/deepseekTrace.ts";
import { normalizePiTrace } from "../../../apps/web/src/features/assistant/piTrace.ts";

// Codex Trace
{
  function parse(records: unknown[]) {
    const projection = createCodexTraceProjection();
    for (const record of records) projection.append([JSON.stringify(record)]);
    return projection.rows;
  }
  test("Codex Trace — parse", () => {
    // Codex command updates merge in place and retain command, output and failure
    {
      const start = { native: { type: "item.started", item: { id: "a", type: "command_execution", command: "pwd", status: "in_progress" } } };
      assert.equal(parse([start])[0].native?.item?.status, "in_progress");
      const rows = parse([start, { native: { type: "item.completed", item: { id: "b", type: "agent_message", text: "Working" } } },
        { native: { type: "item.completed", item: { id: "a", aggregated_output: "Permission denied", exit_code: 1, status: "failed" } } }]);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].native?.item, { id: "a", type: "command_execution", command: "pwd", status: "failed", aggregated_output: "Permission denied", exit_code: 1 });
      assert.equal(rows[1].native?.item?.text, "Working");
    }
    // Codex hides lifecycle noise but preserves errors and merges CLI receipts
    {
      const rows = parse([{ native: { type: "thread.started" } }, { native: { type: "turn.started" } },
        { type: "tool", id: "cli:a", name: "project show", status: "running", arguments: {} },
        { type: "tool", id: "cli:a", status: "completed", result: { ok: true } },
        { native: { type: "item.completed", item: { id: "error", type: "error", message: "API failure" } } }]);
      assert.equal(rows.length, 2);
      assert.equal(rows[0].name, "project show");
      assert.deepEqual(rows[0].result, { ok: true });
      assert.equal(rows[1].native?.item?.message, "API failure");
      const projection = createCodexTraceProjection();
      projection.append(['{"native":']);
      assert.deepEqual(projection.rows, []);
    }
  });
}

// Antigravity Trace
{
  const parse = (records: unknown[]) => normalizeAntigravityTrace(records.map(record => JSON.stringify(record)).join("\n"))
    .split("\n").filter(Boolean).map(line => JSON.parse(line));
  const step = (index: number, step_type: string, state: string, extra: Record<string, unknown> = {}) =>
    ({ native: { event: "step_update", step_update: { conversation_id: "c1", step_index: index, state, step_type, ...extra } } });
  const result = (extra: Record<string, unknown>) => ({ native: { event: "result", result: { conversation_id: "c1", ...extra } } });
  const kinds = (rows: { native: { type: string; role?: string } }[]) => rows.map(row => `${row.native.type}:${row.native.role ?? "-"}`);
  const command = { CommandLine: "opendirector project show" };
  const exited = "Created At: 1\r\nCommand exited with code 0.\r\n\r\nCommand output:\r\n{}\r\n";

  test("Antigravity Trace — parse / step", () => {
    // answer steps merge their deltas and a command step becomes one command row with its exit code
    {
      const rows = parse([
        { native: { event: "init", conversation_id: "c1", init: { tools: ["run_command"] } } },
        step(0, "user_input", "DONE"),
        step(1, "agent_response", "ACTIVE", { text_delta: "Checking " }),
        step(1, "agent_response", "DONE", { text_delta: "the project." }),
        step(2, "tool", "ACTIVE", { tool_name: "run_command", tool_info: { name: "run_command", parameters: command } }),
        step(2, "tool", "DONE", { tool_name: "run_command", duration_seconds: 0.4, tool_info: { name: "run_command", parameters: command, output: exited } }),
        step(3, "tool", "DONE", { tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.md" }, output: "1 line" } }),
        step(4, "agent_response", "DONE", { text_delta: "It has two nodes." }),
        result({ status: "SUCCESS", response: "It has two nodes." }),
      ]);
      assert.deepEqual(kinds(rows), ["text:assistant", "item.completed:-", "tool_use:-", "text:assistant"]);
      assert.equal(rows[0].native.part.text, "Checking the project.");
      assert.deepEqual(rows[1].native.item, { type: "command_execution", command: "opendirector project show",
        aggregated_output: exited.replace(/\r\n/g, "\n"), exit_code: 0, status: "completed" });
      assert.deepEqual(rows[2].native.part, { tool: "read_file", state: { status: "completed", input: { Path: "a.md" }, output: "1 line" } });
      assert.equal(rows[3].native.part.text, "It has two nodes.");
    }
    // a running command, a non-zero exit and a command that never started keep their status
    {
      const rows = parse([
        step(1, "tool", "ACTIVE", { tool_info: { name: "run_command", parameters: command } }),
        step(2, "tool", "DONE", { tool_info: { name: "run_command", parameters: command, output: "Command exited with code 2.\n\nCommand output:\nNo such option" } }),
        step(3, "tool", "DONE", { tool_info: { name: "run_command", parameters: command, output: "Command failed to start." } }),
      ]);
      assert.deepEqual(rows.map(row => [row.native.type, row.native.item.status, row.native.item.exit_code]),
        [["item.started", "in_progress", null], ["item.completed", "completed", 2], ["item.completed", "completed", null]]);
    }
    // a failed tool, a failed agent_response, an error_message, a denied action and a failed result are visible
    {
      const rows = parse([
        step(1, "tool", "ERROR", { tool_name: "run_command", tool_info: { name: "run_command", parameters: { CommandLine: "curl x" },
          error: { type: "TOOL_ERROR", message: "user denied permission" } } }),
        step(2, "agent_response", "ERROR", { duration_seconds: 689.53, usage: { thinking_tokens: 2794 } }),
        step(3, "error_message", "DONE", { duration_seconds: 0 }),
        step(4, "agent_response", "ACTIVE", { text_delta: "Partial draft" }),
        step(4, "agent_response", "ERROR", { duration_seconds: 12.4, error: { message: "stream reset" } }),
        step(4, "agent_response", "ERROR"),
        result({ status: "SUCCESS", response: "", denied_actions: [{ action: "command", display_name: "Bash" }] }),
        result({ status: "CANCELED", error: "turn canceled" }),
      ]);
      assert.deepEqual(kinds(rows), ["item.completed:-", "error:-", "error:-", "error:-", "error:-", "error:-"]);
      assert.deepEqual(rows[0].native.item, { type: "command_execution", command: "curl x",
        aggregated_output: "user denied permission", exit_code: null, status: "failed" });
      assert.equal(rows[1].native.durationMs, 689530);
      assert.deepEqual(rows[1].native.usage, { thinking_tokens: 2794 });
      assert.equal(rows[1].native.part.reason, "antigravity_agent_response");
      assert.equal(rows[1].native.part.text, "");
      assert.equal(rows[2].native.part.reason, "antigravity_error_message");
      assert.equal(rows[3].native.durationMs, 12400);
      assert.equal(rows[3].native.part.error, "stream reset");
      assert.equal(rows[3].native.part.text, "Partial draft");
      assert.equal(rows[4].native.part.text, "denied_actions: command(Bash)");
      assert.equal(rows[5].native.part.text, "turn canceled");
    }
    // error_message sharing a command or tool step_index preserves both rows and later trace events
    {
      const rows = parse([
        step(2, "tool", "DONE", { tool_name: "run_command", tool_info: { name: "run_command", parameters: command, output: exited } }),
        step(2, "error_message", "DONE", { duration_seconds: 1.2, message: "upstream rate limited" }),
        step(3, "tool", "DONE", { tool_name: "read_file", tool_info: { name: "read_file", parameters: { Path: "a.md" }, output: "ok" } }),
        step(3, "error_message", "DONE", { error: { message: "tool follow-up error" } }),
        step(4, "agent_response", "DONE", { text_delta: "Recovered summary." }),
      ]);
      assert.deepEqual(kinds(rows), ["item.completed:-", "error:-", "tool_use:-", "error:-", "text:assistant"]);
      assert.equal(rows[0].native.item.command, "opendirector project show");
      assert.equal(rows[1].native.durationMs, 1200);
      assert.equal(rows[1].native.part.reason, "antigravity_error_message");
      assert.equal(rows[1].native.part.error, "upstream rate limited");
      assert.equal(rows[2].native.part.tool, "read_file");
      assert.equal(rows[3].native.part.error, "tool follow-up error");
      assert.equal(rows[4].native.part.text, "Recovered summary.");
    }
  });

  test("Antigravity Trace — command and multi-delta assistant response sharing a step_index keep the command and merge partial text into the failed row", async () => {
    // command and multi-delta assistant response sharing a step_index keep the command and merge partial text into the failed row
    {
      const rows = parse([
        step(2, "tool", "DONE", { tool_name: "run_command", tool_info: { name: "run_command", parameters: command, output: exited } }),
        step(2, "agent_response", "ACTIVE", { text_delta: "Draft part 1. " }),
        step(2, "agent_response", "ACTIVE", { text_delta: "Draft part 2." }),
        step(2, "agent_response", "ERROR", { duration_seconds: 5.5, error: { message: "stream dropped" } }),
        step(3, "agent_response", "DONE", { text_delta: "Next step summary." }),
      ]);
      assert.deepEqual(kinds(rows), ["item.completed:-", "error:-", "text:assistant"]);
      assert.equal(rows[0].native.item.command, "opendirector project show");
      assert.equal(rows[1].native.durationMs, 5500);
      assert.equal(rows[1].native.part.reason, "antigravity_agent_response");
      assert.equal(rows[1].native.part.text, "Draft part 1. Draft part 2.");
      assert.equal(rows[1].native.part.error, "stream dropped");
      assert.equal(rows[2].native.part.text, "Next step summary.");
    }
    // diagnostics stay as raw rows and malformed lines are skipped
    {
      const rows = parse([{ native: { type: "diagnostic", stderr: "boom", exitCode: 1 } }]);
      assert.deepEqual(rows, [{ native: { type: "diagnostic", stderr: "boom", exitCode: 1 } }]);
      assert.equal(normalizeAntigravityTrace('{"native":\nnot json'), "");
    }
    // the live trace cursor uses the antigravity projection
    {
      const lines = [step(1, "agent_response", "ACTIVE", { text_delta: "Hel" }), step(1, "agent_response", "DONE", { text_delta: "lo" })]
        .map(record => JSON.stringify(record)).join("\n") + "\n";
      const original = globalThis.fetch;
      globalThis.fetch = async () => new Response(lines, { headers: { "X-Trace-Running": "0", "X-Trace-Cursor": "1" } });
      try {
        const { snapshot } = await createTraceCursor("antigravity").read("/trace", {}, false);
        assert.deepEqual(snapshot.rows, [{ native: { type: "text", role: "assistant", part: { text: "Hello" } } }]);
      } finally {
        globalThis.fetch = original;
      }
    }
  });
}

// Claude Trace
{
  function parse(records: unknown[]) {
    const projection = createClaudeTraceProjection();
    for (const record of records) projection.append([JSON.stringify(record)]);
    return projection.rows;
  }
  const message = (type: string, content: unknown[]) => ({ native: { type, message: { role: type, content } } });
  test("Claude Trace — parse / message", () => {
    // assistant tool_use is a tool and user tool_result updates the same call
    {
      const rows = parse([message("assistant", [{ type: "tool_use", id: "call1", name: "Bash", input: { command: "pwd && ls -la" } }]),
        message("user", [{ type: "tool_result", tool_use_id: "call1", content: "/work", is_error: false }])]);
      assert.equal(rows.length, 1);
      assert.deepEqual(rows[0], { native: { type: "tool_use", part: {
        tool: "Bash", state: { status: "completed", input: { command: "pwd && ls -la" }, output: "/work" },
      } }, callId: "call1" });
    }
    // mixed Claude content retains text, reasoning and separate parallel tool identities
    {
      const rows = parse([message("assistant", [{ type: "text", text: "Working" }, { type: "thinking", thinking: "Plan", signature: "opaque" },
        { type: "tool_use", id: "a", name: "Bash", input: {} }, { type: "tool_use", id: "b", name: "Bash", input: {} }]),
        message("user", [{ type: "tool_result", tool_use_id: "b", content: "Error", is_error: true }])]);
      assert.equal(rows.length, 4);
      assert.partialDeepStrictEqual(rows, [
        { native: { type: "text" } },
        { native: { type: "reasoning" } },
        { native: { type: "tool_use", part: { state: { status: "in_progress" } } } },
        { native: { type: "tool_use", part: { state: { status: "failed" } } } },
      ]);
      assert.ok(!JSON.stringify(rows).includes("opaque"));
      const projection = createClaudeTraceProjection();
      projection.append(['{"native":']);
      assert.deepEqual(projection.rows, []);
    }
  });
}

// Deepseek Trace
{
  function update(value: object) {
    return { native: { jsonrpc: "2.0", method: "session/update", params: { update: value } } };
  }

  function project(records: object[]) {
    const projection = createDeepseekTraceProjection();
    for (const record of records) projection.append([JSON.stringify(record)]);
    return projection.rows;
  }

  test("Deepseek Trace — update / project", () => {
    // ACP chunks form separate assistant and thinking rows by message identity
    {
      const records = [
        update({ sessionUpdate: "agent_thought_chunk", messageId: "a", content: { type: "text", text: "Inspect " } }),
        update({ sessionUpdate: "agent_thought_chunk", messageId: "a", content: { type: "text", text: "the project." } }),
        update({ sessionUpdate: "agent_message_chunk", messageId: "a", content: { type: "text", text: "Working." } }),
        update({ sessionUpdate: "agent_thought_chunk", messageId: "b", content: { type: "text", text: "Next step." } }),
      ];
      const rows = project(records).map((row) => {
        assert.ok("raw" in row);
        return row;
      });
      assert.deepEqual(rows.map((row) => [row.native.type, row.native.part.text]), [
        ["reasoning", "Inspect the project."], ["text", "Working."], ["reasoning", "Next step."],
      ]);
      assert.equal(rows[0].raw.length, 2);
    }
    // tool updates preserve arguments and update one row for each parallel call
    {
      const start = (toolCallId: string) => update({ sessionUpdate: "tool_call", toolCallId,
        title: "bash", status: "in_progress", rawInput: { command: toolCallId } });
      const running = project([start("a"), start("b")]);
      assert.partialDeepStrictEqual(running[0], { native: { part: { state: { status: "in_progress" } } } });
      const rows = project([start("a"), start("b"), update({
        sessionUpdate: "tool_call_update", toolCallId: "a", status: "completed",
        content: [{ type: "content", content: { type: "text", text: "Done" } }],
      })]);
      assert.equal(rows.length, 2);
      assert.partialDeepStrictEqual(rows, [
        { native: { part: { state: { status: "completed", input: { command: "a" } } } } },
        { native: { part: { state: { status: "in_progress" } } } },
      ]);
      const first = rows[0];
      assert.ok("raw" in first);
      assert.equal(first.raw.length, 2);
    }
    // transport handshakes and usage stay out of the activity list while CLI receipts remain
    {
      const receipt = { type: "tool", name: "opendirector project show", status: "complete" };
      const rows = project([
        { native: { jsonrpc: "2.0", id: 1, result: { protocolVersion: 1 } } },
        update({ sessionUpdate: "usage_update", used: 123, size: 1000 }),
        receipt,
        { native: { jsonrpc: "2.0", id: 2, result: { stopReason: "end_turn" } } },
      ]);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0], receipt);
      assert.partialDeepStrictEqual(rows[1], { native: { part: { reason: "end_turn" } } });
    }
  });
}

// Pi Trace
{
  const parse = (records: unknown[]) => normalizePiTrace(records.map(record => JSON.stringify(record)).join("\n")).split("\n").filter(Boolean).map(line => JSON.parse(line));
  const message = (role: string, content: unknown, extra: Record<string, unknown> = {}) => ({ native: { type: "message_end", message: { role, content, timestamp: 1733234401000, ...extra } } });
  const call = (type: string, toolCallId: string, extra: Record<string, unknown> = {}) => ({ native: { type, toolCallId, toolName: "bash", ...extra } });
  const kinds = (rows: { native: { type: string; role?: string } }[]) => rows.map(row => `${row.native.type}:${row.native.role ?? "-"}`);

  test("Pi Trace — parse", () => {
    // pi messages render with their own role and one tool row carries the result
    {
      const rows = parse([
        { native: { type: "session", version: 3, id: "session-1" } }, { native: { type: "agent_start" } }, { native: { type: "turn_start" } },
        message("user", "List the project"),
        { native: { type: "message_start", message: { role: "assistant", content: [], stopReason: "pending" } } },
        { native: { type: "message_update", assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Working" } } },
        message("assistant", [{ type: "thinking", thinking: "Read the list first" }, { type: "text", text: "Working" },
          { type: "toolCall", id: "call_1", name: "bash", arguments: { command: "opendirector project show" } }], { stopReason: "toolUse" }),
        call("tool_execution_start", "call_1", { args: { command: "opendirector project show" } }),
        call("tool_execution_update", "call_1", { args: { command: "opendirector project show" }, partialResult: { content: [{ type: "text", text: "partial" }] } }),
        call("tool_execution_end", "call_1", { args: { command: "opendirector project show" }, result: { content: [{ type: "text", text: "{\"nodes\":2}" }] }, isError: false, durationMs: 412 }),
        message("toolResult", [{ type: "text", text: "{\"nodes\":2}" }], { toolCallId: "call_1", toolName: "bash", isError: false }),
        message("assistant", [{ type: "text", text: "The project has two nodes." }], { stopReason: "stop" }),
        { native: { type: "turn_end" } }, { native: { type: "agent_end", messages: [], willRetry: false } }, { native: { type: "agent_settled", aborted: false } },
      ]);
      assert.deepEqual(kinds(rows), ["text:user", "reasoning:-", "text:assistant", "tool_use:-", "text:assistant"]);
      assert.equal(rows[0].native.part.text, "List the project");
      assert.equal(rows[1].native.part.text, "Read the list first");
      assert.deepEqual(rows[3].native.part, { tool: "bash", state: { status: "completed", input: { command: "opendirector project show" }, output: "{\"nodes\":2}" } });
      assert.equal(rows[3].native.durationMs, 412);
      assert.equal(rows[1].native.timestamp, 1733234401000);
    }
    // parallel calls keep separate identities and a failure keeps its flag
    {
      const rows = parse([call("tool_execution_start", "a", { args: { path: "a.md" } }), call("tool_execution_start", "b", { args: { path: "b.md" } }),
        call("tool_execution_end", "b", { result: { content: [{ type: "text", text: "ENOENT" }] }, isError: true }),
        call("tool_execution_update", "a", { partialResult: { content: [{ type: "text", text: "half" }] } })]);
      assert.equal(rows.length, 2);
      assert.deepEqual(rows[0].native.part.state.status, "in_progress");
      assert.equal(rows[0].native.part.state.output, "half");
      assert.deepEqual(rows[1].native.part.state, { status: "failed", input: { path: "b.md" }, output: "ENOENT" });
    }
    // a retried attempt does not fail the turn and only the settled agent_end reports the error
    {
      const rows = parse([message("assistant", [], { stopReason: "error", errorMessage: "rate limited" }),
        message("assistant", [{ type: "text", text: "Attempt two" }], { stopReason: "stop" }),
        { native: { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "stop" }], willRetry: false } }]);
      assert.deepEqual(kinds(rows), ["text:assistant"]);
      const failed = parse([message("assistant", [], { stopReason: "error", errorMessage: "rate limited" }),
        { native: { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error", errorMessage: "登录已过期" }], willRetry: false } }]);
      assert.deepEqual(kinds(failed), ["error:-"]);
      assert.equal(failed[0].native.part.text, "登录已过期");
      const anonymous = parse([{ native: { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "error" }] } }]);
      assert.equal(anonymous[0].native.type, "agent_end");
    }
    // an unfinished call still shows, unknown records are kept and broken lines are dropped
    {
      const rows = parse([call("tool_execution_end", "orphan", { result: { content: [{ type: "text", text: "" }] }, isError: false }),
        { native: { type: "compaction_start", reason: "threshold" } }]);
      assert.deepEqual(kinds(rows), ["tool_use:-", "compaction_start:-"]);
      assert.equal(rows[0].native.part.state.status, "completed");
      assert.equal(normalizePiTrace('{"native":'), "");
      assert.equal(normalizePiTrace('{"native":{"type":"message_end"}}\nnot json'), "");
    }
    // compaction failures surface as error rows and empty length agent_end is preserved
    {
      const rows = parse([
        { native: { type: "agent_end", messages: [{ role: "assistant", content: [], stopReason: "length" }], willRetry: false } },
        { native: { type: "compaction_start", reason: "overflow" } },
        { native: { type: "compaction_end", reason: "overflow", aborted: false, willRetry: false,
          errorMessage: "Context overflow recovery failed: Summarization failed" } },
        { native: { type: "compaction_end", reason: "threshold", aborted: false, willRetry: false, result: { tokensBefore: 112000 } } },
      ]);
      assert.deepEqual(kinds(rows), ["agent_end:-", "compaction_start:-", "error:-", "compaction_end:-"]);
      assert.equal(rows[2].native.part.text, "Context overflow recovery failed: Summarization failed");
    }
  });
}
