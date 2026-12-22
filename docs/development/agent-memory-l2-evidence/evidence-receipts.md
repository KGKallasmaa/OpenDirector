# PR #1108 evidence receipts

Code head recorded: `f63992cc48a4749719a042a2e0f844094c0f9fc4`.

## Multi-client draft isolation and restart

- Video: [`two-client-draft-restart.webm`](two-client-draft-restart.webm) (side-by-side, 2400x800 WebM, 33.36 s).
- Machine-readable run receipt: [`two-client-draft-restart.json`](two-client-draft-restart.json).
- Environment: isolated `tests/browser/creation_server.py --assistant-fixture --root /tmp/opendirector-creation-1108-evidence` on API port 8043, worktree Vite dev server on port 5203 (`OPENDIRECTOR_API_URL=http://127.0.0.1:8043`), Chromium via `/usr/bin/google-chrome`.
- Clients: two separate browser profiles (separate `localStorage` client partitions and separate tab sessions) opened the same project and the same conversation `fa8c90fd-0277-5c2a-ba3d-44340bedfa68`.
- Sequence in the video:
  1. Client A (partition `6af5de06-0ec6-4eeb-bc46-8e4067894c09`, session `ce900b04-f8a0-45eb-acf2-1acd6a65d1d8`) types `Client A draft: keep the blue harbor shots — A only`; backend acknowledges it and writes `drafts/<conversation>/6af5de06-...json`.
  2. Client B (partition `11959045-d9cb-4256-87aa-deccd91e3b26`, session `30d2a56b-c012-4328-98e5-0a51e8d13bff`) reloads and its composer is empty; the API returns `draft: ""` for Client B, so Client A's draft is not inherited.
  3. Client B takes the single editor lease via “在此编辑” (OpenDirector serializes edit ownership; the client partition stays Client B's) and types `Client B draft: try the sunset ending — B only`. Both partition files now exist on disk and retain their own drafts.
  4. The API server process is stopped and restarted against the same data root while Vite stays up.
  5. Both browsers reload. After taking edit ownership as needed, Client A restores its draft and Client B restores its draft; `GET /assistant` with each client's headers returns its own draft, and the on-disk draft files are byte-identical before the restart and after reload/render. Neither draft overwrote the other.

## Benchmark raw JSON

- Raw runs: [`benchmark-raw.json`](benchmark-raw.json).
- Script: `scripts/bench_conversation_storage.py` using the repository `.venv/bin/python`.
- Exact SHAs: head `f63992cc48a4749719a042a2e0f844094c0f9fc4`; current-main base `dfceaf6e6dbaed0062f471e22155d38b0349bdc4`; earlier follow-up base `c50ef11d8385da4698500835ead6ea8427d07e5d`.
- Each object in `benchmark-raw.json` is the raw JSON stdout from one run. The PR body tables are the median of the three/five per-run medians and the median of the per-run p95 values from this file.
- No universal speedup is claimed: the single-long-conversation workload was slower than the earlier `c50ef11d` base in all three paired runs in this rerun (35.346 vs 31.788 ms median-of-medians, p95 50.083 vs 45.898 ms), while each of the five 2,000-message draft-save runs was lower than its paired current-main base.
