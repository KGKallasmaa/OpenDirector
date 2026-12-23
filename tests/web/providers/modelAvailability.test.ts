import assert from "node:assert/strict";
import test from "node:test";
import {
  availabilityBatches,
  availabilityBlocker,
  availabilityErrorSummary,
  availabilityInputLimit,
  availabilityDelay,
  availabilityMatchesModel,
  availabilityModelKey,
  currentAvailability,
  failedAvailability,
  nextAvailabilityExpiry,
  receiveAvailability,
  updateAvailabilityErrors,
  type AvailabilityClock,
  availabilityReason,
  currentAvailabilityForCatalog,
  queryFailureReason,
} from "../../../apps/web/src/backend/availability.ts";
import type { ModelAvailability, OperationAvailability } from "../../../apps/web/src/contracts/generated.ts";
import { type ModelConfig, backendBlocker } from "../../../apps/web/src/backend/rules.ts";
import { setActiveLocale, translate } from "../../../apps/web/src/i18n/messages.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { pinnedPrecheckNodes } from "../../../apps/web/src/features/canvas/workspaceInteraction.ts";
import { createNode, type CanvasNode } from "../../../apps/web/src/features/providers/model.ts";
import {
  availabilitySummary,
  presentedAvailability,
} from "../../../apps/web/src/features/providers/availabilityPresentation.ts";
import { comfySetupStage, formatTransferBytes, localProgressMetrics, localTransferLabels } from "../../../apps/web/src/backend/localModelProgress.ts";
import type { LocalDeployment } from "../../../apps/web/src/backend/localModels.ts";

// Model Availability
const clockAt = (now: number): AvailabilityClock => ({
  wallNow: () => now,
  monotonicNow: () => now,
});

test("a transport failure permits a matching successful retry without reloading the directory", () => {
  const value = observation([operation("text_response")]);
  const failed = failedAvailability(value);
  const configured = model(failed);
  assert.equal(
    availabilityBlocker(configured, "text_response", clockAt(2000)),
    null,
  );
  assert.equal(failed.status, "unknown");
  assert.equal(availabilityMatchesModel(configured, value), true);
  assert.equal(value.status, "unavailable");
});

const operation = (
  profile: string,
  changes: Partial<OperationAvailability> = {},
): OperationAvailability => ({
  operation: "chat",
  profile,
  method: "POST",
  path: "/v1/chat/completions",
  output: "text",
  status: "unavailable",
  reasonCode: "execution_paused",
  checkedAt: 1000,
  expiresAt: 6000,
  inputDetails: [],
  ...changes,
});
const observation = (
  operations: OperationAvailability[],
): ModelAvailability => ({
  configId: "saved",
  modelId: "served",
  identity: "private-identity-digest",
  autoCheck: true,
  status: "unavailable",
  reasonCode: "execution_paused",
  checkedAt: 1000,
  expiresAt: 6000,
  revision: "one",
  operations,
});
const model = (availability?: ModelAvailability): ModelConfig => ({
  id: "saved",
  providerId: "service",
  kind: "agent",
  url: "http://localhost:8100/v1",
  modelId: "served",
  connectionType: "self_hosted",
  protocol: "openai",
  authMode: "none",
  availability,
  inputRules: {
    profile: "chat",
    allowedKinds: ["text"],
    maxImages: 0,
    maxVideos: 0,
    maxAudios: 0,
    videoModes: [],
  },
});

test("Model Availability — observation / operation", () => {
  // a paused observation expires independently of a 30-second declaration
  {
    const value = observation([
      operation("text_response"),
      operation("image_response", {
        reasonCode: "profile_unsupported",
        expiresAt: 31000,
      }),
    ]);
    assert.equal(
      currentAvailability(value, clockAt(5999)).operations[0].status,
      "unavailable",
    );
    const expired = currentAvailability(value, clockAt(6000));
    assert.equal(expired.operations[0].status, "unknown");
    assert.equal(expired.operations[1].status, "unavailable");
    assert.equal(
      value.operations[0].status,
      "unavailable",
      "the input observation is immutable",
    );
    assert.equal(
      currentAvailability(value, clockAt(31000)).operations[1].status,
      "unknown",
    );
  }
  // unknown observations and missing profiles keep manual configuration usable
  {
    assert.equal(
      availabilityBlocker(model(), "text_response", clockAt(2000)),
      null,
    );
    assert.equal(
      availabilityBlocker(
        model(observation([operation("image_response")])),
        "text_response",
        clockAt(2000),
      ),
      null,
    );
    assert.equal(
      availabilityBlocker(
        model(observation([operation("text_response", { status: "unknown" })])),
        "text_response",
        clockAt(2000),
      ),
      null,
    );
  }
  // explicit text denial blocks text without blocking a music profile
  {
    setActiveLocale("en-US");
    const configured = model(
      observation([
        operation("text_response", { reasonCode: "profile_unsupported" }),
        operation("lyrics_to_music", {
          status: "available",
          reasonCode: "supported",
        }),
      ]),
    );
    assert.match(
      availabilityBlocker(configured, "text_response", clockAt(2000))!,
      /Not supported/,
    );
    assert.equal(
      availabilityBlocker(configured, "lyrics_to_music", clockAt(2000)),
      null,
    );
    assert.equal(
      availabilityBlocker(configured, "text_response", clockAt(6000)),
      null,
    );
  }
  // a failed refreshed observation cannot reuse the earlier paused denial
  {
    const configured = model(observation([operation("text_response")]));
    assert.ok(availabilityBlocker(configured, "text_response", clockAt(2000)));
    assert.equal(
      availabilityBlocker(
        { ...configured, availability: undefined },
        "text_response",
        clockAt(2000),
      ),
      null,
    );
  }
  // expiry scheduling includes each operation and stops after all observations expire
  {
    const configured = model(
      observation([
        operation("text_response"),
        operation("image_response", { expiresAt: 31000 }),
      ]),
    );
    assert.equal(nextAvailabilityExpiry([configured], clockAt(2000)), 6000);
    assert.equal(nextAvailabilityExpiry([configured], clockAt(6000)), 31000);
    assert.equal(nextAvailabilityExpiry([configured], clockAt(31000)), null);
  }
});

