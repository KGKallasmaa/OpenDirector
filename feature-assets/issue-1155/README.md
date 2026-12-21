# Issue #1155 timeline_text_archive evidence

Issue: https://github.com/ThinkFlowLab/OpenDirector/issues/1155

Tested source commit: `ac1cda61` (`ac1cda616ba88d19666d3b77a9c6f88e67462892`). These are independent-tester reports from that head; the evidence-only commit adds only `feature-assets/issue-1155/` and leaves product and test files unchanged.

The reports are fixture-only captures from isolated temporary API/Vite servers (synthetic projects, cue text and media; no external model calls or provider credentials). Internal workspace paths, temporary filesystem paths and terminated local Vite WebSocket tokens were redacted in the reports; commandIds, event counts, receipt/history/change facts and navigation fields are unchanged.

## Reports

| Report | Run | `editor.save` commandId | Receipt | History / change events | Revision | Overlays | Navigation cause | Unexpected navigations | Main-frame navigations (all / document / same-document) | Vite events |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| [report-shard-4-4.json](report-shard-4-4.json) | extended shard 4/4 | `54727048-e52c-4014-b112-3a3837602d3c` | `applied` | 1 / 1 | 3 -> 4 | 2000 | `unknown` | 0 | 7 / 5 / 2 | 15 |
| [report-targeted.json](report-targeted.json) | targeted scenario | `380c5833-f321-405e-aab6-357a24d4d858` | `applied` | 1 / 1 | 3 -> 4 | 2000 | `unknown` | 0 | 7 / 5 / 2 | 15 |

Both runs also record `navigationCause: "unknown"` at the save diagnostic, no crashes or page errors, and the expected test navigations separate from the app's same-document route canonicalization.

## Commands and results

- `node --test-name-pattern='^timeline_text_archive$' tests/browser/timeline/timeline_text_editing.mjs` -> pass 1/1 in 59.5s on `ac1cda61`.
- `node scripts/run-browser-suite.mjs --lane extended --shard 4/4` -> `12/12 browser workflows passed in 225.9s`, including `PASS timeline_text_archive (57.3s)` on `ac1cda61`.
- `npm run check:browser-manifest` -> `Browser manifest OK: 135 entries, gate=50 extended=50 extendedFixture=13 extendedHttpFixture=3 production=22 perf=2 manual=7 helper=11`.

## Diagnostics finding

The hosted Nightly destroyed-execution-context trigger was not reproduced in these local runs; the navigation cause remains explicitly `unknown` with the full navigation, console, Vite WebSocket/log, and command/receipt diagnostics preserved in each JSON report. Both runs verify the 2,000-cue document was saved exactly once: one `applied` receipt, one applied history operation, one matching change event, revision `3 -> 4`, and 2000 overlays.
