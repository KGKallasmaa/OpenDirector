import assert from "node:assert/strict";
import test from "node:test";
import { createNode, type GenerationSettings } from "../../../apps/web/src/features/providers/model.ts";
import {
  h3FrameCount,
  changeGenerationSettings,
  generationActiveReferences,
  generationBlocker,
  generationDefaults,
  generationModelsFor,
  generationReferenceIssue,
  observedGenerationPrice,
  outputVideoNeedsStorage,
  GENERATION_RATIOS,
} from "../../../apps/web/src/features/canvas/generationCatalog.ts";
import {
  copyGenerationSettings,
  isGenerationSettings,
  sameGenerationSettings,
} from "../../../apps/web/src/features/canvas/dataBoundary.ts";
import { getNodeGenerationSettings } from "../../../apps/web/src/features/canvas/generationSettings.ts";
import { acceptanceRecord } from "../../browser/support/nextlabsAcceptance.ts";
import type { ProjectSnapshot } from "../../../apps/web/src/contracts/generated.ts";
import { videoDraftSize } from "../../../apps/web/src/features/canvas/videoDraftSize.ts";

// Generation Catalog
{
  const image = () =>
    createNode(
      "image",
      { x: 0, y: 0 },
      { src: "data:image/png;base64,test", assetState: "ready" },
    );

  test("Generation Catalog — generationDefaults / generationBlocker", () => {
    // switching to 1.0 Fast enforces the observed mode and duration without requiring a frame
    {
      const original = {
        ...generationDefaults("video"),
        prompt: "云朵移动",
        durationSeconds: 12,
      };
      const next = changeGenerationSettings(original, {
        model: "Seedance 1.0 Fast",
      });
      assert.equal(next.videoMode, "first-last");
      assert.equal(next.durationSeconds, 5);
      assert.equal(generationBlocker(next, []), null);
      assert.equal(original.videoMode, "reference");
      assert.match(
        generationBlocker({ ...next, videoMode: "reference" }, [])!,
        /不支持/,
      );
    }
    // first and last frames reject tail-only and broken references, then retain explicit roles
    {
      const first = image(),
        last = image(),
        unrelated = image();
      const settings = {
        ...generationDefaults("video"),
        videoMode: "first-last" as const,
        prompt: "平稳移动",
      };
      assert.match(
        generationBlocker({ ...settings, lastFrameNodeId: last.id }, [last])!,
        /先选择首帧/,
      );
      assert.match(
        generationBlocker({ ...settings, firstFrameNodeId: first.id }, [])!,
        /未连接或已丢失/,
      );
      const both = {
        ...settings,
        firstFrameNodeId: first.id,
        lastFrameNodeId: last.id,
      };
      assert.equal(generationBlocker(both, [last, first]), null);
      assert.match(
        generationBlocker(both, [unrelated, last, first])!,
        /最多连接 2/,
      );
      assert.deepEqual(
        generationActiveReferences(both, [unrelated, last, first]).map((item) => [
          item.node.id,
          item.role,
        ]),
        [
          [first.id, "firstFrame"],
          [last.id, "lastFrame"],
        ],
      );
      assert.deepEqual(generationActiveReferences(settings, [unrelated]), []);
      assert.match(
        generationBlocker({ ...both, prompt: "" }, [
          { ...first, data: { ...first.data, assetState: "missing" } },
          last,
        ])!,
        /首帧素材/,
      );
    }
    // ordinary references use supported, available media and never empty connected nodes
    {
      const valid = image(),
        empty = createNode("image", { x: 0, y: 0 });
      const video = createNode(
        "video",
        { x: 0, y: 0 },
        { src: "video.webm", assetState: "ready" },
      );
      const settings = generationDefaults("image");
      assert.match(generationBlocker(settings, [empty])!, /可用参考素材/);
      assert.deepEqual(
        generationActiveReferences(settings, [valid, empty, video]).map(
          (item) => item.node.id,
        ),
        [valid.id],
      );
      assert.equal(generationBlocker(settings, [valid]), null);
    }
    // tool references retain structured parameters but do not count as a media input
    {
      const tool = createNode(
        "tool",
        { x: 0, y: 0 },
        {
          tool: {
            kind: "camera_motion",
            fields: [{ name: "movement", values: ["推近"] }],
          },
        },
      );
      const video = generationDefaults("video");
      assert.match(generationBlocker(video, [tool])!, /提示词/);
      const references = generationActiveReferences(
        { ...video, prompt: "雨中街道" },
        [tool],
      );
      assert.equal(references[0]?.role, "tool");
      assert.deepEqual(references[0]?.node.data.tool, tool.data.tool);
      assert.match(
        generationReferenceIssue(tool, generationDefaults("image"))!,
        /运镜工具/,
      );
      assert.equal(
        generationActiveReferences({ ...video, videoMode: "first-last" }, [tool])[0]
          ?.role,
        "tool",
      );
    }
    // music selection resets incompatible audio parameters and validates 30–120 seconds
    {
      const original = {
        ...generationDefaults("audio"),
        prompt: "轻快钢琴",
        count: 4,
        durationSeconds: 5,
      };
      const music = changeGenerationSettings(original, {
        audioCreationType: "music",
      });
      assert.equal(music.model, "SeedMusic 1.0 Preview");
      assert.equal(music.durationSeconds, 30);
      assert.equal(music.count, 1);
      assert.equal(generationModelsFor(music).length, 1);
      assert.equal(generationBlocker({ ...music, durationSeconds: 120 }, []), null);
      for (const durationSeconds of [5, 29, 121, NaN])
        assert.match(generationBlocker({ ...music, durationSeconds }, [])!, /时长/);
      const spoken = changeGenerationSettings(music, {
        audioCreationType: "audio",
      });
      assert.equal(spoken.model, "SeedAudio 1.0");
      assert.equal(spoken.durationSeconds, 5);
    }
  });


  test("Generation Catalog — generationDefaults", () => {
    // reading mode keeps unsupported kinds distinct from unused audio references
    {
      const audio = createNode(
        "audio",
        { x: 0, y: 0 },
        { src: "audio.wav", assetState: "ready" },
      );
      const video = createNode(
        "video",
        { x: 0, y: 0 },
        { src: "clip.mp4", assetState: "ready" },
      );
      const image = createNode(
        "image",
        { x: 0, y: 0 },
        { src: "still.png", assetState: "ready" },
      );
      const reading = { ...generationDefaults("audio"), audioMode: "tts" as const };
      assert.match(generationReferenceIssue(audio, reading)!, /不使用该参考/);
      assert.match(generationReferenceIssue(video, reading)!, /未核实支持该素材类型/);
      assert.match(generationReferenceIssue(image, reading)!, /未核实支持该素材类型/);
    }
    // reading needs text and voice; audio references cannot silently replace reading text
    {
      const audio = createNode(
        "audio",
        { x: 0, y: 0 },
        { src: "audio.wav", assetState: "ready" },
      );
      const reading = { ...generationDefaults("audio"), audioMode: "tts" as const };
      assert.match(generationBlocker(reading, [audio])!, /朗读文本/);
      assert.match(generationReferenceIssue(audio, reading)!, /不使用该参考/);
      assert.deepEqual(generationActiveReferences(reading, [audio]), []);
      assert.equal(
        generationBlocker({ ...reading, prompt: "你好" }, [audio]),
        null,
      );
      assert.match(
        generationBlocker({ ...reading, prompt: "你好", voiceName: "" }, [])!,
        /朗读音色/,
      );
    }
    // menu-only models remain distinct from verified parameter capabilities
    {
      const settings = {
        ...generationDefaults("video"),
        model: "Wan 3.0",
        prompt: "山川",
      };
      assert.ok(
        generationModelsFor(settings).some((model) => model.name === "Wan 3.0"),
      );
      assert.match(generationBlocker(settings, [])!, /参数范围待核实/);
      assert.equal(observedGenerationPrice(settings), null);
      assert.match(
        generationBlocker({ ...settings, model: "Unknown future model" }, [])!,
        /不在已观察目录/,
      );
    }
    // product view preset is cleared on a model change and guarded for imported settings
    {
      const settings = {
        ...generationDefaults("image"),
        prompt: "产品三视图",
        imagePreset: "product-views" as const,
      };
      const next = changeGenerationSettings(settings, {
        model: "Seedream 5.0 Lite",
      });
      assert.equal(next.imagePreset, "none");
      assert.match(
        generationBlocker({ ...settings, model: "Seedream 5.0 Lite" }, [])!,
        /仅支持/,
      );
      assert.equal(observedGenerationPrice(settings), null);
    }
    // observed prices never extrapolate to different video duration, mode, resolution, or quantity
    {
      const settings = generationDefaults("video");
      assert.equal(observedGenerationPrice(settings)?.credits, 56);
      assert.deepEqual(
        observedGenerationPrice({ ...settings, model: "Seedance 2.0 mini" }),
        {
          credits: 24,
          beforeDiscount: 36,
          context: "全能参考 · 4 秒 · 720P · 1 条",
        },
      );
      for (const patch of [
        { durationSeconds: 5 },
        { resolution: "1080P" },
        { count: 2 },
        { videoMode: "first-last" as const },
      ])
        assert.equal(observedGenerationPrice({ ...settings, ...patch }), null);
      assert.equal(
        observedGenerationPrice(
          changeGenerationSettings(settings, { model: "Seedance 1.0 Fast" }),
        )?.credits,
        10,
      );
    }
  });

  test("Generation Catalog — image discounts and music observations are references, with unknown combinations left unpriced", () => {
    // image discounts and music observations are references, with unknown combinations left unpriced
    {
      const imageSettings = generationDefaults("image");
      assert.deepEqual(observedGenerationPrice(imageSettings), {
        credits: 8,
        beforeDiscount: 11,
        context: "2K · 1 张",
      });
      assert.equal(
        observedGenerationPrice({ ...imageSettings, model: "Seedream 4.0" })
          ?.credits,
        1,
      );
      assert.equal(
        observedGenerationPrice({ ...imageSettings, resolution: "4K" }),
        null,
      );
      const music = changeGenerationSettings(generationDefaults("audio"), {
        audioCreationType: "music",
      });
      assert.equal(observedGenerationPrice(music)?.credits, 6);
      assert.equal(
        observedGenerationPrice({ ...music, durationSeconds: 60 }),
        null,
      );
      assert.equal(
        observedGenerationPrice({
          ...generationDefaults("audio"),
          audioMode: "unified",
        }),
        null,
      );
    }
    // H3 output preview matches upward frame alignment and round-to-even ties
    {
      for (const [seconds, frames] of [[4, 107], [107 / 24, 107], [4.5, 124], [5, 124], [15, 362], [124.5 / 24, 124]]) {
        assert.equal(h3FrameCount(seconds), frames);
      }
    }
    // audio task switches leave no dubbing-only fields behind
    {
      const dubbing: GenerationSettings = {
        ...generationDefaults("audio"),
        audioTask: "dubbing",
        targetLanguage: "it",
        sourceLanguage: "en",
        generateSubtitles: false,
      };
      const speech = changeGenerationSettings(dubbing, { audioTask: "text2audio" });
      assert.equal(speech.targetLanguage, undefined);
      assert.equal(speech.sourceLanguage, undefined);
      assert.equal(speech.generateSubtitles, undefined);
      assert.equal(
        changeGenerationSettings(speech, { audioTask: "separation" }).outputVideo,
        undefined,
      );
      const back = changeGenerationSettings(speech, { audioTask: "dubbing" });
      assert.equal(back.targetLanguage, "en");
    }
    // output video storage gate blocks only an enabled output with missing storage
    {
      assert.equal(outputVideoNeedsStorage(true, true, false), true);
      assert.equal(outputVideoNeedsStorage(true, false, false), false);
      assert.equal(outputVideoNeedsStorage(true, undefined, false), false);
      assert.equal(outputVideoNeedsStorage(true, true, true), false);
      assert.equal(outputVideoNeedsStorage(true, true, undefined), false);
      assert.equal(outputVideoNeedsStorage(false, true, false), false);
    }
  });
}

