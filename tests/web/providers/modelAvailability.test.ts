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
import { setActiveLocale } from "../../../apps/web/src/i18n/messages.ts";
import { generationDefaults } from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import { pinnedPrecheckNodes } from "../../../apps/web/src/features/canvas/workspaceInteraction.ts";
import { createNode, type CanvasNode } from "../../../apps/web/src/features/providers/model.ts";
import {
  availabilitySummary,
  presentedAvailability,
} from "../../../apps/web/src/features/providers/availabilityPresentation.ts";
import {
  comfySetupStage,
  formatTransferBytes,
  hasLocalProgress,
  isProgressReset,
  localProgressAgeSeconds,
  localProgressKey,
  localProgressMetrics,
  reconcileLocalProgress,
} from "../../../apps/web/src/backend/localModelProgress.ts";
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
  // download metrics use bytes and expire a stale transfer rate
  {
    const deployment = {
      progress: {
        completedBytes: 256,
        totalBytes: 1024,
        bytesPerSecond: 2048,
        sampledAt: 10000,
        phaseStartedAt: 0,
      },
    } as LocalDeployment;
    assert.deepEqual(localProgressMetrics(deployment, 11000), {
      total: 1024,
      completed: 256,
      speed: 2048,
      elapsed: "0:11",
      percent: 25,
    });
    assert.equal(localProgressMetrics(deployment, 17000).speed, 0);
    assert.equal(formatTransferBytes(2048), "2.00 KiB");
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

test("Local Model Progress — retain, update, clear and timestamp trusted progress", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const weights = {
    step: "weights",
    phase: "downloading_weights",
    completedBytes: 43,
    totalBytes: 100,
    percent: 43,
    sampledAt: 10000,
    attemptStartedAt: 1000,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: weights })], 11000);
  let current = result.deployments[0];
  assert.equal(localProgressKey(current), "moss-image-sft-comfyui:moss");
  assert.equal(current.progressRetained, false);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progressNotice, null);
  assert.equal(hasLocalProgress({}), false);
  assert.equal(hasLocalProgress(null), false);
  assert.equal(hasLocalProgress(weights), true);
  result = reconcileLocalProgress(result.cache, [deployment({ progress: null })], 16000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, true);
  assert.equal(current.progress, weights);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progressNotice, null);
  assert.equal(localProgressAgeSeconds(current.progressUpdatedAt, 16000), 6);
  result = reconcileLocalProgress(result.cache, [deployment({ progress: {} as LocalDeployment["progress"] })], 17000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, true);
  assert.equal(current.progress, weights);
  const recovered = { ...weights, completedBytes: 44, percent: 44, sampledAt: 20000 };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: recovered })], 21000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, false);
  assert.equal(current.progress, recovered);
  assert.equal(current.progressUpdatedAt, 20000);
  assert.equal(current.progressNotice, null);
  assert.equal(
    reconcileLocalProgress(result.cache, [deployment({ progress: { ...recovered, sampledAt: undefined } })], 25000)
      .deployments[0].progressUpdatedAt,
    25000,
  );
  const failed = reconcileLocalProgress(result.cache, [
    deployment({ state: "failed", errorCode: "local_model_download", progress: recovered }),
  ], 26000).deployments[0];
  assert.equal(failed.progress, null);
  assert.equal(failed.progressRetained, false);
  assert.equal(failed.progressUpdatedAt, null);
  assert.equal(failed.progressNotice, "failed");
  const stillFailed = reconcileLocalProgress(result.cache, [
    deployment({ state: "failed", errorCode: "local_model_download", progress: recovered }),
  ], 27000);
  assert.equal(stillFailed.deployments[0].progressNotice, "failed");
  const retried = reconcileLocalProgress(stillFailed.cache, [deployment({ progress: null })], 28000);
  assert.equal(retried.deployments[0].progress, null);
  assert.equal(retried.deployments[0].progressNotice, "reset");
  const restarted = reconcileLocalProgress(stillFailed.cache, [
    deployment({ progress: { ...weights, completedBytes: 0, percent: 0, attemptStartedAt: 2000, sampledAt: 28000 } }),
  ], 28000);
  assert.equal(restarted.deployments[0].progress!.completedBytes, 0);
  assert.equal(restarted.deployments[0].progressNotice, "reset");
  const lower = reconcileLocalProgress(result.cache, [
    deployment({ progress: { ...recovered, completedBytes: 12, percent: 12, attemptStartedAt: 1000 } }),
  ], 30000).deployments[0];
  assert.equal(lower.progress!.completedBytes, 12);
  assert.equal(lower.progressNotice, null);
  assert.equal(isProgressReset(recovered, { ...recovered, completedBytes: 12 }), false);
  assert.equal(isProgressReset(recovered, { ...recovered, attemptStartedAt: 2000 }), true);
  assert.equal(isProgressReset(recovered, { ...recovered, phase: "creating_environment" }), false);
  assert.equal(isProgressReset(recovered, { ...recovered, completedBytes: 50 }), false);
  for (const [state, notice] of [
    ["stopped", "stopped"],
    ["stopping", "stopping"],
    ["ready", null],
    ["running", null],
  ] as const) {
    const cleared = reconcileLocalProgress(result.cache, [
      deployment({ state, progress: recovered }),
    ], 30000).deployments[0];
    assert.equal(cleared.progress, null);
    assert.equal(cleared.progressRetained, false);
    assert.equal(cleared.progressNotice, notice);
  }
});

