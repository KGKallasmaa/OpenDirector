from __future__ import annotations

import copy
import re
from dataclasses import dataclass, field
from typing import Any

STAGE_ORDER: dict[str, int] = {
    "parse": 0,
    "contract": 1,
    "runtime": 2,
    "visual": 3,
}


@dataclass(frozen=True, slots=True)
class MotionTurnBudget:
    max_steps: int = 12
    max_contract_repairs: int = 3
    max_runtime_repairs: int = 2
    max_inspect_calls: int = 4


@dataclass(frozen=True, slots=True)
class MotionAttemptRecord:
    round_index: int
    purpose: str
    stage: str
    rev_hash: str
    error_keys: frozenset[tuple[str, str, str]]
    repairable: bool = True


def has_repair_progress(
    previous: MotionAttemptRecord | None,
    current: MotionAttemptRecord,
) -> bool:
    if not current.repairable:
        return False
    if previous is None:
        return True
    prev_rank = STAGE_ORDER.get(previous.stage, 0)
    curr_rank = STAGE_ORDER.get(current.stage, 0)
    if curr_rank > prev_rank:
        return True
    if curr_rank < prev_rank:
        return False
    if current.rev_hash and current.rev_hash == previous.rev_hash:
        return False
    resolved = previous.error_keys - current.error_keys
    return bool(resolved) and len(current.error_keys) < len(previous.error_keys)


def _diagnostic_keys(diagnostics: list[dict[str, Any]] | tuple[dict[str, Any], ...]) -> frozenset[tuple[str, str, str]]:
    keys: set[tuple[str, str, str]] = set()
    for item in diagnostics:
        if not isinstance(item, dict):
            continue
        stage = str(item.get("stage") or "contract")
        code = str(item.get("code") or "UNKNOWN")
        target = str(item.get("clipId") or item.get("field") or "")
        keys.add((stage, code, target))
    return frozenset(keys or {("contract", "UNKNOWN", "")})


def _runtime_error_keys(runtime_errors: list[Any] | tuple[Any, ...]) -> frozenset[tuple[str, str, str]]:
    keys: set[tuple[str, str, str]] = set()
    for item in runtime_errors:
        normalized = re.sub(r"\s+", " ", str(item or "").strip())[:120]
        if normalized:
            keys.add(("runtime", "RUNTIME_ERROR", normalized))
    return frozenset(keys or {("runtime", "RUNTIME_ERROR", "")})


@dataclass(slots=True)
class MotionTurnCheckpoint:
    clean_web: dict[str, Any] | None = None
    clean_duration: float | None = None
    clean_rev_hash: str | None = None
    clean_stage: str | None = None
    initial_web: dict[str, Any] | None = None
    initial_duration: float | None = None
    initial_rev_hash: str | None = None
    last_diagnostics: tuple[dict[str, Any], ...] = ()

    def record_initial(
        self,
        web: dict[str, Any],
        duration: float,
        rev_hash: str,
    ) -> None:
        self.initial_web = copy.deepcopy(web)
        self.initial_duration = float(duration)
        self.initial_rev_hash = str(rev_hash)

    def record_clean(
        self,
        web: dict[str, Any],
        duration: float,
        rev_hash: str,
        *,
        stage: str,
    ) -> None:
        self.clean_web = copy.deepcopy(web)
        self.clean_duration = float(duration)
        self.clean_rev_hash = str(rev_hash)
        self.clean_stage = stage
        self.last_diagnostics = ()

    def rollback_target(self, current_rev_hash: str) -> tuple[dict[str, Any], float, bool] | None:
        if self.clean_web is not None and self.clean_rev_hash != current_rev_hash:
            return copy.deepcopy(self.clean_web), float(self.clean_duration or 0.0), True
        if self.initial_web is not None and self.initial_rev_hash != current_rev_hash:
            return copy.deepcopy(self.initial_web), float(self.initial_duration or 0.0), False
        return None

    def summary(self) -> dict[str, Any]:
        return {
            "hasCleanState": self.clean_web is not None,
            "cleanStage": self.clean_stage,
            "cleanRevHash": self.clean_rev_hash,
            "hasInitialSnapshot": self.initial_web is not None,
            "lastDiagnosticCount": len(self.last_diagnostics),
        }