// Magi Settings
{
  test("public video references survive parameter editing and independent copies", () => {
    const settings = { ...generationDefaults("video"), referenceMediaUrls: [{ kind: "image" as const, url: "https://assets.example.org/image.png" }] };
    const node = createNode("video");
    node.data.settings = settings;
    const edited = { ...getNodeGenerationSettings(node), audioEnabled: false };
    assert.deepEqual(edited.referenceMediaUrls, settings.referenceMediaUrls);
    const copied = copyGenerationSettings(edited);
    assert.notEqual(copied.referenceMediaUrls, edited.referenceMediaUrls);
    assert.notEqual(copied.referenceMediaUrls?.[0], edited.referenceMediaUrls?.[0]);
    assert.equal(sameGenerationSettings(copied, edited), true);
    assert.equal(sameGenerationSettings(copied, { ...edited, referenceMediaUrls: [] }), false);
    assert.equal(sameGenerationSettings(copied, { ...edited, referenceMediaUrls: [{ kind: "video", url: settings.referenceMediaUrls[0].url }] }), false);
    assert.equal(isGenerationSettings(copied), true);
    assert.equal(isGenerationSettings({ ...copied, referenceMediaUrls: [{ kind: "file", url: "https://assets.example.org/image.png" }] }), false);
  });
}

