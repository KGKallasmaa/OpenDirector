# 操作手册 / Field guide

## 离线检查 / Offline check

Run from the skill folder. Keep a zero-based continuous CFR timeline per take. Use exact fractions. Map VFR timestamps first. Set `--working-fps` only when changing playback speed while retaining every frame. For other retimes supply measured task durations and map returned frames to timeline units after removing handles.

在技能目录执行。每版单独检查从零开始的连续恒帧率时间线。帧率和秒数可填分数。变帧率先映射时间戳。仅保帧变速时使用 `--working-fps`。其他变速明确填写实际任务时长，返回帧数去余量后换算到时间线。

```sh
python3 scripts/check_plan.py references/example.csv --frames 600 --fps 24
python3 scripts/check_plan.py references/dialogue.csv --frames 2984 --fps 24000/1001 --working-fps 24
python3 scripts/check_plan.py references/repair.csv --frames 2984 --fps 24000/1001 --working-fps 24
```

- Give each shot a unique `id`, half-open `start,end` and `mode` of `edit`, `local` or `keep`. Omit the `task` column for one job per edit. Otherwise give each edit a task ID. Repeat it only on adjoining shots submitted together. Keep task data empty for other modes.
- Fill optional task totals only on the first row. `input_s` defaults to frames divided by working fps, `output_s` defaults to input. Include billable handles explicitly. `returned_frames` warns on a mismatch. A blank skips that check. Invalid coverage exits nonzero. The examples report deficits of 1, 1 and 3 frames. Resolve them before adoption.
- For linear per-second pricing pass both `--input-rate` and `--output-rate` in one currency. Mark reused spans as keep in a separate incremental plan. Report tests, rounding, minimums, retries and actual receipts separately. The checker never reads a bill.
- 每镜唯一 `id`，区间为左闭右开。每次编辑只含一镜可省略 task 列。否则所有 edit 行填写任务编号，仅连续合并的镜头共用编号。local、keep 行不填任务数据。
- 只在任务首行填写可选总量。输入秒数默认按工作帧率计算，输出默认等于输入。计费余量需显式计入。返回帧数留空跳过，帧差只提示复核，覆盖错误退出非零。三个示例分别少 1、1、3 帧，采用前处理。
- 仅线性秒价传入同币种的输入和输出单价。复用区间在增量计划中标为 keep。试片、取整、最低计费、重试和真实回执单列。工具不读账单。

## 同步原声 / Synchronized audio

先选对语言和音轨。以下示例适用于已对齐、从零开始的输入，`AUDIO_INDEX` 是从零计的音轨序号，`SAMPLES` 是该段视频时长乘以 48000 后四舍五入的采样数。先检查原始偏移和实际解码长度，修正错位或缺音。仅用补齐和截尾处理已确认的编码尾差。

Use the final edit input, including handles and speed changes. For aligned zero-based streams, choose the intended audio track and round the exact video duration times 48,000 to the nearest sample. Check offsets and decoded length first. Use padding or trimming only for verified codec tail differences.

```sh
ffprobe -v error -show_streams -of json "$INPUT"
ffmpeg -v error -n -i "$INPUT" -map "0:a:$AUDIO_INDEX" -ar 48000 \
  -af "aresample=48000,apad,atrim=end_sample=$SAMPLES" -c:a pcm_s16le "$WAV"
```

复用前核对音频指纹和版本。没有匹配节点时，用 `asset import` 和 `canvas add-material` 创建独立音频节点。已有编辑节点用 `reference add` 或 `reference update` 补齐绑定，保留原图顺序，用 `generation-spec set-prompt` 同步提示词。只要求绑定时停在读回和预检。

Reuse a matching audio node after checking fingerprint and revision. Otherwise import the WAV and place it on the canvas. For existing edits, add or update the reference and prompt in place, preserving image order. Pin the asset with its canvas `sourceVersion`. Stop after readback and precheck for binding-only requests.

For a frame-preserving 24000/1001 to 24 conversion, speed up reference audio by 1.001. At 48 kHz each original frame spans 2002 samples and each working frame spans 2000. Restore the original track at delivery speed. For the optional check below, independently decode the intended audio from the pinned source with matching trim, tempo and channels. Use FFmpeg `-c:a pcm_s16le -ar 48000 -f hash -` and pass the SHA256 hex value only. Hash the expected PCM before lossy encoding. A WAV file hash includes headers. An AAC round trip changes samples.

保帧从 24000/1001 转到 24 时，参考音频加速 1.001 倍。48 kHz 下每帧从 2002 采样变成 2000，交付时恢复原速原声。按固定源版本、裁剪、速度和声道独立重建预期 PCM，用上面的 FFmpeg 参数取十六进制摘要。不要用 WAV 整文件摘要或经 AAC 再解码的采样代替。

```sh
python3 scripts/check_audio.py "$WAV" --frames 1041 --fps 24 --channels 2 --pcm-sha256 "$EXPECTED"
```

## CLI / OpenDirector

Read the installed help first. A repository checkout, installed app and provider can differ. Use existing authenticated context without displaying credentials. Never infer support from the model name.

```sh
opendirector --project "$PROJECT" project show
opendirector --project "$PROJECT" model list
opendirector video create --help
opendirector generation precheck --help
opendirector generation submit --help
```

以下命令按当前仓库的 CLI 参数编写。创建节点会写入画布。变量取自当前项目，模型填配置 UUID，引用填画布项 UUID。下例为双人有声片段，SYNC_AUDIO 填本段独立音频节点的 UUID。位置先避开已有内容。仅在安装版支持该契约时使用。The CLI requires a duration argument and clears it for Edit. Let the provider adapter choose its wire value. Confirm the model actually accepts the chosen combination in edit mode.