test("Model Availability — model / observation", () => {
  // connection changes invalidate observations while observation updates preserve identity
  {
    const configured = model();
    const identity = availabilityModelKey(configured);
    for (const patch of [
      { providerId: "other" },
      { modelId: "other" },
      { url: "http://localhost:8200/v1" },
      { proxyMode: "direct" as const },
      { capabilityAutoCheck: false },
      { inputModalities: ["text", "image"] as ("text" | "image")[] },
      {
        videoCapabilities: {
          outputs: [{ resolution: "720p", durations: [5] }],
          defaultResolution: "720p",
          defaultDuration: 5,
          dimensionStep: 16 as const,
        },
      },
    ]) {
      assert.notEqual(
        availabilityModelKey({ ...configured, ...patch }),
        identity,
      );
    }
    assert.equal(
      availabilityModelKey({ ...configured, availability: observation([]) }),
      identity,
    );
  }
  // rejection reasons follow the current language without altering business identity
  {
    const configured = model(observation([operation("text_response")]));
    setActiveLocale("zh-CN");
    assert.match(
      availabilityBlocker(configured, "text_response", clockAt(2000))!,
      /暂停/,
    );
    setActiveLocale("en-US");
    assert.match(
      availabilityBlocker(configured, "text_response", clockAt(2000))!,
      /paused/,
    );
    assert.equal(configured.modelId, "served");
  }
  // wall-clock rollback and repeated responses do not renew a received pause
  {
    let wall = 1000,
      elapsed = 0;
    const timing: AvailabilityClock = {
      wallNow: () => wall,
      monotonicNow: () => elapsed,
    };
    const original = receiveAvailability(
      observation([operation("text_response")]),
      timing,
    );
    assert.equal(availabilityDelay(original, timing), 5000);
    wall = -60_000;
    elapsed = 4999;
    const duplicate = receiveAvailability(structuredClone(original), timing);
    assert.equal(availabilityDelay(duplicate, timing), 1);
    assert.equal(currentAvailability(duplicate, timing).status, "unavailable");
    elapsed = 5000;
    assert.equal(currentAvailability(duplicate, timing).status, "unknown");
    assert.equal(availabilityDelay(duplicate, timing), null);
    assert.equal(
      availabilityBlocker(model(duplicate), "text_response", timing),
      null,
    );
    assert.equal(original.operations[0].status, "unavailable");
  }
  // wall-clock advances do not shorten the already received lifetime
  {
    let wall = 1000,
      elapsed = 0;
    const timing: AvailabilityClock = {
      wallNow: () => wall,
      monotonicNow: () => elapsed,
    };
    const value = receiveAvailability(
      observation([operation("text_response")]),
      timing,
    );
    wall = 100_000;
    elapsed = 1000;
    assert.equal(currentAvailability(value, timing).status, "unavailable");
    assert.equal(availabilityDelay(value, timing), 4000);
    assert.equal(nextAvailabilityExpiry([model(value)], timing), 104_000);
  }
  // a matching model ID cannot authorize observations for a changed opaque identity
  {
    const expected = observation([operation("text_response")]);
    const configured = model(expected);
    assert.equal(availabilityMatchesModel(configured, expected), true);
    assert.equal(
      availabilityMatchesModel(configured, {
        ...expected,
        identity: "changed-account-or-url",
      }),
      false,
    );
    assert.equal(
      availabilityMatchesModel(configured, {
        ...expected,
        configId: "other-service",
      }),
      false,
    );
    assert.equal(availabilityMatchesModel(model(), expected), false);
    assert.equal(
      availabilityMatchesModel(model(), expected, expected.identity),
      true,
    );
  }
});