// Nextlabs Acceptance
{
  const record = {
    locale: "en-US", scenario: "local",
    projectId: "00000000-0000-4000-8000-000000000001",
    jobId: "f8118502-6fd1-54f1-99f3-f5156d8c79cc",
    assetId: "ffffffff-ffff-4fff-bfff-ffffffffffff",
    path: "/miga/v2/generations",
  };

  test("acceptance report preserves exact identifiers and only its declared fields", () => {
    assert.deepEqual(acceptanceRecord({ ...record, raw: "untrusted response" }), record);
    assert.deepEqual(JSON.parse(JSON.stringify(acceptanceRecord(record))), record);
    for (const locale of ["en-US", "zh-CN"]) {
      for (const scenario of ["text", "remote", "local"]) {
        assert.deepEqual(acceptanceRecord({ ...record, locale, scenario }), { ...record, locale, scenario });
      }
    }
  });

  for (const key of ["projectId", "jobId", "assetId"]) {
    test(`acceptance report rejects malformed ${key} instead of persisting it`, () => {
      for (const value of [null, 123, {}, { toString: () => record.jobId }, "", "../../payload.js",
        "<script>alert(1)</script>", record.jobId + "\n", record.jobId + "x", record.jobId.toUpperCase(),
        "00000000-0000-0000-0000-000000000000", "x".repeat(100000)]) {
        assert.throws(() => acceptanceRecord({ ...record, [key]: value }));
      }
    });
  }

  test("acceptance report rejects unexpected locale, scenario and provider path", () => {
    for (const [key, value] of [["locale", "fr"], ["scenario", "arbitrary"], ["path", "/miga/v2/generations\n"],
      ["path", "../../payload.js"], ["path", "https://evil.example/script"]]) {
      assert.throws(() => acceptanceRecord({ ...record, [key]: value }));
    }
  });
}

