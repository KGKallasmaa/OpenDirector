"""ModelScope repository access with resumable parallel downloads.

ModelScope serves repository files through
``/models/{repo}/resolve/{revision}/{path}``. That endpoint redirects to a
signed CDN URL which honours byte ranges, so large safetensors files are
fetched over several connections and resumed after an interruption. Every
chunk is written into a sparse ``.part`` file tracked by a sidecar manifest,
and the finished file is checked against the pinned SHA-256.
"""
from __future__ import annotations

import copy
import hashlib
import json
import os
import socket
import threading
import time
from concurrent.futures import FIRST_COMPLETED, Future, ThreadPoolExecutor, wait
from contextlib import contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Callable, Iterable

import httpcore
import httpx

from opendirector.local_download_sources import ORIGINS
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error

CHUNK_BYTES = 32 * 1024 ** 2
WORKERS = 6
RETRIES = 5


@dataclass(frozen=True)
class RemoteFile:
    path: str
    size: int
    sha256: str


def list_files(client: httpx.Client, repo: str, revision: str, root: str = '',
               endpoint: str = ORIGINS['modelscope']) -> list[RemoteFile]:
    response = client.get(f'{endpoint}/api/v1/models/{repo}/repo/files',
                          params={'Revision': revision, 'Root': root})
    response.raise_for_status()
    payload = response.json()
    data = payload.get('Data') or {}
    files = []
    for item in data.get('Files') or []:
        if item.get('Type') != 'blob':
            continue
        files.append(RemoteFile(item['Path'], int(item.get('Size') or 0), item.get('Sha256') or ''))
    return files


def resolve_url(repo: str, revision: str, path: str, endpoint: str = ORIGINS['modelscope']) -> str:
    return f'{endpoint}/models/{repo}/resolve/{revision}/{path}'


def sha256_file(path: Path, block: int = 8 * 1024 ** 2,
                cancel: threading.Event | None = None) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        while True:
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled(path=path.name)
            chunk = handle.read(block)
            if not chunk:
                break
            digest.update(chunk)
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled(path=path.name)
    return digest.hexdigest()


def verify(path: Path, size: int, sha256: str,
           cancel: threading.Event | None = None) -> bool:
    if cancel is not None and cancel.is_set():
        raise LocalH3Cancelled(path=path.name)
    if not path.is_file() or path.stat().st_size != size:
        return False
    digest = sha256_file(path, cancel=cancel) if cancel is not None else sha256_file(path)
    return digest == sha256


def _chunks(size: int, chunk_bytes: int) -> list[tuple[int, int, int]]:
    return [(index, start, min(start + chunk_bytes, size) - 1)
            for index, start in enumerate(range(0, size, chunk_bytes))]