@dataclass(slots=True)
class MotionTurnPolicy:
    budget: MotionTurnBudget = field(default_factory=MotionTurnBudget)
    checkpoint: MotionTurnCheckpoint = field(default_factory=MotionTurnCheckpoint)
    contract_repairs: int = 0
    runtime_repairs: int = 0
    inspect_calls: int = 0
    last_failure: MotionAttemptRecord | None = None
    halted_code: str | None = None
    has_unresolved_runtime_failure: bool = False
    last_runtime_error: str | None = None
    attempts: list[MotionAttemptRecord] = field(default_factory=list)

    def record_contract_rejection(
        self,
        *,
        candidate_hash: str,
        diagnostics: list[dict[str, Any]],
        purpose: str = "contract_repair",
        repairable: bool = True,
    ) -> tuple[bool, str | None]:
        self.contract_repairs += 1
        self.checkpoint.last_diagnostics = tuple(copy.deepcopy(diagnostics))
        record = MotionAttemptRecord(
            round_index=len(self.attempts) + 1,
            purpose=purpose,
            stage="contract",
            rev_hash=candidate_hash,
            error_keys=_diagnostic_keys(diagnostics),
            repairable=repairable,
        )
        previous = self.last_failure
        self.attempts.append(record)
        self.last_failure = record
        if not repairable:
            self.halted_code = "motion_contract_violation"
            return False, self.halted_code
        if previous is not None and not has_repair_progress(previous, record):
            self.halted_code = "motion_repair_no_progress"
            return False, self.halted_code
        if self.contract_repairs > self.budget.max_contract_repairs:
            self.halted_code = "motion_budget_exhausted"
            return False, self.halted_code
        return True, None

    def record_runtime_failure(
        self,
        *,
        rev_hash: str,
        runtime_errors: list[Any],
        purpose: str = "runtime_repair",
    ) -> tuple[bool, str | None]:
        self.runtime_repairs += 1
        self.has_unresolved_runtime_failure = True
        self.last_runtime_error = str(runtime_errors[0])[:220] if runtime_errors else None
        self.checkpoint.last_diagnostics = tuple(
            {
                "code": "MOTION_RUNTIME_ERROR",
                "severity": "error",
                "stage": "runtime",
                "message": str(err)[:240],
            }
            for err in runtime_errors[:8]
        )
        record = MotionAttemptRecord(
            round_index=len(self.attempts) + 1,
            purpose=purpose,
            stage="runtime",
            rev_hash=rev_hash,
            error_keys=_runtime_error_keys(runtime_errors),
            repairable=True,
        )
        previous = self.last_failure
        self.attempts.append(record)
        self.last_failure = record
        if previous is not None and not has_repair_progress(previous, record):
            self.halted_code = "motion_repair_no_progress"
            return False, self.halted_code
        if self.runtime_repairs > self.budget.max_runtime_repairs:
            self.halted_code = "motion_budget_exhausted"
            return False, self.halted_code
        return True, None

    def can_run_inspect(self, *, cached: bool) -> bool:
        if cached:
            return True
        return self.inspect_calls < self.budget.max_inspect_calls

    def record_inspect_call(self, *, cached: bool) -> None:
        if not cached:
            self.inspect_calls += 1

    def record_clean_contract(self, web: dict[str, Any], duration: float, rev_hash: str) -> None:
        if self.last_failure is not None and self.last_failure.stage == "contract":
            self.last_failure = None
            self.checkpoint.last_diagnostics = ()
        has_script = bool(str(web.get("script") or "").strip())
        if (
            not has_script
            and self.last_failure is None
            and (self.checkpoint.clean_web is None or self.checkpoint.clean_stage == "contract")
        ):
            self.checkpoint.record_clean(web, duration, rev_hash, stage="contract")

    def record_clean_runtime(self, web: dict[str, Any], duration: float, rev_hash: str) -> None:
        self.last_failure = None
        self.has_unresolved_runtime_failure = False
        self.last_runtime_error = None
        self.checkpoint.record_clean(web, duration, rev_hash, stage="runtime")

    def budget_snapshot(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "maxSteps": self.budget.max_steps,
            "contractRepairs": self.contract_repairs,
            "maxContractRepairs": self.budget.max_contract_repairs,
            "runtimeRepairs": self.runtime_repairs,
            "maxRuntimeRepairs": self.budget.max_runtime_repairs,
            "inspectCalls": self.inspect_calls,
            "maxInspectCalls": self.budget.max_inspect_calls,
        }
        if self.halted_code:
            payload["haltedCode"] = self.halted_code
        return payload