test("Model Availability — pause expires before its retained declaration, without renewing either observation", () => {
  // pause expires before its retained declaration, without renewing either observation
  {
    let now = 1000;
    const timing = { wallNow: () => now, monotonicNow: () => now };
    const value = observation([
      operation("image_to_image", {
        declaration: {
          status: "available",
          reasonCode: "supported",
          checkedAt: 1000,
          expiresAt: 31000,
        },
        execution: {
          state: "paused",
          scope: "deployment",
          checkedAt: 1000,
          expiresAt: 6000,
        },
        inputDetails: [
          {
            name: "image",
            source: "service",
            support: "supported",
            minCount: 1,
            maxCount: 2,
            min: null,
            max: null,
            multipleOf: null,
            values: null,
          },
        ],
      }),
    ]);
    receiveAvailability(value, timing);
    assert.equal(
      availabilityBlocker(model(value), "image_to_image", timing),
      "Service paused",
    );
    assert.equal(
      availabilityInputLimit(model(value), "image_to_image", "image", timing),
      2,
    );
    now = 6000;
    const replay = receiveAvailability(structuredClone(value), timing);
    assert.equal(
      currentAvailability(replay, timing).operations[0].status,
      "available",
    );
    assert.equal(
      currentAvailability(replay, timing).operations[0].execution?.state,
      "unknown",
    );
    assert.equal(
      availabilityBlocker(model(replay), "image_to_image", timing),
      null,
    );
    assert.equal(availabilityDelay(replay, timing), 25000);
    now = 31000;
    assert.equal(
      currentAvailability(replay, timing).operations[0].reasonCode,
      "observation_expired",
    );
    assert.equal(
      availabilityInputLimit(model(replay), "image_to_image", "image", timing),
      null,
    );
    assert.equal(value.operations[0].status, "unavailable");
  }
  // service limits disappear on failure and do not include application constraints
  {
    const detail = {
      name: "image",
      source: "service" as const,
      support: "supported" as const,
      minCount: 1,
      maxCount: 3,
      min: null,
      max: null,
      multipleOf: null,
      values: null,
    };
    const value = observation([
      operation("image_to_image", {
        status: "available",
        reasonCode: "supported",
        declaration: {
          status: "available",
          reasonCode: "supported",
          checkedAt: 1000,
          expiresAt: 31000,
        },
        inputDetails: [detail, { ...detail, source: "application", maxCount: 1 }],
      }),
    ]);
    const timing = clockAt(2000);
    assert.equal(
      availabilityInputLimit(model(value), "image_to_image", "image", timing),
      3,
    );
    assert.equal(
      availabilityInputLimit(model(value), "image_to_image", "video", timing),
      null,
    );
    assert.equal(
      availabilityInputLimit(
        model(failedAvailability(value)),
        "image_to_image",
        "image",
        timing,
      ),
      null,
    );
    assert.equal(
      failedAvailability(value).operations[0].declaration?.status,
      "unknown",
    );
  }
  // availability refreshes split saved ids into endpoint-sized batches
  {
    const ids = Array.from({ length: 450 }, (_, index) => `config-${index}`);
    const batches = availabilityBatches(ids);
    assert.deepEqual(batches.map((batch) => batch.length), [200, 200, 50]);
    assert.deepEqual(batches.flat(), ids);
    assert.deepEqual(availabilityBatches([]), []);
    assert.deepEqual(availabilityBatches(["a", "b"], 1), [["a"], ["b"]]);
  }
  // per-model availability errors do not depend on batch completion order
  {
    const successFirst = updateAvailabilityErrors(
      updateAvailabilityErrors({}, ["a", "b"], "service unavailable"),
      ["a"],
      null,
    );
    const failureLast = updateAvailabilityErrors(
      updateAvailabilityErrors({}, ["a"], null),
      ["b"],
      "service unavailable",
    );
    assert.deepEqual(successFirst, { b: "service unavailable" });
    assert.deepEqual(failureLast, successFirst);
    assert.equal(availabilityErrorSummary(successFirst), "service unavailable");
    const mixed = updateAvailabilityErrors(
      updateAvailabilityErrors({}, ["b"], "second diagnostic"),
      ["a"],
      "first diagnostic",
    );
    assert.equal(
      availabilityErrorSummary(mixed),
      "first diagnostic second diagnostic",
    );
    assert.equal(availabilityErrorSummary(updateAvailabilityErrors(mixed, ["a", "b"], null)), "");
  }
});