```sh
opendirector --project "$PROJECT" --operation-id "$CREATE_ID" video create \
  --model "$MODEL_CONFIG" --video-operation edit --duration 0 \
  --resolution "$RESOLUTION" --x "$X" --y "$Y" --prompt "$PROMPT" \
  --reference-item "$CLIP" --reference-item "$LOOK_1" --reference-item "$LOOK_2" \
  --reference-item "$SYNC_AUDIO"
opendirector --project "$PROJECT" project show
opendirector --project "$PROJECT" generation precheck --spec-id "$SPEC"
```

双人有声示例应有四条有效引用。只有视频和两张图时，即使预检返回 `ready=true`，仍缺独立原声。读回后如有 `follow_current`，用 `reference update` 固定素材版本并保留来源节点，再重新预检。

If creation returns `follow_current`, pin those references with `reference update`, preserve canvas provenance and repeat precheck. For this example expect four active references in order (`@视频1`, `@图1`, `@图2`, `@音频1`). Verify the resolved WAV fingerprint, start, sample count and dialogue sync against this segment. A passing three-reference precheck would miss the audio. Check ready, modelId, videoMode=edit, referenceCount, price and actual ordered assets against the plan. Read spec and item IDs and revisions from saved state. If the installed CLI lacks Edit, leave a portable plan and name the missing capability. Do not submit a different operation.

Only for an authorized run with a verified adoption policy, use a separate submission UUID. The example project's if_current policy can automatically adopt a new result. For preview-only work use isolated candidates and avoid replacing existing adopted content.

```sh
opendirector --project "$PROJECT" --operation-id "$SUBMIT_ID" generation submit \
  --spec-id "$SPEC" --origin-item-id "$ITEM" --expected-spec-revision "$SR" \
  --expected-version "generation_spec:$SPEC:$SR" --expected-version "canvas_item:$ITEM:$IR" \
  --adoption-policy "$POLICY"
```

Follow the returned wait instruction. On timeout check jobs by origin item, operation receipt and input snapshot. A pending or unknown job is not a failed take. Reuse an ID only to replay identical inputs. Re-read after a conflict.

## 提示词 / Shot prompts

Use the project's actual reference notation. Number by media type and check the resolved order. The following Chinese examples use the observed OpenDirector notation. For every audible example append the sole sound reference sentence from the handoff example unless the user opts out. Remove it for silent clips.

- 双人递物 / handoff. 只改@视频1里右侧戴眼镜男子为@图1、门缝内短发女子为@图2。设定图仅决定外形，视频决定视线、动作、机位和光影。两人的手按原帧接触卡片，拇指盖住卡角，退场后门口留空。以同起点@音频1为唯一口型、停顿和说话人参考。
- 跨屏 / crossing. @视频1中先在显示器里、再探出边框的女子始终是@图1同一人。原首帧为空屏。越界前边框裁切身体，越界后屏内不留副本。伏桌者、椅背及披衣接触位置保持原样。
- 遮挡 / occlusion. 只将@视频1里走出店门的女子改为@图1。前景路人经过时身体遮住她的尾巴。衣服上的头像随衣褶移动，保留路人的脸和手。若只剩尾巴穿帮，用原片路人轮廓做前景遮罩，逐帧查交叉前、交叉中和分离后。
- Object edit. Change only the red satchel in video 1 to the bag in image 1. Keep the original strap path, moving hand in front, shadows and shot timing. Apply exact lettering separately after tracking.

## 交付 / Delivery

```sh
ffprobe -v error -count_frames -show_streams -show_format -of json "$MASTER"
ffmpeg -v error -xerror -i "$MASTER" -map 0:v:0 -map '0:a?' -fps_mode passthrough -enc_time_base:v demux -f null -
ffmpeg -hide_banner -i "$MASTER" -map 0:a:0 -af ebur128=peak=true:framelog=verbose -f null -
```

Probe each actual take before conforming. Run the last command only for audio. Compare original and edited frame pairs at source timestamps. Verify the first and last intended sample and stream offsets. Source audio, reference audio and final mix have separate roles. A loudness target is delivery-specific. When the user requests only a level change, preserve relative balance, test true peak after encoding and verify video stream copy. Report exact paths, what was retained, new vs reused takes, estimate vs billing and any unsolved defects.

## Compare rounds / 比较轮次

For a quick test, choose a short supported action with the largest remaining uncertainty. For a full pass, lock the accepted reference order and reuse verified takes. Raise resolution only on approved shots. Report input, output, charge units and remaining authorized spend before each batch. Stop affected work if the next batch could exceed that amount.

试片选能暴露最大风险的短动作。全片沿用已确认的参考顺序并复用通过验收的候选。仅为获准镜头提高规格。每批列出输入、输出、计费单位和剩余授权金额。可能超支就暂停对应任务。

| Change / 变化 | Recheck / 核对 |
|---|---|
| Swap two roles / 互换角色 | Find every shot with either role, including mirrors. Rebuild the ordered pins and prompt. Preserve unrelated takes. / 包括镜像在内，筛出任一角色出现的镜头。重排固定引用和提示词，保留无关候选。 |
| Source replacement / 换源 | Match the cut again and compare picture, audio and subtitle offsets independently. / 重新匹配切点，分别比较画面、声音和字幕偏移。 |
| One failed pose / 单个姿态失真 | The repair example replaces [2034,2114). Review all 80 target frames against 77 returned frames before deciding whether to retime or retry. / 修复示例只替换 [2034,2114)。将 77 帧结果与目标 80 帧逐帧比较，再决定变速或重试。 |