def _load_meta(part: Path, size: int, sha256: str) -> list[list[int]]:
    meta = part.with_name(part.name + '.json')
    if not meta.is_file():
        return []
    try:
        value = json.loads(meta.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return []
    if not isinstance(value, dict) or value.get('size') != size or value.get('sha256') != sha256:
        return []
    done = value.get('done')
    if not isinstance(done, list) or not all(
        isinstance(item, list) and len(item) == 3 and all(type(n) is int for n in item) for item in done
    ):
        return []
    return done


def remaining_bytes(destination: Path, size: int, sha256: str) -> int:
    part = destination.with_name(destination.name + '.part')
    if not part.is_file() or part.stat().st_size != size:
        return size
    done = _load_meta(part, size, sha256)
    expected = {index: (start, end) for index, start, end in _chunks(size, CHUNK_BYTES)}
    for index, start, end in done:
        if expected.get(index) == (start, end):
            del expected[index]
    return sum(end - start + 1 for start, end in expected.values())


def _write_meta(part: Path, size: int, sha256: str, done: list[list[int]]) -> None:
    meta = part.with_name(part.name + '.json')
    temporary = meta.with_name(meta.name + '.tmp')
    temporary.write_text(json.dumps({'size': size, 'sha256': sha256, 'done': done}), encoding='utf-8')
    os.replace(temporary, meta)


_active = threading.local()


class _CancelHandle:
    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._stream = None
        self.cancelled = False

    def attach(self, stream) -> bool:
        with self._lock:
            self._stream = stream
            return self.cancelled

    def detach(self, stream) -> None:
        with self._lock:
            if self._stream is stream:
                self._stream = None

    def cancel(self) -> None:
        with self._lock:
            self.cancelled = True
            stream = self._stream
        if stream is not None:
            stream.cancel()


class _WatchStream:
    def __init__(self, inner) -> None:
        self._inner = inner

    def _run(self, operation, error_type):
        handle = getattr(_active, 'handle', None)
        if handle is None:
            return operation()
        cancelled = handle.attach(self)
        try:
            if cancelled:
                raise error_type('cancelled')
            return operation()
        finally:
            handle.detach(self)

    def read(self, max_bytes: int, timeout: float | None = None) -> bytes:
        return self._run(lambda: self._inner.read(max_bytes, timeout=timeout), httpcore.ReadError)

    def write(self, buffer: bytes, timeout: float | None = None) -> None:
        return self._run(lambda: self._inner.write(buffer, timeout=timeout), httpcore.WriteError)

    def start_tls(self, ssl_context, server_hostname=None, timeout=None):
        def upgrade():
            return _WatchStream(self._inner.start_tls(ssl_context, server_hostname=server_hostname,
                                                      timeout=timeout))
        return self._run(upgrade, httpcore.ConnectError)

    def close(self) -> None:
        self._inner.close()

    def cancel(self) -> None:
        try:
            sock = self._inner.get_extra_info('socket')
        except Exception:
            sock = None
        if sock is not None:
            try:
                sock.shutdown(socket.SHUT_RDWR)
            except OSError:
                pass
        try:
            self._inner.close()
        except Exception:
            pass

    def get_extra_info(self, info: str):
        return self._inner.get_extra_info(info)


class _CancelBackend:
    def __init__(self, inner) -> None:
        self._inner = inner if inner is not None else httpcore.SyncBackend()

    def connect_tcp(self, *args, **kwargs):
        return _WatchStream(self._inner.connect_tcp(*args, **kwargs))

    def connect_unix_socket(self, *args, **kwargs):
        return _WatchStream(self._inner.connect_unix_socket(*args, **kwargs))


class _CancellableClient(httpx.Client):
    def __init__(self, *, owned_transports, **kwargs) -> None:
        super().__init__(**kwargs)
        self._owned_transports = owned_transports

    def close(self) -> None:
        transports, self._owned_transports = self._owned_transports, []
        for transport in transports:
            transport.close()


def _wrap_transport(transport):
    if not isinstance(transport, httpx.HTTPTransport):
        return transport, False
    pool = getattr(transport, '_pool', None)
    if pool is None:
        return transport, False
    try:
        clone_pool = copy.copy(pool)
        clone_pool._connections = []
        clone_pool._requests = []
        if hasattr(clone_pool, '_optional_thread_lock'):
            clone_pool._optional_thread_lock = type(pool._optional_thread_lock)()
        clone_pool._network_backend = _CancelBackend(getattr(pool, '_network_backend', None))
        clone_transport = httpx.HTTPTransport()
        clone_transport._pool = clone_pool
        return clone_transport, True
    except (AttributeError, TypeError):
        return transport, False


def _cancellable_client(client: httpx.Client) -> httpx.Client:
    owned_transports = []
    default_transport, owned = _wrap_transport(client._transport)
    if owned:
        owned_transports.append(default_transport)
    mounts = {}
    for pattern, transport in client._mounts.items():
        if transport is None:
            mounts[pattern.pattern] = None
            continue
        wrapped, owned = _wrap_transport(transport)
        mounts[pattern.pattern] = wrapped
        if owned:
            owned_transports.append(wrapped)
    return _CancellableClient(
        transport=default_transport, mounts=mounts, auth=client._auth, params=client._params,
        headers=client.headers, cookies=client.cookies, timeout=client.timeout,
        follow_redirects=client.follow_redirects, max_redirects=client.max_redirects,
        event_hooks=client._event_hooks, base_url=client.base_url, trust_env=client._trust_env,
        default_encoding=client._default_encoding, owned_transports=owned_transports)


@contextmanager
def _stream(client: httpx.Client, url: str, headers: dict[str, str],
            cancel: threading.Event | None):
    if cancel is None:
        with client.stream('GET', url, headers=headers) as response:
            yield response
        return
    stop = threading.Event()
    handle = _CancelHandle()
    previous = getattr(_active, 'handle', None)
    _active.handle = handle

    def watch() -> None:
        while not stop.wait(0.05):
            if cancel.is_set():
                handle.cancel()
                return

    watcher = threading.Thread(target=watch, name='modelscope-cancel', daemon=True)
    watcher.start()
    try:
        with client.stream('GET', url, headers=headers) as response:
            if cancel.is_set():
                handle.cancel()
                raise LocalH3Cancelled(path=Path(url).name)
            yield response
    finally:
        stop.set()
        watcher.join(timeout=0.5)
        if previous is None:
            try:
                delattr(_active, 'handle')
            except AttributeError:
                pass
        else:
            _active.handle = previous


def _range_target(client: httpx.Client, url: str, size: int,
                  cancel: threading.Event | None = None) -> str:
    """Follow the ModelScope redirect once; the signed CDN URL serves ranges."""
    if cancel is not None and cancel.is_set():
        raise LocalH3Cancelled(path=Path(url).name)
    try:
        with _stream(client, url, {'Range': 'bytes=0-0'}, cancel) as response:
            if response.status_code != 206:
                raise LocalH3Error('local_h3_download', path=Path(url).name)
            content_range = response.headers.get('content-range', '')
            _, separator, total = content_range.rpartition('/')
            total = total.strip()
            if not separator or not total.isascii() or not total.isdigit() or int(total) != size:
                raise LocalH3Error('local_h3_download', path=Path(url).name)
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled(path=Path(url).name)
            return str(response.url)
    except LocalH3Cancelled:
        raise
    except LocalH3Error:
        raise
    except httpx.HTTPError as error:
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=Path(url).name) from error
        raise LocalH3Error('local_h3_download', path=Path(url).name) from error


