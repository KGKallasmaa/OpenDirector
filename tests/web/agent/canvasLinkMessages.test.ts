import assert from "node:assert/strict";
import test from "node:test";
import { translate } from "../../../apps/web/src/i18n/messages.ts";
import { zhCN } from "../../../apps/web/src/i18n/messages/zh-CN/index.ts";
import { enUS } from "../../../apps/web/src/i18n/messages/en-US/index.ts";

const keys = [
  "assistant.reply.canvasLink.materialize",
  "assistant.reply.canvasLink.ambiguous",
  "assistant.reply.canvasLink.missing",
  "assistant.reply.canvasLink.unavailable",
  "assistant.reply.canvasLink.crossProject",
  "assistant.reply.canvasLink.hiddenHint",
  "assistant.reply.canvasLink.reveal",
  "assistant.reply.canvasLink.showOnCanvas",
  "assistant.reply.canvasLink.actions",
  "assistant.reply.canvasLink.openProject",
  "assistant.reply.canvasLink.hiddenCandidate",
] as const;

test("canvas link messages exist in both catalogs", () => {
  for (const key of keys) {
    assert.ok(key in zhCN, `missing zh-CN key ${key}`);
    assert.ok(key in enUS, `missing en-US key ${key}`);
  }
});

test("canvas link messages resolve in both locales without leaking the other language", () => {
  for (const key of keys) {
    const zh = translate("zh-CN", key);
    const en = translate("en-US", key);
    assert.ok(zh.length > 0 && en.length > 0);
    assert.match(zh, /[㐀-鿿]/, `${key} should be Chinese`);
    assert.doesNotMatch(en, /[㐀-鿿]/, `${key} must not contain Chinese`);
    assert.notEqual(zh, en);
  }
});

test("canvas link outcome copy states the condition without promising an action", () => {
  assert.equal(translate("en-US", "assistant.reply.canvasLink.materialize"),
    "This item is not on the canvas yet.");
  assert.equal(translate("zh-CN", "assistant.reply.canvasLink.materialize"),
    "该对象尚未放置在画布中。");
  assert.doesNotMatch(translate("en-US", "assistant.reply.canvasLink.ambiguous"), /choose/i);
  assert.doesNotMatch(translate("zh-CN", "assistant.reply.canvasLink.ambiguous"), /请选择/);
});
