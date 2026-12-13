"""Layer -1 execution scheduler: cloud AIMD buckets, two-level GPU lock, download stage pool."""
from __future__ import annotations

import asyncio
from contextlib import asynccontextmanager
import hashlib
import os
from pathlib import Path
import threading
import time

from filelock import FileLock, Timeout

DEFAULT_CLOUD_CONCURRENCY = 3
MIN_CLOUD_CONCURRENCY = 1
MAX_CLOUD_CONCURRENCY = 8
DEFAULT_DOWNLOAD_CONCURRENCY = 3


def is_rate_limit_error(error: BaseException) -> bool:
    status = getattr(error, "status", None)
    if status == 429:
        return True
    details = getattr(error, "details", None)
    if details is not None:
        if getattr(details, "httpStatus", None) == 429:
            return True
        if str(getattr(details, "providerCode", "")) == "1302":
            return True
    text = str(error)
    return "429" in text or "1302" in text or "rate limit" in text.lower()


class _AimdBucket:
    def __init__(self, initial: int, ceiling: int) -> None:
        self.limit = initial
        self.ceiling = ceiling
        self.inflight = 0
        self.success_streak = 0
        self.backoff_until = 0.0
        self.cond = asyncio.Condition()

    @asynccontextmanager
    async def acquire(self):
        async with self.cond:
            while True:
                now = time.monotonic()
                if self.backoff_until > now:
                    wait_s = self.backoff_until - now
                    self.cond.release()
                    try:
                        await asyncio.sleep(min(wait_s, 1.0))
                    finally:
                        await self.cond.acquire()
                    continue
                if self.inflight < self.limit:
                    self.inflight += 1
                    break
                await self.cond.wait()
        try:
            yield
        finally:
            async with self.cond:
                self.inflight = max(0, self.inflight - 1)
                self.cond.notify()

    def on_rate_limit(self) -> None:
        self.success_streak = 0
        self.limit = max(MIN_CLOUD_CONCURRENCY, self.limit // 2)
        self.backoff_until = max(self.backoff_until, time.monotonic() + 1.5)

    def on_success(self) -> None:
        self.success_streak += 1
        if self.success_streak >= 3 and self.limit < self.ceiling:
            self.limit += 1
            self.success_streak = 0


class ExecutionScheduler:
    """Layer -1 scheduler; never awaits while holding L0–L5 locks."""

    def __init__(
        self,
        state_dir: Path | None = None,
        *,
        cloud_concurrency: int | None = None,
        download_concurrency: int = DEFAULT_DOWNLOAD_CONCURRENCY,
    ) -> None:
        env_limit = os.getenv("OPENDIRECTOR_CLOUD_CONCURRENCY")
        base = cloud_concurrency or (int(env_limit) if env_limit and env_limit.isdigit() else DEFAULT_CLOUD_CONCURRENCY)
        self.cloud_ceiling = max(MIN_CLOUD_CONCURRENCY, min(MAX_CLOUD_CONCURRENCY, base))
        self.state_dir = state_dir
        self._buckets: dict[str, _AimdBucket] = {}
        self._gpu_locks: dict[str, asyncio.Lock] = {}
        self._download_sem = asyncio.Semaphore(max(1, download_concurrency))
        self._spec_locks_guard = threading.Lock()
        self._spec_locks: dict[str, threading.Lock] = {}

    def _bucket(self, provider_key: str) -> _AimdBucket:
        key = (provider_key or "default").rstrip("/").lower()
        bucket = self._buckets.get(key)
        if bucket is None:
            bucket = _AimdBucket(self.cloud_ceiling, self.cloud_ceiling)
            self._buckets[key] = bucket
        return bucket

    @asynccontextmanager
    async def cloud_slot(self, provider_key: str):
        async with self._bucket(provider_key).acquire():
            yield

    @asynccontextmanager
    async def gpu_slot(self, key: str = "local-gpu"):
        lock = self._gpu_locks.setdefault(key, asyncio.Lock())
        async with lock:
            file_lock = None
            if self.state_dir is not None:
                locks_dir = self.state_dir / "locks"
                locks_dir.mkdir(parents=True, exist_ok=True)
                key_digest = hashlib.sha256(key.encode("utf-8")).hexdigest()[:16]
                file_lock = FileLock(locks_dir / f"gpu-{key_digest}.lock", timeout=0, thread_local=False)
                while True:
                    try:
                        file_lock.acquire()
                        break
                    except Timeout:
                        await asyncio.sleep(0.1)
            try:
                yield
            finally:
                if file_lock is not None:
                    file_lock.release()

    @asynccontextmanager
    async def download_slot(self):
        async with self._download_sem:
            yield

    def record_rate_limit(self, provider_key: str) -> None:
        self._bucket(provider_key).on_rate_limit()

    def record_success(self, provider_key: str) -> None:
        self._bucket(provider_key).on_success()

    def spec_lock(self, spec_id: str) -> threading.Lock:
        with self._spec_locks_guard:
            lock = self._spec_locks.get(spec_id)
            if lock is None:
                lock = threading.Lock()
                self._spec_locks[spec_id] = lock
            return lock
