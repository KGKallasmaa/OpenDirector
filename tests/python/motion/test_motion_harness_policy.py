from __future__ import annotations

import asyncio
import json

import pytest

from opendirector.application.motion import motion_director_agent
from opendirector.application.motion.motion_director_agent import stream_motion_director_chat
from opendirector.application.motion.motion_generation import MotionGeneration
from opendirector.application.motion.motion_harness_policy import (
    MotionAttemptRecord,
    MotionTurnBudget,
    MotionTurnPolicy,
    has_repair_progress,
)
from opendirector.infrastructure.model_configs import ModelConfigs

pytestmark = pytest.mark.cpu


def _clean_web() -> dict:
    return {
        "version": 1,
        "baseWidth": 1920,
        "baseHeight": 1080,
        "theme": {"background": "#0f172a", "accentColor": "#38bdf8", "textColor": "#f8fafc"},
        "html": (
            '<div data-clip-id="hero" data-track="text" data-name="Hero" '
            'data-start="0" data-end="5" data-enter="fade-in">Hello</div>'
        ),
        "css": ".hero { color: #f8fafc; }",
        "script": "",
        "overrides": {},
    }


def test_has_repair_progress_stage_and_error_set_rules():
    first = MotionAttemptRecord(
        round_index=1,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h1",
        error_keys=frozenset({("contract", "E1", "a"), ("contract", "E2", "b")}),
    )
    assert has_repair_progress(None, first) is True

    non_repairable = MotionAttemptRecord(
        round_index=2,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h2",
        error_keys=frozenset({("contract", "E1", "a")}),
        repairable=False,
    )
    assert has_repair_progress(first, non_repairable) is False

    same_rev = MotionAttemptRecord(
        round_index=2,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h1",
        error_keys=frozenset({("contract", "E1", "a")}),
    )
    assert has_repair_progress(first, same_rev) is False

    strictly_smaller = MotionAttemptRecord(
        round_index=2,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h2",
        error_keys=frozenset({("contract", "E1", "a")}),
    )
    assert has_repair_progress(first, strictly_smaller) is True

    replaced_same_size = MotionAttemptRecord(
        round_index=2,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h2",
        error_keys=frozenset({("contract", "E1", "a"), ("contract", "E3", "c")}),
    )
    assert has_repair_progress(first, replaced_same_size) is False

    stage_advanced = MotionAttemptRecord(
        round_index=2,
        purpose="runtime_repair",
        stage="runtime",
        rev_hash="h2",
        error_keys=frozenset({("runtime", "RUNTIME_ERROR", "ReferenceError")}),
    )
    assert has_repair_progress(first, stage_advanced) is True

    stage_regressed = MotionAttemptRecord(
        round_index=3,
        purpose="contract_repair",
        stage="contract",
        rev_hash="h3",
        error_keys=frozenset({("contract", "E1", "a")}),
    )
    assert has_repair_progress(stage_advanced, stage_regressed) is False