// Image Availability
for (const locale of ["en-US", "zh-CN"] as const) {
  for (const binding of ["follow", "pinned", "mixed"] as const) {
    test(`image admission selects the transmitted image count: ${locale}, ${binding}`, () => {
      setActiveLocale(locale);
      try {
        const now = Date.now();
        const operation = (profile: string, maximum: number): OperationAvailability => ({
          operation: "image_edit", profile, method: "POST", path: "/v1/images/edits", output: "image",
          status: "available", reasonCode: "supported", checkedAt: now, expiresAt: now + 30_000,
          inputDetails: [{ name: "image", source: "service", support: "supported", minCount: 2,
            maxCount: maximum, min: null, max: null, multipleOf: null, values: null }],
        });
        const single: OperationAvailability = { ...operation("image_to_image", 2),
          status: "unavailable", reasonCode: "required_inputs_missing" };
        const multi = operation("images_to_image", 2);
        const config: ModelConfig = { id: "images", kind: "image", protocol: "openai", modelId: "fixture",
          url: "http://models.test/v1", connectionType: "self_hosted", authMode: "none",
          inputRules: { profile: "fixture", allowedKinds: ["text", "image"],
            maxImages: 4, maxVideos: 0, maxAudios: 0, videoModes: [] } };
        const publish = (operations: OperationAvailability[]) => {
          config.availability = { configId: config.id, modelId: config.modelId, identity: "test",
            revision: crypto.randomUUID(), autoCheck: true, status: "unknown", reasonCode: "mixed_operations",
            checkedAt: now, expiresAt: now + 30_000, operations };
        };
        const settings = { ...generationDefaults("image"), modelConfigId: config.id, prompt: "Combine these images",
          aspectRatio: "auto", resolution: "auto" };
        const check = (images: CanvasNode[], models = [config]) => {
          const followed = binding === "follow" ? images.length : binding === "mixed" ? 1 : 0;
          return backendBlocker(settings, images.slice(0, followed), models, images.slice(followed));
        };
        const images = Array.from({ length: 3 }, (_, index) => createNode("image", undefined,
          { src: "data:image/png;base64,AA==", assetState: "ready", backendAssetId: `asset-${index}` }));
        const original = JSON.stringify({ settings, images });
        publish([single, multi]);
        assert.equal(check([]), null);
        assert.notEqual(check(images.slice(0, 1)), null);
        assert.equal(check(images.slice(0, 2)), null);
        assert.notEqual(check(images), null);

        if (binding === "pinned") {
          const brief = createNode("text", undefined, { text: "Combine these images" });
          const implicit = { ...settings, prompt: "" };
          for (const count of [1, 2, 3])
            assert.equal(backendBlocker(implicit, [brief], [config], images.slice(0, count)) === null,
              count === 2, "a text reference supplies the prompt without bypassing image counts");
          publish([single, { ...multi, status: "unavailable", reasonCode: "route_disabled" }]);
          assert.equal(backendBlocker(implicit, [brief], [config], images.slice(0, 2)),
            check(images.slice(0, 2)), "implicit prompts retain the capability refusal");
          publish([single, multi]);
        }

        if (binding === "mixed") {
          const assets = images.slice(0, 2).map((image) => ({ id: image.data.backendAssetId!, kind: "image" as const }));
          const target = createNode("image", undefined, { promptContent: assets.map((asset) => ({
            type: "reference", binding: "asset", assetId: asset.id, name: asset.id,
          })) });
          const pinned = pinnedPrecheckNodes({ node: target, incoming: [images[0]], assets });
          assert.equal(pinned.length, 1, "an asset already followed must not be counted again as a pin");
          assert.equal(backendBlocker(settings, [images[0]], [config], pinned), null);
        }

        publish([operation("image_to_image", 1), multi]);
        assert.equal(check(images.slice(0, 2)), null,
          "the count limit must come from the same multi-image entry");
        const missing = createNode("image", undefined, { assetState: "missing" });
        assert.equal(check([...images.slice(0, 2), missing]), null);
        assert.notEqual(check(images.slice(0, 2),
          [{ ...config, inputRules: { ...config.inputRules, maxImages: 1 } }]), null);

        for (const reasonCode of ["route_disabled", "execution_paused"]) {
          publish([single, { ...multi, status: "unavailable", reasonCode }]);
          assert.notEqual(check(images.slice(0, 2)), null);
        }
        for (const operations of [[single], [single, { ...multi, status: "unknown" as const }],
          [single, { ...multi, status: "unavailable" as const, expiresAt: now - 1 }]]) {
          publish(operations);
          assert.equal(check(images.slice(0, 2)), null);
        }
        assert.equal(JSON.stringify({ settings, images }), original);
      } finally { setActiveLocale("zh-CN"); }
    });
  }
}