test("Local Model Progress — multi-package, stage and adapter transitions are not resets", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const packageA = {
    phase: "downloading_package",
    artifact: "torch-2.13.0.whl",
    completedBytes: 1000,
    totalBytes: 4096,
    percent: 24,
    sampledAt: 1000,
    attemptStartedAt: 500,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: packageA })], 2000);
  const packageB = {
    phase: "downloading_package",
    artifact: "comfyui-portable.7z",
    completedBytes: 0,
    totalBytes: 8192,
    percent: 0,
    sampledAt: 2000,
    attemptStartedAt: 500,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: packageB })], 2100);
  assert.equal(result.deployments[0].progressNotice, null);
  assert.equal(result.deployments[0].progress!.artifact, "comfyui-portable.7z");
  assert.equal(result.deployments[0].progress!.completedBytes, 0);
  assert.equal(isProgressReset(packageA, packageB), false);
  const environment = {
    step: "environment",
    phase: "creating_environment",
    sampledAt: 3000,
    attemptStartedAt: 500,
  };
  result = reconcileLocalProgress(result.cache, [
    deployment({ state: "preparing", progress: environment }),
  ], 3100);
  assert.equal(result.deployments[0].progressNotice, null);
  assert.equal(result.deployments[0].progress!.phase, "creating_environment");
  assert.equal(result.deployments[0].progress!.completedBytes, undefined);
  assert.equal(isProgressReset(packageB, environment), false);
  const weights = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "OpenMOSS-Team/MOSS-Image-SFT",
    completedBytes: 43,
    totalBytes: 100,
    percent: 43,
    sampledAt: 4000,
    attemptStartedAt: 500,
  };
  result = reconcileLocalProgress(result.cache, [
    deployment({ state: "downloading", progress: weights }),
  ], 4100);
  const adapter = {
    phase: "downloading_dependency",
    artifact: "adapter/model",
    completedBytes: 0,
    totalBytes: 100,
    percent: 0,
    sampledAt: 5000,
    attemptStartedAt: 500,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: adapter })], 5100);
  assert.equal(result.deployments[0].progressNotice, null);
  assert.equal(result.deployments[0].progress!.phase, "downloading_dependency");
  assert.equal(result.deployments[0].progress!.completedBytes, 0);
  assert.equal(isProgressReset(weights, adapter), false);
  const retried = { ...weights, attemptStartedAt: 600, sampledAt: 6000 };
  const reset = reconcileLocalProgress(result.cache, [
    deployment({ progress: retried }),
  ], 6100).deployments[0];
  assert.equal(reset.progressNotice, "reset");
  assert.equal(isProgressReset(weights, retried), true);
});