def test_turn_policy_circuit_breaker_budgets_and_checkpoint_preservation():
    policy = MotionTurnPolicy(
        budget=MotionTurnBudget(
            max_steps=12,
            max_contract_repairs=3,
            max_runtime_repairs=2,
            max_inspect_calls=2,
        )
    )
    w1 = _clean_web()
    policy.record_clean_runtime(w1, 5.0, "rev-clean-runtime")
    w2 = {**w1, "css": ".hero { color: #e2e8f0; }"}
    policy.record_clean_contract(w2, 5.0, "rev-unverified-contract")
    assert policy.checkpoint.clean_stage == "runtime"
    assert policy.checkpoint.clean_rev_hash == "rev-clean-runtime"

    ok1, code1 = policy.record_contract_rejection(
        candidate_hash="c1",
        diagnostics=[
            {"stage": "contract", "code": "E1", "clipId": "a"},
            {"stage": "contract", "code": "E2", "clipId": "b"},
        ],
    )
    assert ok1 is True and code1 is None

    ok2, code2 = policy.record_contract_rejection(
        candidate_hash="c2",
        diagnostics=[
            {"stage": "contract", "code": "E1", "clipId": "a"},
            {"stage": "contract", "code": "E2", "clipId": "b"},
        ],
    )
    assert ok2 is False and code2 == "motion_repair_no_progress"
    assert policy.halted_code == "motion_repair_no_progress"

    budget_policy = MotionTurnPolicy(budget=MotionTurnBudget(max_contract_repairs=2, max_inspect_calls=2))
    assert budget_policy.record_contract_rejection(
        candidate_hash="b1",
        diagnostics=[
            {"stage": "contract", "code": "E1", "field": "a"},
            {"stage": "contract", "code": "E2", "field": "b"},
            {"stage": "contract", "code": "E3", "field": "c"},
        ],
    ) == (True, None)
    assert budget_policy.record_contract_rejection(
        candidate_hash="b2",
        diagnostics=[
            {"stage": "contract", "code": "E1", "field": "a"},
            {"stage": "contract", "code": "E2", "field": "b"},
        ],
    ) == (True, None)
    assert budget_policy.record_contract_rejection(
        candidate_hash="b3",
        diagnostics=[{"stage": "contract", "code": "E1", "field": "a"}],
    ) == (False, "motion_budget_exhausted")

    assert budget_policy.can_run_inspect(cached=False) is True
    budget_policy.record_inspect_call(cached=False)
    budget_policy.record_inspect_call(cached=False)
    assert budget_policy.can_run_inspect(cached=False) is False
    assert budget_policy.can_run_inspect(cached=True) is True

    rt_policy = MotionTurnPolicy(budget=MotionTurnBudget(max_runtime_repairs=2))
    assert rt_policy.record_runtime_failure(rev_hash="r1", runtime_errors=["ReferenceError: foo is not defined"]) == (
        True,
        None,
    )
    rt_policy.record_clean_contract(w2, 5.0, "r2")
    assert rt_policy.record_runtime_failure(rev_hash="r2", runtime_errors=["ReferenceError: foo is not defined"]) == (
        False,
        "motion_repair_no_progress",
    )


