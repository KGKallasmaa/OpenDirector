from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Literal

DiagnosticSeverity = Literal["error", "warning"]
DiagnosticStage = Literal["parse", "contract", "runtime", "visual"]


@dataclass(frozen=True, slots=True)
class MotionDiagnostic:
    code: str
    severity: DiagnosticSeverity
    stage: DiagnosticStage
    message: str
    repair_hint: str
    clip_id: str | None = None
    field: str | None = None
    repairable: bool = True

    def key(self) -> tuple[str, str, str]:
        return (self.stage, self.code, self.clip_id or self.field or "")

    def to_dict(self) -> dict[str, Any]:
        payload: dict[str, Any] = {
            "code": self.code,
            "severity": self.severity,
            "stage": self.stage,
            "message": self.message,
            "repairHint": self.repair_hint,
            "repairable": self.repairable,
        }
        if self.clip_id:
            payload["clipId"] = self.clip_id
        if self.field:
            payload["field"] = self.field
        return payload


@dataclass(frozen=True, slots=True)
class MotionContractReport:
    diagnostics: tuple[MotionDiagnostic, ...] = ()

    @property
    def errors(self) -> tuple[MotionDiagnostic, ...]:
        return tuple(d for d in self.diagnostics if d.severity == "error")

    @property
    def warnings(self) -> tuple[MotionDiagnostic, ...]:
        return tuple(d for d in self.diagnostics if d.severity == "warning")

    @property
    def ok(self) -> bool:
        return not self.errors

    def error_keys(self) -> frozenset[tuple[str, str, str]]:
        return frozenset(d.key() for d in self.errors)

    def error_codes(self) -> list[str]:
        return list(dict.fromkeys(d.code for d in self.errors))

    def warning_messages(self) -> list[str]:
        return [d.message for d in self.warnings]

    def all_messages(self) -> list[str]:
        return [d.message for d in self.diagnostics]

    def should_reject_incremental(self, previous: MotionContractReport | None) -> bool:
        if self.ok:
            return False
        if previous is None or previous.ok:
            return True
        prev_keys = previous.error_keys()
        curr_keys = self.error_keys()
        introduced = curr_keys - prev_keys
        if introduced:
            return True
        return len(curr_keys) >= len(prev_keys)

    def to_rejection_payload(self) -> dict[str, Any]:
        codes = self.error_codes()
        first = self.errors[0]
        payload: dict[str, Any] = {
            "ok": False,
            "errorCode": "motion_contract_violation",
            "errorReason": "motion_contract_violation",
            "errorArgs": {"codes": ", ".join(codes[:4])},
            "error": first.message,
            "repairable": all(d.repairable for d in self.errors),
            "diagnostics": [d.to_dict() for d in self.errors],
        }
        warnings = self.warning_messages()
        if warnings:
            payload["lintWarnings"] = warnings
        return payload
