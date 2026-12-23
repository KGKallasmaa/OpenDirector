import test from "node:test";
import assert from "node:assert/strict";
import { detectLocale, LOCALE_KEY, isLocale } from "../../../apps/web/src/i18n/locale.ts";
import { translate } from "../../../apps/web/src/i18n/messages.ts";
import { zhCN } from "../../../apps/web/src/i18n/messages/zh-CN/index.ts";
import { enUS } from "../../../apps/web/src/i18n/messages/en-US/index.ts";
import { localModelActionLabelKey, localModelErrorKeys } from "../../../apps/web/src/features/providers/localModelErrors.ts";

// Locale
function withBrowser(languages: string[], saved?: string) {
  const navigatorDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "navigator",
  );
  const storageDescriptor = Object.getOwnPropertyDescriptor(
    globalThis,
    "localStorage",
  );
  Object.defineProperty(globalThis, "navigator", {
    value: { languages },
    configurable: true,
  });
  Object.defineProperty(globalThis, "localStorage", {
    value: {
      getItem: (key: string) => (key === LOCALE_KEY ? (saved ?? null) : null),
      setItem: () => undefined,
    },
    configurable: true,
  });
  return () => {
    if (navigatorDescriptor)
      Object.defineProperty(globalThis, "navigator", navigatorDescriptor);
    else delete (globalThis as { navigator?: unknown }).navigator;
    if (storageDescriptor)
      Object.defineProperty(globalThis, "localStorage", storageDescriptor);
    else delete (globalThis as { localStorage?: unknown }).localStorage;
  };
}

test("Locale — withBrowser / detectLocale", () => {
  // saved preference wins over the browser language
  {
    const restore = withBrowser(["zh-CN"], "en-US");
    try {
      assert.equal(detectLocale(), "en-US");
    } finally {
      restore();
    }
  }
  // Chinese browsers default to Chinese and other languages to English
  {
    let restore = withBrowser(["zh-CN"]);
    try {
      assert.equal(detectLocale(), "zh-CN");
    } finally {
      restore();
    }
    restore = withBrowser(["en-GB"]);
    try {
      assert.equal(detectLocale(), "en-US");
    } finally {
      restore();
    }
    restore = withBrowser(["ja-JP"]);
    try {
      assert.equal(detectLocale(), "en-US");
    } finally {
      restore();
    }
  }
  // an invalid saved value falls back to browser detection
  {
    const restore = withBrowser(["zh-Hant"], "fr-FR");
    try {
      assert.equal(detectLocale(), "zh-CN");
    } finally {
      restore();
    }
  }
});

// I18n
test("I18n — both catalogs expose exactly the same keys", () => {
  // both catalogs expose exactly the same keys
  {
    assert.deepEqual(Object.keys(enUS).sort(), Object.keys(zhCN).sort());
  }
  // translates stable keys in both locales
  {
    assert.equal(translate("zh-CN", "timeline.track.video"), "画面轨");
    assert.equal(translate("en-US", "timeline.track.video"), "Video track");
  }
  // interpolates named parameters
  {
    assert.equal(
      translate("zh-CN", "timeline.track.audioNumber", { number: 3 }),
      "音频轨 3",
    );
    assert.equal(
      translate("en-US", "timeline.track.audioNumber", { number: 3 }),
      "Audio track 3",
    );
  }
  // selects English plurals by count
  {
    assert.equal(
      translate("en-US", "assistant.reply.showEarlier", { count: 1 }),
      "Show 1 earlier call",
    );
    assert.equal(
      translate("en-US", "assistant.reply.showEarlier", { count: 2 }),
      "Show 2 earlier calls",
    );
  }
  // recognizes supported locale values only
  {
    assert.equal(isLocale("zh-CN"), true);
    assert.equal(isLocale("en-US"), true);
    assert.equal(isLocale("en"), false);
    assert.equal(isLocale(null), false);
  }
});

test("I18n — local model failure copy distinguishes phases", () => {
  assert.equal(localModelErrorKeys.local_model_integrity, "localModels.error.integrity");
  assert.equal(localModelErrorKeys.local_model_register, "localModels.error.register");
  const zhIntegrity = translate("zh-CN", "localModels.error.integrity");
  const enIntegrity = translate("en-US", "localModels.error.integrity");
  assert.match(zhIntegrity, /校验失败/);
  assert.doesNotMatch(zhIntegrity, /续传|继续已有下载/);
  assert.match(enIntegrity, /verification/i);
  assert.doesNotMatch(enIntegrity, /resume/i);
  const zhRegister = translate("zh-CN", "localModels.error.register");
  const enRegister = translate("en-US", "localModels.error.register");
  assert.match(zhRegister, /登记/);
  assert.match(zhRegister, /配置/);
  assert.match(enRegister, /register/i);
  assert.match(enRegister, /configuration/i);
  assert.equal(localModelErrorKeys.local_model_state, "localModels.error.state");
  assert.notEqual(localModelErrorKeys.local_model_state, "localModels.error.generic");
  const zhState = translate("zh-CN", "localModels.error.state");
  const enState = translate("en-US", "localModels.error.state");
  assert.match(zhState, /安装记录/);
  assert.match(zhState, /权限/);
  assert.doesNotMatch(zhState, /续传|继续已有下载/);
  assert.match(enState, /installation records/i);
  assert.match(enState, /permissions/i);
  assert.doesNotMatch(enState, /resume/i);
});

test("Local model action labels treat failed before installed", () => {
  assert.equal(
    localModelActionLabelKey({ state: "failed", installed: true }),
    "localLogs.retry",
  );
  assert.equal(
    localModelActionLabelKey({ state: "failed", installed: false }),
    "localLogs.retry",
  );
  assert.equal(
    localModelActionLabelKey({ state: "ready", installed: true }),
    "localModels.start",
  );
  assert.equal(
    localModelActionLabelKey({ state: "stopped", installed: true }),
    "localModels.start",
  );
  assert.equal(
    localModelActionLabelKey({ state: "stopped", installed: false }),
    "localModels.resume",
  );
  assert.equal(localModelActionLabelKey(null), "localModels.setUp");
});