def test_director_agent_halts_on_repeated_contract_rejection(tmp_path):
    class LoopingBrokenPatchChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if "tools" in payload:
                call_id = f"call-{self.calls}"
                yield {
                    "type": "assistant_message",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": call_id,
                                "type": "function",
                                "function": {
                                    "name": "patch_css",
                                    "arguments": json.dumps({"css": "[data-clip-id] { inset: 0; }"}),
                                },
                            }
                        ],
                    },
                }
            else:
                yield {"type": "delta", "text": "Stopped after repeated contract rejection."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Stopped after repeated contract rejection."},
                }

    configs = ModelConfigs(tmp_path)
    agent = configs.save("agent", "https://api.deepseek.com/v1", "deepseek-flash", "sk-ds")
    chat = LoopingBrokenPatchChat()
    svc = MotionGeneration(configs, chat)

    async def _run():
        return [
            ev
            async for ev in stream_motion_director_chat(
                svc,
                messages=[{"role": "user", "content": "Adjust CSS"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=_clean_web(),
                language="en-US",
            )
        ]

    events = asyncio.run(_run())
    tool_ends = [ev for ev in events if ev["type"] == "tool_end" and ev["name"] == "patch_css"]
    assert len(tool_ends) == 2
    assert all(ev["status"] == "failed" for ev in tool_ends)
    assert not any(ev["type"] == "web_update" for ev in events)
    done = next(ev for ev in events if ev["type"] == "done")
    assert done["haltCode"] == "motion_repair_no_progress"
    assert done["budget"]["contractRepairs"] == 2
    assert done["checkpoint"]["hasCleanState"] is True


def test_director_agent_runtime_circuit_breaker_rolls_back_to_clean_checkpoint(tmp_path, monkeypatch):
    def _fake_inspect(**kwargs):
        return {
            "ok": True,
            "mode": "overview",
            "frames": [{"time": 1.0}],
            "runtimeErrors": ["TypeError: cannot read properties of undefined"],
        }

    monkeypatch.setattr(motion_director_agent, "inspect_web_motion_frames", _fake_inspect)

    class RuntimeLoopChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if "tools" not in payload:
                yield {"type": "delta", "text": "Rolled back after runtime errors."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Rolled back after runtime errors."},
                }
                return

            if self.calls == 1:
                tc = {
                    "id": "c1",
                    "type": "function",
                    "function": {
                        "name": "patch_script",
                        "arguments": json.dumps({"script": "const a = ctx.t;"}),
                    },
                }
            elif self.calls == 2:
                tc = {
                    "id": "c2",
                    "type": "function",
                    "function": {
                        "name": "inspect_frames",
                        "arguments": json.dumps({"includeImage": False}),
                    },
                }
            elif self.calls == 3:
                tc = {
                    "id": "c3",
                    "type": "function",
                    "function": {
                        "name": "patch_script",
                        "arguments": json.dumps({"script": "const b = ctx.t;"}),
                    },
                }
            else:
                tc = {
                    "id": "c4",
                    "type": "function",
                    "function": {
                        "name": "inspect_frames",
                        "arguments": json.dumps({"includeImage": False}),
                    },
                }
            yield {
                "type": "assistant_message",
                "message": {"role": "assistant", "content": "", "tool_calls": [tc]},
            }

    configs = ModelConfigs(tmp_path)
    agent = configs.save("agent", "https://api.deepseek.com/v1", "deepseek-flash", "sk-ds")
    svc = MotionGeneration(configs, RuntimeLoopChat())
    initial = _clean_web()

    async def _run():
        return [
            ev
            async for ev in stream_motion_director_chat(
                svc,
                messages=[{"role": "user", "content": "Add frame script"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=initial,
                language="en-US",
            )
        ]

    events = asyncio.run(_run())
    web_updates = [ev for ev in events if ev["type"] == "web_update"]
    assert len(web_updates) >= 2
    assert web_updates[-1]["web"]["script"] == ""
    done = next(ev for ev in events if ev["type"] == "done")
    assert done["haltCode"] == "motion_repair_no_progress"
    assert done["budget"]["runtimeRepairs"] == 2


def test_empty_document_unverified_script_is_not_promoted_to_checkpoint():
    policy = MotionTurnPolicy()
    scripted = {**_clean_web(), "script": "const broken = missingRef.value;"}
    policy.record_clean_contract(scripted, 5.0, "rev-scripted")
    assert policy.checkpoint.clean_web is None
    assert policy.checkpoint.clean_stage is None

    no_script = _clean_web()
    policy.record_clean_contract(no_script, 5.0, "rev-noscript")
    assert policy.checkpoint.clean_web is not None
    assert policy.checkpoint.clean_stage == "contract"
    assert policy.checkpoint.clean_rev_hash == "rev-noscript"

    policy.record_clean_runtime(scripted, 5.0, "rev-verified-runtime")
    assert policy.checkpoint.clean_stage == "runtime"
    assert policy.checkpoint.clean_rev_hash == "rev-verified-runtime"


def test_multi_tool_batch_short_circuits_after_policy_halt(tmp_path):
    class MultiCallHaltChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if "tools" not in payload:
                yield {"type": "delta", "text": "Halted cleanly."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Halted cleanly."},
                }
                return

            if self.calls == 1:
                tool_calls = [
                    {
                        "id": "b1",
                        "type": "function",
                        "function": {
                            "name": "patch_css",
                            "arguments": json.dumps({"css": "[data-clip-id] { inset: 0; }"}),
                        },
                    }
                ]
            else:
                tool_calls = [
                    {
                        "id": "b2",
                        "type": "function",
                        "function": {
                            "name": "patch_css",
                            "arguments": json.dumps({"css": "[data-clip-id] { inset: 0; }"}),
                        },
                    },
                    {
                        "id": "b3",
                        "type": "function",
                        "function": {
                            "name": "patch_css",
                            "arguments": json.dumps({"css": ".hero { color: #22c55e; }"}),
                        },
                    },
                ]
            yield {
                "type": "assistant_message",
                "message": {"role": "assistant", "content": "", "tool_calls": tool_calls},
            }

    configs = ModelConfigs(tmp_path)
    agent = configs.save("agent", "https://api.deepseek.com/v1", "deepseek-flash", "sk-ds")
    svc = MotionGeneration(configs, MultiCallHaltChat())

    async def _run():
        return [
            ev
            async for ev in stream_motion_director_chat(
                svc,
                messages=[{"role": "user", "content": "Update CSS"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=_clean_web(),
                language="en-US",
            )
        ]

    events = asyncio.run(_run())
    assert not any(ev["type"] == "web_update" for ev in events)
    b3_end = next(ev for ev in events if ev["type"] == "tool_end" and ev["id"] == "b3")
    assert b3_end["status"] == "failed"
    assert '"skipped": true' in b3_end["result"]
    done = next(ev for ev in events if ev["type"] == "done")
    assert done["haltCode"] == "motion_repair_no_progress"


def test_director_agent_rolls_back_when_runtime_failure_halts_on_contract_regression(tmp_path, monkeypatch):
    def _fake_inspect(**kwargs):
        return {
            "ok": True,
            "mode": "overview",
            "frames": [{"time": 1.0}],
            "runtimeErrors": ["ReferenceError: badVar is not defined"],
        }

    monkeypatch.setattr(motion_director_agent, "inspect_web_motion_frames", _fake_inspect)

    class RuntimeThenContractRegressionChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if "tools" not in payload:
                yield {"type": "delta", "text": "Rolled back after stage regression."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Rolled back after stage regression."},
                }
                return

            if self.calls == 1:
                tc = {
                    "id": "r1",
                    "type": "function",
                    "function": {
                        "name": "patch_script",
                        "arguments": json.dumps({"script": "const v = ctx.t;"}),
                    },
                }
            elif self.calls == 2:
                tc = {
                    "id": "r2",
                    "type": "function",
                    "function": {
                        "name": "inspect_frames",
                        "arguments": json.dumps({"includeImage": False}),
                    },
                }
            else:
                tc = {
                    "id": "r3",
                    "type": "function",
                    "function": {
                        "name": "patch_css",
                        "arguments": json.dumps({"css": "[data-clip-id] { inset: 0; }"}),
                    },
                }
            yield {
                "type": "assistant_message",
                "message": {"role": "assistant", "content": "", "tool_calls": [tc]},
            }

    configs = ModelConfigs(tmp_path)
    agent = configs.save("agent", "https://api.deepseek.com/v1", "deepseek-flash", "sk-ds")
    svc = MotionGeneration(configs, RuntimeThenContractRegressionChat())

    async def _run():
        return [
            ev
            async for ev in stream_motion_director_chat(
                svc,
                messages=[{"role": "user", "content": "Add animation script"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=_clean_web(),
                language="en-US",
            )
        ]

    events = asyncio.run(_run())
    web_updates = [ev for ev in events if ev["type"] == "web_update"]
    assert len(web_updates) == 2
    assert web_updates[0]["web"]["script"] == "const v = ctx.t;"
    assert web_updates[-1]["web"]["script"] == ""
    done = next(ev for ev in events if ev["type"] == "done")
    assert done["haltCode"] == "motion_repair_no_progress"
    assert done["budget"]["runtimeRepairs"] == 1
    assert done["budget"]["contractRepairs"] == 1


def test_legacy_dirty_and_unverified_scripted_initial_docs_are_not_marked_clean(tmp_path, monkeypatch):
    configs = ModelConfigs(tmp_path)
    agent = configs.save("agent", "https://api.deepseek.com/v1", "deepseek-flash", "sk-ds")

    class NoOpTextChat:
        async def stream(self, config, payload):
            yield {"type": "delta", "text": "Reviewed scene."}
            yield {
                "type": "assistant_message",
                "message": {"role": "assistant", "content": "Reviewed scene."},
            }

    legacy_dirty = {
        **_clean_web(),
        "css": "[data-clip-id] { inset: 0; }",
        "script": "const x = ctx.t;",
    }
    svc_dirty = MotionGeneration(configs, NoOpTextChat())
    events_dirty = asyncio.run(
        _collect_events(
            stream_motion_director_chat(
                svc_dirty,
                messages=[{"role": "user", "content": "Inspect"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=legacy_dirty,
                language="en-US",
            )
        )
    )
    done_dirty = next(ev for ev in events_dirty if ev["type"] == "done")
    assert done_dirty["checkpoint"]["hasCleanState"] is False
    assert done_dirty["checkpoint"]["cleanStage"] is None
    assert done_dirty["checkpoint"]["hasInitialSnapshot"] is True

    def _fake_inspect(**kwargs):
        return {
            "ok": True,
            "mode": "overview",
            "frames": [{"time": 1.0}],
            "runtimeErrors": ["ReferenceError: missingRef is not defined"],
        }

    monkeypatch.setattr(motion_director_agent, "inspect_web_motion_frames", _fake_inspect)
    synth_prompts: list[str] = []

    class ScriptedInitialHaltChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if "tools" not in payload:
                synth_prompts.append(str(payload["messages"][-1]["content"]))
                yield {"type": "delta", "text": "Restored unverified starting doc."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Restored unverified starting doc."},
                }
                return

            if self.calls == 1:
                tc = {
                    "id": "s1",
                    "type": "function",
                    "function": {
                        "name": "patch_css",
                        "arguments": json.dumps({"css": ".hero { color: #38bdf8; }"}),
                    },
                }
            elif self.calls == 2:
                tc = {
                    "id": "s2",
                    "type": "function",
                    "function": {
                        "name": "inspect_frames",
                        "arguments": json.dumps({"includeImage": False}),
                    },
                }
            else:
                tc = {
                    "id": "s3",
                    "type": "function",
                    "function": {
                        "name": "patch_css",
                        "arguments": json.dumps({"css": "[data-clip-id] { inset: 0; }"}),
                    },
                }
            yield {
                "type": "assistant_message",
                "message": {"role": "assistant", "content": "", "tool_calls": [tc]},
            }

    scripted_initial = {**_clean_web(), "script": "const x = missingRef.value;"}
    svc_scripted = MotionGeneration(configs, ScriptedInitialHaltChat())
    events_scripted = asyncio.run(
        _collect_events(
            stream_motion_director_chat(
                svc_scripted,
                messages=[{"role": "user", "content": "Tweak color"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=scripted_initial,
                language="en-US",
            )
        )
    )
    done_scripted = next(ev for ev in events_scripted if ev["type"] == "done")
    assert done_scripted["checkpoint"]["hasCleanState"] is False
    assert done_scripted["checkpoint"]["cleanStage"] is None
    assert done_scripted["checkpoint"]["hasInitialSnapshot"] is True
    assert done_scripted["haltCode"] == "motion_repair_no_progress"
    web_updates = [ev for ev in events_scripted if ev["type"] == "web_update"]
    assert web_updates[-1]["web"]["css"] == scripted_initial["css"]
    assert synth_prompts
    assert "unverified starting document" in synth_prompts[0]
    assert "verified clean composition" not in synth_prompts[0]

    class CleanEditChat:
        def __init__(self):
            self.calls = 0

        async def stream(self, config, payload):
            self.calls += 1
            if self.calls == 1:
                yield {
                    "type": "assistant_message",
                    "message": {
                        "role": "assistant",
                        "content": "",
                        "tool_calls": [
                            {
                                "id": "e1",
                                "type": "function",
                                "function": {
                                    "name": "patch_css",
                                    "arguments": json.dumps({"css": ".hero { color: #22c55e; }"}),
                                },
                            }
                        ],
                    },
                }
            else:
                yield {"type": "delta", "text": "Updated hero color."}
                yield {
                    "type": "assistant_message",
                    "message": {"role": "assistant", "content": "Updated hero color."},
                }

    initial_clean = _clean_web()
    initial_rev = motion_director_agent._hash_web_rev(initial_clean, 5.0)
    events_clean = asyncio.run(
        _collect_events(
            stream_motion_director_chat(
                MotionGeneration(configs, CleanEditChat()),
                messages=[{"role": "user", "content": "Green hero"}],
                model_id=agent["id"],
                duration=5.0,
                current_web=initial_clean,
                language="en-US",
            )
        )
    )
    done_clean = next(ev for ev in events_clean if ev["type"] == "done")
    assert done_clean["checkpoint"]["hasCleanState"] is True
    assert done_clean["checkpoint"]["cleanStage"] == "contract"
    assert done_clean["checkpoint"]["cleanRevHash"] != initial_rev


async def _collect_events(stream):
    return [ev async for ev in stream]