// Video Draft Size
{
  const draft = {
    ...createNode("video", { x: 12, y: 24 }),
    width: 240,
    height: 160,
  };

  function snapshot(jobs: unknown[] = []) {
    return {
      canvasItems: [
        {
          id: draft.id,
          binding: { role: "generation", objectRef: { id: "spec" } },
        },
      ],
      generationSpecs: [{ id: "spec", currentResultId: null }],
      jobs,
    } as unknown as ProjectSnapshot;
  }

  test("Video Draft Size — snapshot / videoDraftSize", () => {
    // an unsubmitted video keeps its long edge through repeated ratio picks
    {
      let node = draft;
      const project = snapshot([
        { originItemId: "other", inputSnapshot: { spec: { id: "other" } } },
      ]);
      for (const ratio of GENERATION_RATIOS) {
        const size = videoDraftSize(node, ratio, project);
        assert.ok(size);
        const [w, h] = ratio.split(":").map(Number);
        assert.equal(Math.max(size.width, size.height), 240);
        assert.ok(Math.abs(size.width / size.height - w! / h!) < 1e-9);
        node = { ...node, ...size };
      }
      assert.deepEqual(videoDraftSize(node, "auto", project), {
        width: 240,
        height: 135,
      });
    }
    // video content and any submission history protect the frame size
    {
      for (const job of [
        {
          originItemId: draft.id,
          status: "cancelled",
          inputSnapshot: { spec: { id: "old" } },
        },
        {
          originItemId: null,
          status: "succeeded",
          inputSnapshot: { spec: { id: "spec" } },
        },
      ]) {
        assert.equal(videoDraftSize(draft, "1:1", snapshot([job])), undefined);
      }
      for (const data of [{ src: "clip.mp4" }, { backendAssetId: "missing" }]) {
        const node = { ...draft, data: { ...draft.data, ...data } };
        assert.equal(videoDraftSize(node, "1:1", snapshot()), undefined);
      }
    }
  });
}