// Continuation Availability
for (const locale of ["en-US", "zh-CN"] as const) {
  test(`continuation uses its own decision and retains endpoint checks: ${locale}`, () => {
    setActiveLocale(locale);
    try {
      const config: ModelConfig = {
        id: "h3", kind: "video", protocol: "vllm_omni", modelId: "MiniMaxAI/MiniMax-H3",
        url: "http://models.test/v1", connectionType: "self_hosted", authMode: "none",
        inputRules: { profile: "vllm-omni-h3", allowedKinds: ["text", "image", "video"],
          maxImages: 1, maxVideos: 0, maxAudios: 0, videoModes: ["first_frame", "reference", "continuation"] },
      };
      const settings = { ...generationDefaults("video"), modelConfigId: config.id,
        prompt: "Continue the previous clip", videoMode: "continuation" as const };
      const clip = createNode("video", undefined, { src: "data:video/mp4;base64,AA==", assetState: "ready" });
      const original = JSON.stringify({ settings, clip });
      assert.equal(backendBlocker(settings, [clip], [config]), null);
      const now = Date.now();
      const upload: OperationAvailability = {
        operation: "video_generation", profile: "video_to_video", method: "POST", path: "/v1/videos",
        output: "video", status: "unavailable", reasonCode: "profile_unsupported",
        checkedAt: now, expiresAt: now + 30_000, inputDetails: [],
      };
      const continuation: OperationAvailability = { ...upload, profile: "video_continuation",
        status: "unknown", reasonCode: "profile_not_declared" };
      const publish = (value: OperationAvailability) => {
        config.availability = { configId: config.id, modelId: config.modelId, identity: "test",
          revision: crypto.randomUUID(), autoCheck: true, status: "unknown", reasonCode: "mixed_operations",
          checkedAt: now, expiresAt: now + 30_000, operations: [upload, value] };
      };
      publish(continuation);
      assert.equal(backendBlocker(settings, [clip], [config]), null);
      const detail = { name: "video", source: "service" as const, support: "supported" as const,
        minCount: 0, maxCount: 0, min: null, max: null, multipleOf: null, values: null };
      const supported = { ...continuation, status: "available" as const, reasonCode: "supported",
        inputDetails: [detail, { ...detail, name: "image" }] };
      publish(supported);
      assert.equal(backendBlocker(settings, [clip], [config]), null,
        "a cached continuation does not upload a video");
      const image = createNode("image", undefined, { src: "data:image/png;base64,AA==", assetState: "ready" });
      assert.notEqual(backendBlocker(settings, [clip, image], [config]), null,
        "continuation still checks actual uploaded images");
      assert.notEqual(backendBlocker(settings, [clip], [config], [image]), null,
        "a pinned image is still uploaded alongside the cached continuation");
      const uploadConfig = { ...config, inputRules: { ...config.inputRules, maxVideos: 1 },
        availability: { ...config.availability!, operations: [{ ...supported, profile: "video_to_video" }] } };
      assert.notEqual(backendBlocker({ ...settings, videoMode: "reference" }, [clip], [uploadConfig]), null,
        "a real video upload still exceeds the service's zero limit");
      assert.notEqual(backendBlocker({ ...settings, videoMode: "reference" }, [], [uploadConfig], [clip]), null,
        "a pinned reference video is an upload, not a cached continuation");
      for (const reasonCode of ["route_disabled", "operation_unsupported", "execution_paused"]) {
        publish({ ...continuation, status: "unavailable", reasonCode });
        assert.notEqual(backendBlocker(settings, [clip], [config]), null, reasonCode);
      }
      publish({ ...continuation, status: "unavailable", reasonCode: "execution_paused",
        declaration: { status: "unknown", reasonCode: "profile_not_declared", checkedAt: now, expiresAt: now + 30_000 },
        execution: { state: "paused", scope: "deployment", checkedAt: now - 6_000, expiresAt: now - 1_000 } });
      assert.equal(backendBlocker(settings, [clip], [config]), null);
      assert.equal(JSON.stringify({ settings, clip }), original);
    } finally { setActiveLocale("zh-CN"); }
  });
}

// Availability Retention
const availability = (
  reasonCode: string,
  checkedAt: number,
  expiresAt: number,
): ModelAvailability =>
  ({
    configId: "one",
    modelId: "served",
    identity: "one",
    autoCheck: false,
    status: reasonCode === "supported" ? "available" : "unknown",
    reasonCode,
    checkedAt,
    expiresAt,
    revision: "test",
    operations: [
      {
        operation: "image_edit",
        profile: "text_to_image",
        path: "/v1/images/edits",
        method: "POST",
        output: "image",
        status: reasonCode === "supported" ? "available" : "unknown",
        reasonCode,
        checkedAt,
        expiresAt,
        inputDetails: [],
      },
    ],
  }) as ModelAvailability;

test("saved catalogs and selectors keep a failed query past the retry window", () => {
  setActiveLocale("en-US");
  const now = Date.now();
  const failed = availability("protocol_unavailable", now - 10_000, now - 8_000);
  assert.equal(queryFailureReason(failed), "protocol_unavailable");
  assert.equal(currentAvailabilityForCatalog(failed), failed);
  assert.equal(
    availabilitySummary(failed),
    availabilityReason("protocol_unavailable"),
  );
  const presented = presentedAvailability(failed);
  assert.equal(presented.value, failed);
  assert.equal(presented.notice, "protocol_unavailable");

  const aged = availability("supported", now - 60_000, now - 30_000);
  assert.equal(queryFailureReason(aged), null);
  assert.equal(
    currentAvailabilityForCatalog(aged).operations[0].reasonCode,
    "observation_expired",
  );
  const expired = presentedAvailability(aged);
  assert.equal(expired.notice, "observation_expired");
  assert.equal(expired.value?.operations[0].reasonCode, "observation_expired");
});