def _fetch_range(client: httpx.Client, url: str, start: int, end: int, part: Path,
                 cancel: threading.Event | None = None,
                 received: Callable[[int], None] | None = None) -> int:
    last_error: Exception | None = None
    expected = end - start + 1
    for attempt in range(RETRIES):
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=part.name)
        try:
            with _stream(client, url, {'Range': f'bytes={start}-{end}'}, cancel) as response:
                if response.status_code != 206:
                    raise httpx.HTTPStatusError('range not satisfied',
                                                request=response.request, response=response)
                written = 0
                with part.open('r+b') as handle:
                    handle.seek(start)
                    for block in response.iter_bytes(256 * 1024):
                        if cancel is not None and cancel.is_set():
                            raise LocalH3Cancelled(path=part.name)
                        handle.write(block)
                        written += len(block)
                        if received and written < expected:
                            received(written)
                if cancel is not None and cancel.is_set():
                    raise LocalH3Cancelled(path=part.name)
                if written != expected:
                    raise OSError(f'short range body: {written} != {expected}')
                return written
        except LocalH3Cancelled:
            raise
        except (httpx.HTTPError, OSError) as error:
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled(path=part.name) from error
            last_error = error
            delay = min(2 ** attempt, 10)
            if cancel is not None:
                if cancel.wait(delay):
                    raise LocalH3Cancelled(path=part.name)
            else:
                time.sleep(delay)
    raise LocalH3Error('local_h3_download', path=part.name) from last_error