test("Local Model Progress — partial heartbeat keeps trusted byte evidence", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const weights = {
    step: "weights",
    phase: "downloading_weights",
    completedBytes: 43,
    totalBytes: 100,
    percent: 43,
    sampledAt: 10000,
    attemptStartedAt: 1000,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: weights })], 11000);
  const heartbeat = {
    phase: "downloading_weights",
    sampledAt: 15000,
    attemptStartedAt: 1000,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: heartbeat })], 16000);
  let current = result.deployments[0];
  assert.equal(current.progressRetained, true);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progress!.completedBytes, 43);
  assert.equal(current.progress!.totalBytes, 100);
  assert.equal(current.progress!.percent, 43);
  assert.equal(current.progress!.sampledAt, 10000);
  assert.equal(current.progressNotice, null);
  assert.equal(localProgressMetrics(current).percent, 43);
  const timestampOnly = { phase: "downloading_weights", sampledAt: 17000 };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: timestampOnly })], 18000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, true);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progress!.completedBytes, 43);
  const recovered = { ...weights, completedBytes: 44, percent: 44, sampledAt: 20000 };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: recovered })], 21000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, false);
  assert.equal(current.progressUpdatedAt, 20000);
  assert.equal(current.progress!.completedBytes, 44);
  assert.equal(current.progressNotice, null);
});

test("Local Model Progress — cumulative weights keep bytes across artifacts while packages switch", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const weightsA = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "artifact-A",
    completedBytes: 43,
    totalBytes: 100,
    percent: 43,
    sampledAt: 10000,
    attemptStartedAt: 1000,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: weightsA })], 11000);
  const weightsBPartial = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "artifact-B",
    sampledAt: 15000,
    attemptStartedAt: 1000,
  };
  result = reconcileLocalProgress(result.cache, [
    deployment({ progress: weightsBPartial }),
  ], 16000);
  let current = result.deployments[0];
  assert.equal(current.progressNotice, null);
  assert.equal(current.progressRetained, true);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progress!.artifact, "artifact-B");
  assert.equal(current.progress!.completedBytes, 43);
  assert.equal(current.progress!.totalBytes, 100);
  assert.equal(current.progress!.percent, 43);
  assert.equal(current.progress!.sampledAt, 10000);
  const resetPartial = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "artifact-B",
    sampledAt: 18000,
    attemptStartedAt: 2000,
  };
  const reset = reconcileLocalProgress(result.cache, [
    deployment({ progress: resetPartial }),
  ], 19000).deployments[0];
  assert.equal(reset.progressNotice, "reset");
  assert.equal(reset.progressRetained, false);
  assert.equal(reset.progress!.completedBytes, undefined);
  const packageA = {
    phase: "downloading_package",
    artifact: "pkg-A",
    completedBytes: 1000,
    totalBytes: 4096,
    percent: 24,
    sampledAt: 20000,
    attemptStartedAt: 1000,
  };
  let packages = reconcileLocalProgress({}, [deployment({ progress: packageA })], 21000);
  const packageBPartial = {
    phase: "downloading_package",
    artifact: "pkg-B",
    sampledAt: 22000,
    attemptStartedAt: 1000,
  };
  packages = reconcileLocalProgress(packages.cache, [
    deployment({ progress: packageBPartial }),
  ], 23000);
  current = packages.deployments[0];
  assert.equal(current.progressNotice, null);
  assert.equal(current.progressRetained, false);
  assert.equal(current.progress!.artifact, "pkg-B");
  assert.equal(current.progress!.completedBytes, undefined);
  assert.equal(current.progressUpdatedAt, 22000);
});