// Local Model Progress
test("ComfyUI setup stages follow the operation, independent of file percentages", () => {
  const stage = (state: LocalDeployment["state"], phase: string, percent: number) =>
    comfySetupStage({ state, progress: { phase, percent }, installed: false } as LocalDeployment);
  assert.equal(stage("preparing", "creating_environment", 0), 1);
  assert.equal(stage("downloading", "downloading_package", 100), 1);
  assert.equal(stage("downloading", "downloading_package", 0), 1);
  assert.equal(stage("downloading", "downloading_weights", 100), 2);
  assert.equal(stage("starting", "launching_process", 0), 3);
  assert.equal(stage("failed", "downloading_package", 50), null);
  assert.equal(stage("ready", "launching_process", 100), null);
});

test("Local Model Progress — localProgressMetrics", () => {
  // download metrics use bytes, keep a trusted rate past six seconds and estimate ETA
  {
    const deployment = {
      progress: {
        completedBytes: 256,
        totalBytes: 1024,
        bytesPerSecond: 2048,
        sampledAt: 10000,
        heartbeatAt: 10000,
        lastProgressAt: 10000,
        phaseStartedAt: 0,
        status: "transferring",
      },
    } as LocalDeployment;
    assert.deepEqual(localProgressMetrics(deployment, 11000), {
      total: 1024,
      completed: 256,
      speed: 2048,
      elapsed: "0:11",
      percent: 25,
      status: "transferring",
      etaSeconds: 1,
      etaReason: null,
      retryAttempt: null,
      nextRetryAt: null,
      retrySeconds: null,
      heartbeatSeconds: 1,
      stalledSeconds: 1,
    });
    const slow = localProgressMetrics(deployment, 17000);
    assert.equal(slow.speed, 2048);
    assert.equal(slow.status, "transferring");
    assert.equal(slow.etaSeconds, 1);
    assert.equal(slow.heartbeatSeconds, 7);
    assert.equal(formatTransferBytes(2048), "2.00 KiB");
  }
  // explicit transfer states explain zero rate, retries, verification and stalls
  {
    const deployment = {
      progress: {
        completedBytes: 1024,
        totalBytes: 4096,
        bytesPerSecond: 2048,
        sampledAt: 20000,
        heartbeatAt: 20000,
        lastProgressAt: 8000,
        phaseStartedAt: 0,
        status: "stalled",
      },
    } as LocalDeployment;
    const stalled = localProgressMetrics(deployment, 20000);
    assert.equal(stalled.status, "stalled");
    assert.equal(stalled.speed, 2048);
    assert.equal(stalled.etaSeconds, null);
    assert.equal(stalled.etaReason, "stalled");
    assert.equal(stalled.stalledSeconds, 12);
    assert.equal(stalled.heartbeatSeconds, 0);

    deployment.progress = {
      ...deployment.progress,
      status: "waiting_retry",
      retryAttempt: 2,
      nextRetryAt: 21000,
      sampledAt: 17000,
      heartbeatAt: 17000,
      lastProgressAt: 16500,
    };
    const retry = localProgressMetrics(deployment, 17000);
    assert.equal(retry.status, "waiting_retry");
    assert.equal(retry.etaSeconds, null);
    assert.equal(retry.etaReason, "waiting_retry");
    assert.equal(retry.retryAttempt, 2);
    assert.equal(retry.retrySeconds, 4);

    deployment.progress = {
      ...deployment.progress,
      status: "verifying",
      nextRetryAt: undefined,
      retryAttempt: undefined,
    };
    const verifying = localProgressMetrics(deployment, 17000);
    assert.equal(verifying.status, "verifying");
    assert.equal(verifying.speed, 2048);
    assert.equal(verifying.etaSeconds, null);
    assert.equal(verifying.etaReason, "verifying");

    deployment.progress = {
      ...deployment.progress,
      status: "transferring",
      bytesPerSecond: 0,
    };
    const zero = localProgressMetrics(deployment, 17000);
    assert.equal(zero.status, "stalled");
    assert.equal(zero.etaSeconds, null);
    assert.equal(zero.etaReason, "stalled");

    deployment.progress = {
      completedBytes: 100,
      totalBytes: null,
      bytesPerSecond: 2048,
      status: "transferring",
      sampledAt: 17000,
    };
    const unknown = localProgressMetrics(deployment, 17000);
    assert.equal(unknown.etaSeconds, null);
    assert.equal(unknown.etaReason, "unknown_total");
  }
  // file counts never become byte progress and invalid totals stay indeterminate
  {
    const deployment = {
      progress: { completed: 9, total: 10, unit: "it" },
    } as LocalDeployment;
    assert.equal(localProgressMetrics(deployment).percent, null);
    deployment.progress = {
      completedBytes: 50,
      totalBytes: 0,
      bytesPerSecond: NaN,
    };
    assert.equal(localProgressMetrics(deployment).percent, null);
    assert.equal(localProgressMetrics(deployment).speed, null);
    deployment.progress = { completedBytes: 110, totalBytes: 100 };
    assert.equal(localProgressMetrics(deployment).percent, 100);
  }
});

