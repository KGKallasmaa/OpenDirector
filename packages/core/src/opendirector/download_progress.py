"""Shared download progress sampling across local model installers and workers."""
from __future__ import annotations

from collections import deque
import math
import threading
import time

RATE_WINDOW_SECONDS = 5.0
MIN_SAMPLE_SECONDS = 0.5
STALL_AFTER_SECONDS = 12.0
TRANSFER_STATUSES = ('transferring', 'waiting_retry', 'verifying', 'stalled')


class DownloadSampler:
    def __init__(self, *, clock=time.monotonic, wall_clock=time.time,
                 rate_window=RATE_WINDOW_SECONDS, min_sample_seconds=MIN_SAMPLE_SECONDS,
                 stall_after=STALL_AFTER_SECONDS):
        self.clock = clock
        self.wall_clock = wall_clock
        self.rate_window = rate_window
        self.min_sample_seconds = min_sample_seconds
        self.stall_after = stall_after
        self.artifact = ''
        self.phase = ''
        self.status = 'transferring'
        self._completed = 0
        self._total: int | None = None
        self._rate_completed = 0
        self._lock = threading.RLock()
        now = self.clock()
        wall = self._wall_ms()
        self._phase_started_at = wall
        self._samples: deque[tuple[float, int]] = deque([(now, 0)])
        self._rate: float | None = None
        self._last_activity_mono = now
        self._last_activity_at = wall
        self._retry_attempt: int | None = None
        self._next_retry_at: int | None = None

    def _wall_ms(self) -> int:
        return round(self.wall_clock() * 1000)

    def _reset_rate(self, now: float, wall: int) -> None:
        self._samples = deque([(now, self._rate_completed)])
        self._rate = None
        self._last_activity_mono = now
        self._last_activity_at = wall

    def select(self, artifact: str, phase: str, *, completed: int | None = None,
               total: int | None = None, rate_completed: int | None = None) -> None:
        with self._lock:
            now = self.clock()
            wall = self._wall_ms()
            changed = artifact != self.artifact or phase != self.phase
            phase_changed = phase != self.phase
            self.artifact, self.phase = artifact, phase
            if phase_changed:
                self._phase_started_at = wall
            if completed is not None:
                self._completed = max(0, int(completed))
            if total is not None:
                self._total = max(0, int(total))
            if rate_completed is not None:
                self._rate_completed = max(0, int(rate_completed))
            elif changed and completed is not None:
                self._rate_completed = self._completed
            if changed:
                self._reset_rate(now, wall)
                self._retry_attempt = None
                self._next_retry_at = None

    def reset_sampling(self, *, completed: int | None = None, total: int | None = None,
                       rate_completed: int | None = None) -> None:
        with self._lock:
            now = self.clock()
            wall = self._wall_ms()
            if completed is not None:
                self._completed = max(0, int(completed))
            if total is not None:
                self._total = max(0, int(total))
            if rate_completed is not None:
                self._rate_completed = max(0, int(rate_completed))
            elif completed is not None:
                self._rate_completed = self._completed
            self._reset_rate(now, wall)

    def _trim(self, now: float) -> None:
        while len(self._samples) > 1 and self._samples[1][0] <= now - self.rate_window:
            self._samples.popleft()

    def _recompute_rate(self) -> None:
        if len(self._samples) < 2:
            return
        start, first = self._samples[0]
        end, last = self._samples[-1]
        span = end - start
        if span >= self.min_sample_seconds and last > first:
            self._rate = round((last - first) / span, 1)

    def update(self, completed: int, total: int | None = None, *, rate_completed: int | None = None) -> None:
        with self._lock:
            now = self.clock()
            wall = self._wall_ms()
            completed = max(0, int(completed))
            if total is not None:
                self._total = max(0, int(total))
            was_stalled = self.status == 'transferring' and now - self._last_activity_mono >= self.stall_after
            progressed = completed > self._completed
            if progressed:
                self._completed = completed
            rate_value = completed if rate_completed is None else max(0, int(rate_completed))
            rate_progressed = rate_value > self._rate_completed
            if was_stalled and (progressed or rate_progressed):
                self._rate_completed = rate_value
                self._samples = deque([(now, rate_value)])
                self._rate = None
                self._last_activity_mono = now
                self._last_activity_at = wall
                return
            if rate_progressed:
                self._rate_completed = rate_value
                self._samples.append((now, rate_value))
                self._trim(now)
                self._recompute_rate()
            if progressed or rate_progressed:
                self._last_activity_mono = now
                self._last_activity_at = wall

    def set_status(self, status: str, *, retry_attempt: int | None = None,
                   retry_delay_seconds: float | None = None) -> None:
        if status not in TRANSFER_STATUSES:
            raise ValueError(status)
        with self._lock:
            now = self.clock()
            wall = self._wall_ms()
            if status == 'waiting_retry':
                self.status = status
                if retry_attempt is not None:
                    self._retry_attempt = max(1, int(retry_attempt))
                if retry_delay_seconds is not None:
                    self._next_retry_at = wall + max(0, round(float(retry_delay_seconds) * 1000))
                return
            if status == 'verifying':
                self.status = status
                self._retry_attempt = None
                self._next_retry_at = None
                return
            if status == 'transferring':
                if self.status != 'transferring':
                    self._reset_rate(now, wall)
                self.status = status
                self._retry_attempt = None
                self._next_retry_at = None
                return
            self.status = status
            self._retry_attempt = None
            self._next_retry_at = None

    def heartbeat(self) -> dict[str, int | float | str | bool | None]:
        return self.snapshot()

    def snapshot(self) -> dict[str, int | float | str | bool | None]:
        with self._lock:
            now = self.clock()
            wall = self._wall_ms()
            if self.status == 'transferring' and self._rate is None and len(self._samples) >= 2:
                start, first = self._samples[0]
                span = now - start
                if span >= self.min_sample_seconds and self._rate_completed > first:
                    self._rate = round((self._rate_completed - first) / span, 1)
            effective = self.status
            if effective == 'transferring' and now - self._last_activity_mono >= self.stall_after:
                effective = 'stalled'
            rate = self._rate
            total = self._total
            completed = self._completed
            if effective != 'transferring':
                eta = None
                eta_reason = effective
            elif total is None or total <= 0:
                eta = None
                eta_reason = 'unknown_total'
            elif completed >= total:
                eta = 0
                eta_reason = None
            elif rate is None or rate <= 0:
                eta = None
                eta_reason = 'sampling'
            else:
                eta = max(0, math.ceil((total - completed) / rate))
                eta_reason = None
            oldest = self._samples[0][0] if self._samples else now
            value: dict[str, int | float | str | bool | None] = {
                'phase': self.phase,
                'artifact': self.artifact,
                'completedBytes': completed,
                'totalBytes': total,
                'bytesPerSecond': rate,
                'sampledAt': wall,
                'heartbeatAt': wall,
                'phaseStartedAt': self._phase_started_at,
                'lastProgressAt': self._last_activity_at,
                'percent': min(100, completed * 100 // total) if total else 0,
                'status': effective,
                'rateReady': rate is not None and rate > 0,
                'etaSeconds': eta,
                'etaReason': eta_reason,
                'sampleSeconds': round(max(0.0, now - oldest), 2),
            }
            if effective == 'waiting_retry':
                value['retryAttempt'] = self._retry_attempt or 1
                if self._next_retry_at is not None:
                    value['nextRetryAt'] = self._next_retry_at
            return value