test("Local Model Progress — percent-only fallback preserves observation age", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const percentOnly = {
    step: "weights",
    phase: "downloading_weights",
    percent: 43,
    sampledAt: 10000,
    attemptStartedAt: 1000,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: percentOnly })], 11000);
  let current = result.deployments[0];
  assert.equal(current.progressRetained, false);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progressNotice, null);
  assert.equal(localProgressMetrics(current).percent, null);
  const heartbeat = {
    step: "weights",
    phase: "downloading_weights",
    sampledAt: 17000,
    attemptStartedAt: 1000,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: heartbeat })], 18000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, true);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progress!.percent, 43);
  assert.equal(current.progress!.sampledAt, 10000);
  assert.equal(current.progressNotice, null);
  assert.equal(localProgressAgeSeconds(current.progressUpdatedAt, 18000), 8);
  const freshPercent = { ...percentOnly, sampledAt: 18000 };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: freshPercent })], 19000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, false);
  assert.equal(current.progressUpdatedAt, 18000);
  assert.equal(current.progress!.percent, 43);
  assert.equal(current.progress!.sampledAt, 18000);
  assert.equal(current.progressNotice, null);
  const freshBytes = {
    step: "weights",
    phase: "downloading_weights",
    completedBytes: 50,
    totalBytes: 100,
    sampledAt: 20000,
    attemptStartedAt: 1000,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: freshBytes })], 21000);
  current = result.deployments[0];
  assert.equal(current.progressRetained, false);
  assert.equal(current.progressUpdatedAt, 20000);
  assert.equal(current.progress!.sampledAt, 20000);
  assert.equal(localProgressMetrics(current).percent, 50);
  assert.equal(current.progressNotice, null);
  const retried = {
    step: "weights",
    phase: "downloading_weights",
    percent: 0,
    sampledAt: 21000,
    attemptStartedAt: 2000,
  };
  const reset = reconcileLocalProgress(result.cache, [deployment({ progress: retried })], 22000).deployments[0];
  assert.equal(reset.progressNotice, "reset");
  assert.equal(reset.progressRetained, false);
  assert.equal(reset.progress!.percent, 0);
  assert.equal(reset.progress!.sampledAt, 21000);
  assert.equal(reset.progressUpdatedAt, 21000);
});

test("Local Model Progress — total-only heartbeat preserves byte observation age", () => {
  const deployment = (changes: Partial<LocalDeployment> = {}): LocalDeployment => ({
    id: "moss",
    recipeId: "moss-image-sft-comfyui",
    configId: null,
    state: "downloading",
    errorCode: null,
    installed: false,
    revision: null,
    totalBytes: null,
    progress: null,
    ...changes,
  });
  const moving = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "artifact-A",
    completedBytes: 43,
    totalBytes: 100,
    percent: 43,
    bytesPerSecond: 1024,
    sampledAt: 10000,
    attemptStartedAt: 1000,
  };
  let result = reconcileLocalProgress({}, [deployment({ progress: moving })], 11000);
  const totalOnly = {
    step: "weights",
    phase: "downloading_weights",
    artifact: "artifact-A",
    totalBytes: 100,
    sampledAt: 17000,
    attemptStartedAt: 1000,
  };
  result = reconcileLocalProgress(result.cache, [deployment({ progress: totalOnly })], 18000);
  const current = result.deployments[0];
  assert.equal(current.progressNotice, null);
  assert.equal(current.progressRetained, true);
  assert.equal(current.progressUpdatedAt, 10000);
  assert.equal(current.progress!.completedBytes, 43);
  assert.equal(current.progress!.totalBytes, 100);
  assert.equal(current.progress!.percent, 43);
  assert.equal(current.progress!.bytesPerSecond, 1024);
  assert.equal(current.progress!.sampledAt, 10000);
  assert.equal(localProgressMetrics(current, 18000).speed, 0);
});