test("Local Model Progress — stale evidence degrades explicit transfer states to stalled", () => {
  const deployment = (progress: Record<string, unknown>) =>
    ({
      state: "downloading",
      progress: {
        phase: "downloading_package",
        status: "transferring",
        completedBytes: 500,
        totalBytes: 1000,
        bytesPerSecond: 1024,
        sampledAt: 10000,
        heartbeatAt: 10000,
        lastProgressAt: 10000,
        phaseStartedAt: 0,
        ...progress,
      },
    }) as LocalDeployment;
  try {
    setActiveLocale("en-US");
    const t = (key: Parameters<typeof translate>[1], params?: Parameters<typeof translate>[2]) =>
      translate("en-US", key, params);
    const stale = localProgressMetrics(deployment({}), 61000);
    assert.equal(stale.status, "stalled");
    assert.equal(stale.etaSeconds, null);
    assert.equal(stale.etaReason, "stalled");
    assert.equal(stale.speed, 1024);
    assert.equal(stale.heartbeatSeconds, 51);
    assert.equal(stale.stalledSeconds, 51);
    const staleLabels = localTransferLabels(stale, true, t);
    assert.equal(
      staleLabels.speedLabel,
      "No new data for 51s · heartbeat 51s ago · Last speed 1.00 KiB/s",
    );
    assert.doesNotMatch(staleLabels.speedLabel, /^Speed /);
    assert.equal(staleLabels.etaLabel, "Remaining time paused while waiting for new data");

    const staleHeartbeat = localProgressMetrics(
      deployment({ sampledAt: 60000, heartbeatAt: 10000, lastProgressAt: 10000 }),
      61000,
    );
    assert.equal(staleHeartbeat.status, "stalled");
    assert.equal(staleHeartbeat.etaSeconds, null);
    assert.equal(staleHeartbeat.etaReason, "stalled");
    assert.equal(staleHeartbeat.heartbeatSeconds, 51);

    const fresh = localProgressMetrics(
      deployment({ sampledAt: 60000, heartbeatAt: 60000, lastProgressAt: 59000 }),
      61000,
    );
    assert.equal(fresh.status, "transferring");
    assert.equal(fresh.etaSeconds, 1);
    assert.equal(fresh.etaReason, null);
    assert.equal(fresh.heartbeatSeconds, 1);
    const freshLabels = localTransferLabels(fresh, true, t);
    assert.equal(freshLabels.speedLabel, "Speed 1.00 KiB/s");
    assert.equal(freshLabels.etaLabel, "Remaining 0:01");

    const staleRetry = localProgressMetrics(
      deployment({
        status: "waiting_retry",
        retryAttempt: 2,
        nextRetryAt: 22000,
        etaSeconds: null,
        etaReason: "waiting_retry",
      }),
      61000,
    );
    assert.equal(staleRetry.status, "stalled");
    assert.equal(staleRetry.etaSeconds, null);
    assert.equal(staleRetry.etaReason, "stalled");
    assert.equal(staleRetry.retryAttempt, null);
    assert.equal(staleRetry.nextRetryAt, null);
    assert.equal(staleRetry.retrySeconds, null);
    assert.equal(staleRetry.heartbeatSeconds, 51);
    const staleRetryLabels = localTransferLabels(staleRetry, true, t);
    assert.equal(
      staleRetryLabels.speedLabel,
      "No new data for 51s · heartbeat 51s ago · Last speed 1.00 KiB/s",
    );
    assert.doesNotMatch(staleRetryLabels.speedLabel, /Retrying/);
    assert.equal(
      staleRetryLabels.etaLabel,
      "Remaining time paused while waiting for new data",
    );

    const staleVerifying = localProgressMetrics(
      deployment({
        status: "verifying",
        etaSeconds: null,
        etaReason: "verifying",
      }),
      61000,
    );
    assert.equal(staleVerifying.status, "stalled");
    assert.equal(staleVerifying.etaSeconds, null);
    assert.equal(staleVerifying.etaReason, "stalled");
    const staleVerifyingLabels = localTransferLabels(staleVerifying, true, t);
    assert.equal(
      staleVerifyingLabels.speedLabel,
      "No new data for 51s · heartbeat 51s ago · Last speed 1.00 KiB/s",
    );
    assert.doesNotMatch(staleVerifyingLabels.speedLabel, /Checking/);
    assert.equal(
      staleVerifyingLabels.etaLabel,
      "Remaining time paused while waiting for new data",
    );

    const staleRetryHeartbeat = localProgressMetrics(
      deployment({
        status: "waiting_retry",
        retryAttempt: 1,
        nextRetryAt: 60000,
        sampledAt: 60000,
        heartbeatAt: 10000,
        lastProgressAt: 59000,
      }),
      61000,
    );
    assert.equal(staleRetryHeartbeat.status, "stalled");
    assert.equal(staleRetryHeartbeat.heartbeatSeconds, 51);

    const freshRetry = localProgressMetrics(
      deployment({
        status: "waiting_retry",
        retryAttempt: 2,
        nextRetryAt: 65000,
        sampledAt: 60000,
        heartbeatAt: 60000,
        lastProgressAt: 59000,
      }),
      61000,
    );
    assert.equal(freshRetry.status, "waiting_retry");
    assert.equal(freshRetry.retryAttempt, 2);
    assert.equal(freshRetry.retrySeconds, 4);
    assert.equal(freshRetry.etaReason, "waiting_retry");
    const freshRetryLabels = localTransferLabels(freshRetry, true, t);
    assert.equal(
      freshRetryLabels.speedLabel,
      "Retrying in 4s (attempt 2)… · Last speed 1.00 KiB/s",
    );
    assert.equal(
      freshRetryLabels.etaLabel,
      "Remaining time paused while waiting to retry",
    );

    const freshVerifying = localProgressMetrics(
      deployment({
        status: "verifying",
        sampledAt: 60000,
        heartbeatAt: 60000,
        lastProgressAt: 59000,
        etaSeconds: null,
        etaReason: "verifying",
      }),
      61000,
    );
    assert.equal(freshVerifying.status, "verifying");
    assert.equal(freshVerifying.etaSeconds, null);
    assert.equal(freshVerifying.etaReason, "verifying");
    const freshVerifyingLabels = localTransferLabels(freshVerifying, true, t);
    assert.equal(
      freshVerifyingLabels.speedLabel,
      "Checking downloaded files… · Last speed 1.00 KiB/s",
    );
    assert.equal(
      freshVerifyingLabels.etaLabel,
      "Remaining time paused while checking files",
    );
  } finally {
    setActiveLocale("en-US");
  }
});

