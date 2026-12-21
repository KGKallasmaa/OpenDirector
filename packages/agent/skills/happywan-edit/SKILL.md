---
name: happywan-edit
description: "Edit existing footage in OpenDirector with HappyWan Edit. Use for HappyWan 原视频编辑、换人、局部替换、遮挡修复、分镜预算、原声保留和逐帧回套, including source replacement, shot matching, continuity repair, subtitle conform, 换源、跨镜一致性与字幕回套. Excludes generation from scratch, extension and unrelated H3 workflows."
---

# HappyWan Edit

For Chinese requests follow [中文工作流](SKILL.zh.md). For prompts, failure cases and CLI examples see [field guide](references/guide.md). For source changes, recurring characters or delivery, follow [continuity and conform](references/continuity.md) before spending.

## Decide the smallest edit

- Identify the project, canvas, source asset/version, intended master and requested deliverable. Review the current state and any newer external export. A plan, draft, paid run, adoption, timeline replacement and publication are distinct scopes. Stop at the requested one. Reuse existing authorization within its limits.
- Use Edit for changes to a performance already present. For exact type, logos, dates, audio or foreground restoration, prefer local tracked compositing or remuxing. For extension or a new performance, route separately. Verify the installed model supports Edit before offering execution.
- Inspect actual frames and audio. Keep one row per cut with source and timeline half-open frame ranges, rational rate, visible actors and reference order, protected elements, contact/occlusion frames, audio policy and disposition (keep, local or edit). Map variable-rate sources by timestamps before using frame arithmetic. Keep untouched ranges explicit.

## Show who replaces whom

When creating or updating a character replacement canvas, including a setup-only request, create one visible comparison group per distinct source → target pair. Reuse an exact match on repeat edits. For a plan or prompt alone, describe the pairs without changing the project.

- Place the groups together near the source video. Title each “Source name → Target name”. Use a stable visual description for an unnamed person. Put two labeled image nodes side by side, a clear source frame with its time or frame number on the left and the actual target design on the right. Reuse the target asset. Keep comparison nodes out of generation inputs.
- Before reporting setup complete or submitting, read back the visible groups and both asset bindings. For each segment, match every replacement to its local image order, pinned asset and prompt reference. A title, connection or passing precheck alone cannot establish the mapping. If a person is ambiguous, flag the affected pair and leave those segments unsubmitted.

## Bind synchronized audio

For footage with sound, default to a separate synchronized WAV per edit segment, including tests and canvas-only bindings. Match the actual input after trimming or retiming. Pin its visible audio node after the images and name `@音频1` as the sole sound reference in the prompt. Embedded audio and `generateAudio` do not create this reference. Omit it for silent footage or when the user opts out. If required audio is unavailable, flag the gap before submission.

## Prepare and execute

1. Pin the source clip and ordered appearance references. Separate source actor from target identity. Specify entry, exit, screen/reflection and foreground ownership. Remove absent reference mentions. Save alternate bindings as independent candidates when requested.
2. Test the shortest supported representative action within budget. Compare one variable at a time. Estimate both billable input and output where applicable, including handles, rounding and retries. Report unknown charges. Use the [offline checker](references/guide.md) for contiguous frame plans.
3. When authorized, create visible editable nodes. Read back ordered references and revisions. Verify each required audio asset against its segment, including timing and prompt numbering, even if precheck passes. Run precheck, compare operation, model, inputs and estimate. Submit with current versions and a stable operation ID only within approved scope. Record the receipt, follow its wait instruction and reconcile uncertain submissions before retry. Never edit project storage directly.
4. Compare matched source/result frames around cuts, lips, occlusions and identity transitions. Correct local defects locally. For identity drift isolate the failing shot. Track actual output length, reconcile to the planned cut without moving neighboring clips and preserve the requested sound exactly once. For exact original sound, mute generated audio and restore the master track at the original timing.
5. Export separately. Verify the decoded master, timestamps, sound and protected spans. Report candidate vs adopted vs exported, costs vs estimates, limitations, paths and previews. Do not infer approval from successful decoding.
