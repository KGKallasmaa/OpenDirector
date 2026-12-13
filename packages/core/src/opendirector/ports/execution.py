"""Execution concurrency and rate-limit scheduling port (Layer -1)."""
from __future__ import annotations

from contextlib import AbstractAsyncContextManager
import threading
from typing import Protocol


class ExecutionPort(Protocol):
    def cloud_slot(self, provider_key: str) -> AbstractAsyncContextManager[None]: ...

    def gpu_slot(self, key: str = "local-gpu") -> AbstractAsyncContextManager[None]: ...

    def download_slot(self) -> AbstractAsyncContextManager[None]: ...

    def record_rate_limit(self, provider_key: str) -> None: ...

    def record_success(self, provider_key: str) -> None: ...

    def spec_lock(self, spec_id: str) -> threading.Lock: ...


_scheduler: ExecutionPort | None = None


def configure_execution(scheduler: ExecutionPort) -> None:
    global _scheduler
    _scheduler = scheduler


def execution_scheduler() -> ExecutionPort | None:
    return _scheduler