test("Local Model Progress — transfer labels distinguish status, last speed, ETA and heartbeat in both locales", () => {
  try {
    for (const [locale, expected] of [
      [
        "en-US",
        {
          retry: "Retrying in 4s (attempt 2)… · Last speed 1.00 KiB/s",
          retryEta: "Remaining time paused while waiting to retry",
          verify: "Checking downloaded files… · Last speed 1.00 KiB/s",
          verifyEta: "Remaining time paused while checking files",
          stalled: "No new data for 12s · heartbeat 6s ago · Last speed 1.00 KiB/s",
          stalledEta: "Remaining time paused while waiting for new data",
          active: "Speed 1.00 KiB/s",
          activeEta: "Remaining 0:01",
        },
      ],
      [
        "zh-CN",
        {
          retry: "4 秒后重试（第 2 次）… · 上次速度 1.00 KiB/s",
          retryEta: "等待重试期间暂停估算剩余时间",
          verify: "正在校验下载文件… · 上次速度 1.00 KiB/s",
          verifyEta: "校验文件期间暂停估算剩余时间",
          stalled: "已 12 秒无新数据 · 心跳 6 秒前 · 上次速度 1.00 KiB/s",
          stalledEta: "等待新数据期间暂停估算剩余时间",
          active: "速度 1.00 KiB/s",
          activeEta: "剩余 0:01",
        },
      ],
    ] as const) {
      setActiveLocale(locale);
      const labels = (progress: LocalDeployment["progress"]) => {
        const deployment = {
          state: "downloading",
          progress: {
            phase: "downloading_package",
            completedBytes: 500,
            totalBytes: 1000,
            bytesPerSecond: 1024,
            sampledAt: 20000,
            heartbeatAt: 20000,
            lastProgressAt: 18000,
            phaseStartedAt: 0,
            ...progress,
          },
        } as LocalDeployment;
        const metrics = localProgressMetrics(deployment, 20000);
        return localTransferLabels(metrics, true, (key, params) =>
          translate(locale, key, params),
        );
      };
      const retry = labels({
        status: "waiting_retry",
        retryAttempt: 2,
        nextRetryAt: 24000,
        etaSeconds: null,
        etaReason: "waiting_retry",
      });
      assert.equal(retry.speedLabel, expected.retry);
      assert.equal(retry.etaLabel, expected.retryEta);
      const verifying = labels({
        status: "verifying",
        etaSeconds: null,
        etaReason: "verifying",
      });
      assert.equal(verifying.speedLabel, expected.verify);
      assert.equal(verifying.etaLabel, expected.verifyEta);
      const stalled = labels({
        status: "stalled",
        heartbeatAt: 14000,
        lastProgressAt: 8000,
        etaSeconds: null,
        etaReason: "stalled",
      });
      assert.equal(stalled.speedLabel, expected.stalled);
      assert.equal(stalled.etaLabel, expected.stalledEta);
      const active = labels({
        status: "transferring",
        sampledAt: 20000,
        heartbeatAt: 20000,
        lastProgressAt: 19000,
      });
      assert.equal(active.speedLabel, expected.active);
      assert.equal(active.etaLabel, expected.activeEta);
    }
  } finally {
    setActiveLocale("en-US");
  }
});
