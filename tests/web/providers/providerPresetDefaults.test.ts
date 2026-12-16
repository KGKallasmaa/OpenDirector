import assert from "node:assert/strict";
import test from "node:test";
import { PROVIDER_PRESETS, servicePresetDefaults } from "../../../apps/web/src/features/providers/providerPresets.ts";

test("OpenAI compatible preset defaults use API connection and bearer auth", () => {
  const defaults = servicePresetDefaults("custom");
  assert.equal(defaults.url, "https://api.openai.com/v1");
  assert.equal(defaults.protocol, "openai");
  assert.equal(defaults.connectionType, "api");
  assert.equal(defaults.authMode, "bearer");
  assert.equal(servicePresetDefaults("unknown", "vllm_omni").protocol, "vllm_omni");
});

test("vLLM-Omni presets keep self-hosted connection and optional auth defaults", () => {
  const presets = PROVIDER_PRESETS.filter((preset) => preset.id.startsWith("vllm-omni-"));
  assert.ok(presets.length > 0);
  for (const preset of presets) {
    const defaults = servicePresetDefaults(preset.id);
    assert.equal(defaults.url, "");
    assert.equal(defaults.protocol, preset.protocol);
    assert.equal(defaults.connectionType, "self_hosted");
    assert.equal(defaults.authMode, "none");
  }
});
