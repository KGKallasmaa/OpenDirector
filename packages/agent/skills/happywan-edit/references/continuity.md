# Continuity and conform / 片源与连续性检查

## Before a paid test / 付费试片前

Keep the editorial reference, source master, working input and delivery master distinct. A reference cut describes timing. Match it against the authorized master at both boundaries and each internal cut. Use motion, dialogue and visual anchors. Record uncertain matches, reordered scenes and speed changes. Stop only the affected tasks until resolved.

剪辑参考只决定剪法。分别记录参考片、可用母版、送模副本和交付版。按首尾、内部切点、动作与台词在母版定位。遇到删减、顺序或速度差异，标记不确定区间，暂缓对应任务。

Run the following on each local source. Inspect dark, bright and skin-tone frames in the intended playback space. Check corners, burned captions, letterboxing, rotation, range, primaries and transfer. Prefer a suitable clean authorized source. If SDR input is needed, verify the source transfer, linearize, tone map and convert gamut with a tested color pipeline. Compare a short preview before committing. Changing tags alone cannot convert HDR. Keep the original.

逐份检查本地片源。抽看暗部、高光和肤色，检查四角台标、硬字幕、黑边、旋转、色彩范围、原色和传递函数。优先选合适的授权干净片源。需要 SDR 时先确认传递函数，再做线性化、色调映射和色域转换。仅改标签不能转换 HDR。保留原片，先比对小样。

```sh
ffprobe -v error -show_streams -show_format -of json "$SOURCE"
```

## Map dependencies / 记录依赖

Use a read-only report from the project and receipts. Keep these fields per revision. Re-read the project before acting.

从工程和回执生成只读报告，每次执行前重新查询工程。按修订记录下列信息。

| Record / 对象 | Fields / 字段 |
|---|---|
| Shot / 分镜 | ID, source asset revision and fingerprint, source and timeline ranges with rates, anchors, actor roles, protected regions / 编号、源版本和指纹、带帧率的源与时间线区间、锚点、角色和保护区 |
| Task / 任务 | Ordered shots, working rate, handles, role-to-asset bindings, ordered prompt references, WAV provenance, model and settings / 有序镜头、工作帧率、余量、角色绑定、提示词引用顺序、原声来源、模型参数 |
| Take / 候选 | Task, operation and job IDs, fixed input snapshot, returned frames, review and adoption status / 任务、操作与作业编号、输入快照、返回帧数、验收与采用状态 |
| Master / 母版 | Parent version, chosen takes, repairs, time map, audio and subtitle policy, export fingerprint / 父版本、选用候选、修复记录、时间映射、音轨和字幕策略、导出指纹 |

- On a binding change, diff each visible role including reflections and offscreen voices. Recheck the whole shared task. Reuse an approved take only after verifying equivalent actual inputs and cut coverage. For a small change, split at a safe seam and preserve the rest.
- On a source change, rematch cuts. Rebuild affected clips and WAVs, recheck subtitle timing, pins and prompts, and precheck again. Preserve old jobs and flag dependent masters and comparisons for review.
- Group visible nodes by pass and task. Put the source, looks, WAV and candidates together. Read back the canvas and timeline separately. Keep presentation copies independent of production edits.

- 反绑时逐镜对比角色，包括镜像和画外音。复核整个共享任务。只有实际输入等价、覆盖完整且已验收，才复用候选。小改动可在安全接缝拆段，保留其余画面。
- 换源后重新匹配切点，重建受影响的片段和 WAV，复核字幕、固定引用和提示词，重新预检。保留旧作业，列出需复核的母版和对比版。
- 按轮次和任务分组，源片、设定、原声和候选并排。分别读回画布和时间线。展示副本与制作修改分开。

## Review across shots / 跨镜验收

Keep identity and rendering style separate in the shot notes. For each approved angle record the source take, exact frame or PTS, costume and allowed use. Keep original identity references. Do not recursively replace them with unchecked results. Select only supported references for the current pose.

角色身份与画风分别验收。每个认可的视角记录候选来源、准确帧号或 PTS、造型与适用范围。保留原设定，避免用未验收的结果逐轮覆盖基准。只选本镜头需要且模型支持的参考。

Choose ascending A, B and C. Compare source and take at the same event. Then compare one actor across shots for face, age, silhouette, costume, outlines, shading, gaze and color. For example, extract the same actor at three verified zero-based frame indices in one decoded video. Use a new output path. Check the actual pictures and labels.

先按动作对照原片与候选，再按人物跨镜检查脸型、年龄、比例、服装、线条、阴影、视线和颜色。下例从同一视频按三个按升序排列且已核实的零基帧号提取角色对照图。另存并核对实际画面与标注。

```sh
ffmpeg -v error -n -i "$TAKE" -vf "select='eq(n,$A)+eq(n,$B)+eq(n,$C)',scale=480:-2,tile=3x1" -frames:v 1 "$SHEET"
```

If a drawn face becomes photorealistic, use approved front and profile frames and retry just the failing interval within authorization. For a foreground leak restore the foreground locally. Record every missing or extra frame, the chosen correction and the event it preserves. Check both seams at speed and frame by frame. Recheck previous fixes, titles and protected regions against the parent master. Use pixel hashes only for unchanged lossless data.

动画脸突然变写实时，用已验收的正侧脸在授权内只重做问题区间。前景穿帮优先局部恢复。记录帧差、修正方法和保留的动作锚点。逐帧并原速检查两端接缝，对照上一版母版复查历史修复、文字和保护区域。仅对无损且应完全相同的像素做哈希比较。

## Restore tracks / 恢复轨道

Record language, stream index, channel layout, start offset, subtitle format and default flags. Preserve requested tracks once. For a straight cut, intersect each cue with the source range, subtract its in-point and add its timeline start. Apply the same time map as the picture for speed changes. Check the first and last cues, cut crossings and dialogue sync. Keep names unless asked to rewrite. Retain original styled or bitmap tracks when conversion loses formatting or requires transcription. Report missing text instead of inventing it.

登记语言、流序号、声道、起点偏移、字幕格式和默认轨。各保留一份所需轨道。直切时对每条字幕取与源区间的交集，减去源入点再加时间线起点。变速时沿用画面时间映射。核对首尾、跨切点字幕和口型。未经要求保留原称呼。转换丢样式或图形字幕需转写时保留原轨。缺失内容明确报告，不编造。
