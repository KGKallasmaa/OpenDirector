"""Reproducible timing for draft saves over long conversation histories.

Run against synthetic data so the numbers are comparable between revisions:

    python scripts/bench_conversation_storage.py --messages 2000 --draft-saves 30
    python scripts/bench_conversation_storage.py --messages 200 --conversations 20 --draft-saves 30
    python scripts/bench_conversation_storage.py --messages 200 --patch-blocks 2000 --draft-saves 30

Each save opens a fresh store, reads the active conversation, changes the draft
and writes it back. ``--conversations`` seeds several histories, and
``--patch-blocks`` appends rotating message updates to the active stream so the
fold cost is exercised. ``--json`` prints one machine-readable object. The
synthetic project is created in a temporary directory and removed afterwards.
"""

import argparse
import json
import math
import shutil
import statistics
import sys
import tempfile
import time
from pathlib import Path
from uuid import uuid4

SOURCE = Path(__file__).resolve().parents[1]
sys.path[:0] = [str(SOURCE / "packages/core/src"), str(SOURCE / "apps/api/src")]

from opendirector.agent.conversations import ConversationIndex  # noqa: E402

DEFAULTS = {
    "draft": "",
    "draftContent": None,
    "assets": [],
    "runtime": "default",
    "runtimeModel": None,
    "harnessModels": {},
    "thinking": "auto",
    "builtinModelThinking": {},
    "modelSelections": {},
    "skills": [],
}


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--messages", type=int, default=2000)
    parser.add_argument("--conversations", type=int, default=1)
    parser.add_argument("--patch-blocks", type=int, default=0)
    parser.add_argument("--draft-saves", type=int, default=30)
    parser.add_argument("--json", action="store_true")
    args = parser.parse_args()
    text = "x" * 200
    root = Path(tempfile.mkdtemp(prefix="opendirector-conversation-bench-"))
    try:
        project_id = uuid4()
        store = ConversationIndex(root, project_id, DEFAULTS)
        conversations = max(1, args.conversations)
        active_messages = None
        for index in range(conversations):
            cid = store.active if index == 0 else str(uuid4())
            messages = [
                {
                    "id": str(uuid4()),
                    "role": "user" if position % 2 == 0 else "assistant",
                    "text": f"{position}:{text}",
                    "status": "complete",
                }
                for position in range(args.messages)
            ]
            store.save({"conversationId": cid, "messages": messages}, activate=True)
            active_messages = messages
        cid = store.active
        if args.patch_blocks and active_messages:
            with store._stream_path(cid).open("ab") as stream:
                for step in range(args.patch_blocks):
                    target = active_messages[step % len(active_messages)]
                    updated = {**target, "text": f"{target['text']}:{step}"}
                    block = {"v": 1, "type": "patch",
                             "updates": [{"id": target["id"], "message": updated}]}
                    stream.write((json.dumps(block) + "\n").encode("utf-8"))
        timings = []
        for step in range(args.draft_saves):
            started = time.perf_counter()
            current = ConversationIndex(root, project_id, DEFAULTS)
            value = current.get(cid)
            value["draft"] = f"draft-{step}"
            current.save(value)
            timings.append((time.perf_counter() - started) * 1000)
        ordered = sorted(timings)
        result = {
            "messages": args.messages,
            "conversations": conversations,
            "patch_blocks": args.patch_blocks,
            "draft_saves": args.draft_saves,
            "median_ms": round(statistics.median(timings), 3),
            "p95_ms": round(ordered[max(0, math.ceil(len(ordered) * 0.95) - 1)], 3),
            "max_ms": round(max(timings), 3),
        }
        if args.json:
            print(json.dumps(result))
        else:
            for key, value in result.items():
                print(f"{key}: {value}")
    finally:
        shutil.rmtree(root, ignore_errors=True)


if __name__ == "__main__":
    main()