def download(client: httpx.Client, url: str, destination: Path, *, size: int, sha256: str,
             workers: int | None = None, chunk_bytes: int | None = None,
             progress: Callable[[int, int], None] | None = None,
             cancel: threading.Event | None = None) -> str:
    """Download one immutable artifact; returns 'reused' or 'downloaded'."""
    if workers is None:
        workers = WORKERS
    if chunk_bytes is None:
        chunk_bytes = CHUNK_BYTES
    reused = (verify(destination, size, sha256, cancel=cancel)
              if cancel is not None else verify(destination, size, sha256))
    if reused:
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=destination.name)
        if progress:
            progress(size, size)
        return 'reused'
    if cancel is not None and cancel.is_set():
        raise LocalH3Cancelled(path=destination.name)
    destination.parent.mkdir(parents=True, exist_ok=True)
    part = destination.with_name(destination.name + '.part')
    owned_client = _cancellable_client(client) if cancel is not None else None
    active_client = owned_client or client
    try:
        final_url = (url if url.startswith(ORIGINS['huggingface'] + '/')
                     else _range_target(active_client, url, size, cancel))
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=destination.name)
        done = _load_meta(part, size, sha256)
        if not part.is_file() or part.stat().st_size != size:
            done = []
            with part.open('wb') as handle:
                handle.truncate(size)
            _write_meta(part, size, sha256, done)
        done_indexes = {item[0] for item in done}
        pending = [item for item in _chunks(size, chunk_bytes) if item[0] not in done_indexes]
        transferred = sum(item[2] - item[1] + 1 for item in done)
        lock = threading.Lock()

        if progress:
            progress(transferred, size)

        inflight: dict[int, int] = {}
        last_sample = 0.0

        def work(chunk: tuple[int, int, int]) -> None:
            nonlocal transferred
            index, start, end = chunk

            def received(count: int) -> None:
                nonlocal last_sample
                with lock:
                    inflight[index] = max(count, inflight.get(index, 0))
                    now = time.monotonic()
                    if progress and now - last_sample >= 0.5:
                        progress(transferred + sum(inflight.values()), size)
                        last_sample = now

            written = _fetch_range(active_client, final_url, start, end, part,
                                   cancel=cancel, received=received if progress else None)
            with lock:
                if cancel is not None and cancel.is_set():
                    raise LocalH3Cancelled(path=destination.name)
                done.append([index, start, end])
                done.sort()
                _write_meta(part, size, sha256, done)
                inflight.pop(index, None)
                transferred += written
                if progress:
                    progress(min(transferred + sum(inflight.values()), size), size)

        limit = max(1, workers)
        with ThreadPoolExecutor(max_workers=limit) as pool:
            queue = iter(pending)
            active: set[Future] = set()
            failure: BaseException | None = None

            def fill() -> None:
                while len(active) < limit:
                    if cancel is not None and cancel.is_set():
                        return
                    chunk = next(queue, None)
                    if chunk is None:
                        return
                    active.add(pool.submit(work, chunk))

            fill()
            while active:
                finished, active = wait(active, timeout=0.1, return_when=FIRST_COMPLETED)
                for future in finished:
                    if future.cancelled():
                        continue
                    error = future.exception()
                    if error is not None and failure is None:
                        failure = error
                if cancel is not None and cancel.is_set():
                    for future in active:
                        future.cancel()
                if failure is None and not (cancel is not None and cancel.is_set()):
                    fill()
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled(path=destination.name)
            if failure is not None:
                if cancel is not None and cancel.is_set():
                    raise LocalH3Cancelled(path=destination.name) from failure
                raise failure
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=destination.name)
        if progress:
            progress(size, size)
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=destination.name)
        digest = sha256_file(part, cancel=cancel) if cancel is not None else sha256_file(part)
        if digest != sha256:
            part.unlink(missing_ok=True)
            part.with_name(part.name + '.json').unlink(missing_ok=True)
            raise LocalH3Error('local_h3_integrity', path=destination.name)
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled(path=destination.name)
        os.replace(part, destination)
        part.with_name(part.name + '.json').unlink(missing_ok=True)
        return 'downloaded'
    finally:
        if owned_client is not None:
            owned_client.close()


def download_all(client: httpx.Client, base: Path, entries: Iterable[tuple[str, str, int, str]],
                 progress: Callable[[int, int], None] | None = None,
                 cancel: threading.Event | None = None) -> dict[str, str]:
    """entries: (relative path, url, size, sha256). Returns path -> status."""
    entries = list(entries)
    total = sum(size for _, _, size, _ in entries)
    finished = 0
    results = {}
    for relative, url, size, sha256 in entries:
        def report(done: int, _size: int, offset=finished) -> None:
            if progress:
                progress(offset + done, total)
        results[relative] = download(client, url, base / relative, size=size, sha256=sha256,
                                     progress=report, cancel=cancel)
        finished += size
    if progress:
        progress(total, total)
    return results
