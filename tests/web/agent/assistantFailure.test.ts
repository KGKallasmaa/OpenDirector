import assert from "node:assert/strict";
import test from "node:test";
import { getActiveLocale, setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { assistantFailureText } from "../../../apps/web/src/features/assistant/assistantFailure.ts";
import { defaultTranslate as tNow } from "../../../apps/web/src/features/assistant/assistantTranslate.ts";

const original = getActiveLocale();

function inLocale<T>(locale: typeof original, run: () => T): T {
  setActiveLocale(locale);
  try { return run(); } finally { setActiveLocale(original); }
}

test("translates a stored failure code in the language shown now", () => {
  const message = { error: "Claude Code 登录已过期…", errorCode: "agent_cli_login" };
  const chinese = inLocale("zh-CN", () => assistantFailureText(message, tNow));
  const english = inLocale("en-US", () => assistantFailureText(message, tNow));
  assert.equal(chinese, inLocale("zh-CN", () => tNow("assistant.failure.login")));
  assert.equal(english, inLocale("en-US", () => tNow("assistant.failure.login")));
  assert.notEqual(chinese, english);
});

test("translates the context budget failure in the language shown now", () => {
  const message = { error: "本轮上下文超过请求预算。", errorCode: "context_budget_exceeded" };
  const chinese = inLocale("zh-CN", () => assistantFailureText(message, tNow));
  const english = inLocale("en-US", () => assistantFailureText(message, tNow));
  assert.equal(chinese, inLocale("zh-CN", () => tNow("assistant.failure.budget")));
  assert.equal(english, inLocale("en-US", () => tNow("assistant.failure.budget")));
  assert.match(english, /request budget/);
  assert.match(english, /Shorten the current message/);
  assert.match(english, /start a new conversation/);
  assert.match(english, /clear archived conversations/);
  assert.match(chinese, /精简当前消息/);
  assert.match(chinese, /新建对话/);
  assert.match(chinese, /清理已归档对话/);
  assert.notEqual(chinese, english);
});

test("translates the pi compaction failure in the language shown now", () => {
  const message = { error: "Pi 自动压缩上下文连续失败，本轮已停止。", errorCode: "pi_compaction_failed" };
  const chinese = inLocale("zh-CN", () => assistantFailureText(message, tNow));
  const english = inLocale("en-US", () => assistantFailureText(message, tNow));
  assert.equal(chinese, inLocale("zh-CN", () => tNow("assistant.failure.compaction")));
  assert.equal(english, inLocale("en-US", () => tNow("assistant.failure.compaction")));
  assert.match(chinese, /压缩上下文/);
  assert.match(chinese, /新建对话/);
  assert.match(english, /failed to compact/);
  assert.match(english, /Start a new conversation/);
  assert.notEqual(chinese, english);
});

test("keeps the stored reason for a code the interface does not translate", () => {
  assert.equal(assistantFailureText({ error: "Agent 执行失败，请检查后端日志。", errorCode: "operation_rejected" }, tNow),
    "Agent 执行失败，请检查后端日志。");
});

test("a turn without a stored failure has nothing to say", () => {
  assert.equal(assistantFailureText({}, tNow), "");
});
test("translates a gateway reasoning-effort rejection in the current language", () => {
  const message = { error: "模型网关拒绝了推理强度参数。", errorCode: "chat_reasoning_effort_rejected" };
  const chinese = inLocale("zh-CN", () => assistantFailureText(message, tNow));
  const english = inLocale("en-US", () => assistantFailureText(message, tNow));
  assert.match(chinese, /推理强度/);
  assert.match(english, /reasoning effort/i);
  assert.notEqual(chinese, english);
});
