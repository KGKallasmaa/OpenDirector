"""Install the managed ComfyUI runtime and its ModelScope weights."""
from __future__ import annotations

import asyncio
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import threading
import time
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit
from zipfile import ZipFile

import httpx
from filelock import FileLock, Timeout

from opendirector import local_hardware
from opendirector.domain.providers.local_models import local_error
from opendirector.local_download_sources import ORIGINS, SourceRoute, config_root, hub_offline
from opendirector.local_h3 import catalog, modelscope
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error
from opendirector.local_model_paths import huggingface_paths
from opendirector.local_h3.hardware import (
    application_data_dir, installation_space, remember_verified_weight,
    require_space, runtime_space, weight_path,
)

MSVC = catalog.MSVC
MSVC_LIBRARIES = catalog.MSVC_LIBRARIES
EXTRACTOR = catalog.EXTRACTOR
PORTABLE = catalog.PORTABLE


@dataclass
class Layout:
    root: Path
    models: Path = field(default_factory=lambda: huggingface_paths()[1])

    shared: Path | None = None

    @property
    def runtime(self) -> Path:
        return self.shared or self.root / 'runtime'

    @property
    def portable(self) -> Path: return self.runtime / f'portable-{catalog.COMFYUI_VERSION}'
    @property
    def source(self) -> Path: return self.portable / 'ComfyUI'
    @property
    def python(self) -> Path: return self.portable / 'python_embeded' / 'python.exe'

    def select_runtime(self) -> None:
        if not self.portable.is_dir():
            self.shared = shared_runtime()

    def temporary_env(self) -> dict[str, str]:
        directory = (self.temp if self.shared else self.root / 'runtime' / 'tmp').absolute()
        directory.mkdir(parents=True, exist_ok=True)
        return dict.fromkeys(('TMPDIR', 'TEMP', 'TMP'), str(directory))

    def weight(self, artifact: catalog.Artifact) -> Path:
        return weight_path(self.root, self.models, artifact)

    def has_weight(self, artifact: catalog.Artifact) -> bool:
        path = self.weight(artifact)
        return path.is_file() and path.stat().st_size == artifact.size

    def extra_model_paths(self, artifacts) -> Path | None:
        legacy = self.root / 'models'
        if legacy == self.models:
            return None
        folders = {Path(item.path).parts[0] for item in artifacts
                   if self.weight(item) == legacy / item.path and (legacy / item.path).is_file()}
        if not folders:
            return None
        config = self.root / 'opendirector-extra-model-paths.yaml'
        paths = {name: str((legacy / name).absolute()) for name in sorted(folders)}
        config.write_text(json.dumps({'existing_weights': paths}), encoding='utf-8')
        return config

    @property
    def outputs(self) -> Path: return self.root / 'outputs'
    @property
    def inputs(self) -> Path: return self.root / 'inputs'
    @property
    def temp(self) -> Path: return self.root / 'temp'
    @property
    def user(self) -> Path: return self.root / 'user'
    @property
    def logs(self) -> Path: return self.root / 'logs'
    @property
    def state(self) -> Path: return self.root / 'state.json'
    @property
    def runtime_state(self) -> Path: return self.root / 'runtime.json'

    def ensure(self) -> None:
        for directory in (self.root, self.models, self.outputs, self.inputs, self.temp, self.user, self.logs):
            directory.mkdir(parents=True, exist_ok=True)


def _guard_child(process: subprocess.Popen):
    from opendirector.local_h3.supervisor import _guard_child as guard
    return guard(process)


@dataclass
class InstallStatus:
    installed: bool
    root: str
    platform_ok: bool
    source_version: str | None
    env_ready: bool
    weights_ready: bool
    weights_bytes: int
    partial_bytes: int = 0
    runtime_partial_bytes: int = 0
    missing: list[str] = field(default_factory=list)
    capabilities: dict[str, bool] = field(default_factory=dict)
    running: bool = False
    port: int | None = None
    pid: int | None = None

    def as_dict(self) -> dict:
        return dict(self.__dict__)


def _read_json(path: Path) -> dict:
    try:
        return json.loads(path.read_text(encoding='utf-8-sig'))
    except (OSError, ValueError):
        return {}


def _entry_present(path: Path) -> bool:
    try:
        path.lstat()
    except FileNotFoundError:
        return False
    except OSError:
        return True
    return True


def _base_dir() -> Path:
    return application_data_dir()


def root_config_path() -> Path:
    return _base_dir() / 'local-h3-root.json'


def saved_root() -> Path | None:
    try:
        value = json.loads(root_config_path().read_text(encoding='utf-8'))
    except (OSError, ValueError):
        return None
    root = value.get('root') if isinstance(value, dict) else None
    return Path(root).expanduser() if isinstance(root, str) and root else None


def save_root(root: Path) -> None:
    path = root_config_path()
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps({'root': str(root)}), encoding='utf-8')


def managed_runtime_root(name: str) -> Path:
    return config_root() / name


def shared_runtime() -> Path:
    return managed_runtime_root('engines') / f'comfyui-nvidia-{catalog.COMFYUI_VERSION}-{PORTABLE.sha256[:12]}'


def runtime_lock_path(layout: Layout) -> Path:
    return layout.runtime.parent / f'.comfyui-portable-{catalog.COMFYUI_VERSION}.lock'


def default_root() -> Path:
    explicit = os.environ.get('OPENDIRECTOR_LOCAL_H3_ROOT')
    if explicit:
        return Path(explicit).expanduser()
    saved = saved_root()
    if saved is not None:
        return saved
    return managed_runtime_root('local-h3')


def source_host(url: str) -> str:
    try:
        host = urlsplit(url).hostname or ''
    except ValueError:
        return ''
    return host if re.fullmatch(r'[a-z0-9.:-]{1,253}', host) else ''


class DownloadTransfer:
    def __init__(self, url, *, weight=None):
        self.weight = weight
        self.index = source_host(url)
        self.artifact = urlsplit(url).path.rsplit('/', 1)[-1]
        self.snapshot = None
        self.previous = None

    def update(self, done, total):
        now = time.monotonic()
        stamp = int(time.time() * 1000)
        previous = self.previous
        speed = None
        started = stamp
        if previous and previous[:2] == (done, total):
            return
        if previous and done > previous[0] and previous[1] == total and now > previous[2]:
            speed = round((done - previous[0]) / (now - previous[2]))
            started = previous[3]
        self.previous = (done, total, now, started)
        snapshot = dict(completedBytes=done, totalBytes=total, sourceHost=self.index,
                        bytesPerSecond=speed, phaseStartedAt=started, sampledAt=stamp,
                        percent=min(100, done * 100 // total) if total else 0)
        if self.weight:
            snapshot.update(step='weights', phase='downloading_weights', artifact=self.weight,
                            downloaded=done, total=total)
        else:
            snapshot.update(step='package', phase='downloading_package', artifact=self.artifact,
                            fileHost=self.index)
        self.snapshot = snapshot


class Installer:
    capabilities = catalog.CAPABILITIES
    common = catalog.COMMON_ARTIFACTS
    verify_space_cache = False

    @property
    def all_files(self) -> tuple[catalog.Artifact, ...]:
        return catalog.artifacts_for(catalog.CAPABILITY_IDS)

    def artifact_url(self, artifact: catalog.Artifact) -> str:
        return modelscope.resolve_url(catalog.MODELSCOPE_REPO, catalog.MODELSCOPE_REVISION, artifact.path)

    def artifact_route(self, artifact: catalog.Artifact):
        return None

    def __init__(self, root: Path | None = None, *, client: httpx.Client | None = None):
        self.layout = Layout(Path(root) if root else default_root())
        if root is None:
            self.layout.select_runtime()
        self._client = client
        self.on_output: Callable[[str], None] | None = None
        self.transfer: DownloadTransfer | None = None
        self.transfer_owner: object | None = None
        self.source_host = ''
        self.source_host_owner: object | None = None
        self._operation_lock = threading.Lock()
        self._cancel_event: threading.Event | None = None
        self._cancel_local = threading.local()
        self._runtime_owner_failed = False
        self._process_lock = threading.Lock()
        self._termination_lock = threading.Lock()
        self._active_process: subprocess.Popen | None = None
        self._active_job = None
        self._active_pgid: int | None = None
        self._active_cancel: threading.Event | None = None
        self._cancel_cleanup_failed = False

    @property
    def cancel_event(self) -> threading.Event | None:
        if hasattr(self._cancel_local, 'override'):
            return self._cancel_local.override
        return self._cancel_event

    @cancel_event.setter
    def cancel_event(self, value: threading.Event | None) -> None:
        self._cancel_event = value

    @property
    def platform_ok(self) -> bool:
        return catalog.supported_host(platform.system(), platform.machine())

    def _cancel(self, cancel: threading.Event | None = None) -> threading.Event | None:
        return cancel if cancel is not None else self.cancel_event

    def _check_cancel(self, cancel: threading.Event | None = None, path: str = '') -> None:
        event = self._cancel(cancel)
        if event is not None and event.is_set():
            raise LocalH3Cancelled(**({'path': path} if path else {}))

    @contextmanager
    def _using_cancel(self, cancel: threading.Event | None):
        if cancel is None:
            yield self.cancel_event
            return
        had_previous = hasattr(self._cancel_local, 'override')
        previous = self._cancel_local.override if had_previous else None
        self._cancel_local.override = cancel
        try:
            yield cancel
        finally:
            if had_previous:
                self._cancel_local.override = previous
            else:
                delattr(self._cancel_local, 'override')

    def _set_transfer(self, transfer: DownloadTransfer, owner: threading.Event | None) -> None:
        with self._operation_lock:
            self.transfer = transfer
            self.transfer_owner = owner

    def _clear_transfer(self, transfer: DownloadTransfer) -> None:
        with self._operation_lock:
            if self.transfer is transfer:
                self.transfer = None
                self.transfer_owner = None

    def transfer_for(self, owner: threading.Event | None) -> DownloadTransfer | None:
        with self._operation_lock:
            return self.transfer if self.transfer is not None and self.transfer_owner is owner else None

    def _set_source_host(self, host: str, owner: threading.Event | None) -> None:
        with self._operation_lock:
            self.source_host = host
            self.source_host_owner = owner

    def _clear_source_host(self, owner: threading.Event | None) -> None:
        with self._operation_lock:
            if self.source_host_owner is owner:
                self.source_host = ''
                self.source_host_owner = None

    def source_host_for(self, owner: threading.Event | None) -> str:
        with self._operation_lock:
            return self.source_host if self.source_host_owner is owner else ''

    @staticmethod
    def _terminate_process(process: subprocess.Popen, job=None, pgid: int | None = None) -> bool:
        if os.name == 'nt':
            from opendirector.local_h3 import process_tree
            if job:
                return process_tree.terminate_job(job)
            descendants = process_tree.descendant_processes(process.pid)
            if descendants is None:
                return False
            if process.poll() is None:
                try:
                    result = subprocess.run(['taskkill', '/PID', str(process.pid), '/T', '/F'],
                                            capture_output=True, text=True, timeout=10)
                except (OSError, subprocess.SubprocessError):
                    return False
                if result.returncode != 0:
                    return False
                try:
                    process.wait(timeout=2)
                except (OSError, subprocess.SubprocessError):
                    pass
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                remaining = process_tree.descendant_processes(process.pid)
                if remaining is None:
                    return False
                if not remaining:
                    return process.poll() is not None
                for pid in remaining:
                    try:
                        subprocess.run(['taskkill', '/PID', str(pid), '/T', '/F'],
                                       capture_output=True, text=True, timeout=10)
                    except (OSError, subprocess.SubprocessError):
                        return False
                time.sleep(0.05)
            return False
        import signal
        group = pgid or process.pid
        try:
            os.killpg(group, 0)
        except ProcessLookupError:
            try:
                process.wait(timeout=1)
            except (OSError, subprocess.SubprocessError):
                pass
            return process.poll() is not None
        except PermissionError:
            return False
        try:
            os.killpg(group, signal.SIGKILL)
        except ProcessLookupError:
            pass
        except OSError:
            return False
        try:
            process.wait(timeout=5)
        except (OSError, subprocess.SubprocessError, subprocess.TimeoutExpired):
            return False
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.killpg(group, 0)
            except ProcessLookupError:
                return True
            except PermissionError:
                return False
            time.sleep(0.05)
        return False

    @staticmethod
    def _cleanup_confirmed(process: subprocess.Popen, job=None, pgid: int | None = None) -> bool:
        if process.poll() is None:
            return False
        if os.name == 'nt':
            from opendirector.local_h3 import process_tree
            if job:
                active = process_tree.job_active_processes(job)
                return active is not None and active == 0
            descendants = process_tree.descendant_processes(process.pid)
            return descendants is not None and not descendants
        try:
            os.killpg(pgid or process.pid, 0)
        except ProcessLookupError:
            return True
        except PermissionError:
            return False
        return False

    def _terminate_record(self, process: subprocess.Popen, job=None, pgid: int | None = None) -> bool:
        with self._termination_lock:
            if self._cleanup_confirmed(process, job, pgid):
                return True
            confirmed = self._terminate_process(process, job, pgid)
            if not confirmed and self._cleanup_confirmed(process, job, pgid):
                confirmed = True
            if not confirmed:
                self._cancel_cleanup_failed = True
            return confirmed

    def terminate_active(self, cancel: threading.Event | None = None) -> bool:
        with self._process_lock:
            process = self._active_process
            job = self._active_job
            pgid = self._active_pgid
            owner = self._active_cancel
        if process is None:
            return True
        if cancel is not None and owner is not cancel:
            return True
        return self._terminate_record(process, job, pgid)

    def _run(self, args, cwd: Path | None = None, cancel: threading.Event | None = None) -> str:
        cancel = self._cancel(cancel)
        self._check_cancel(cancel)
        self._cancel_cleanup_failed = False
        env = {**os.environ, **self.layout.temporary_env(),
               'PYTHONIOENCODING': 'utf-8', 'PYTHONUNBUFFERED': '1'}
        detail = ''
        with subprocess.Popen([str(item) for item in args], cwd=str(cwd) if cwd else None,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                              encoding='utf-8', errors='replace', env=env,
                              start_new_session=os.name != 'nt') as process:
            job = _guard_child(process) if os.name == 'nt' else None
            pgid = process.pid if os.name != 'nt' else None
            with self._process_lock:
                self._active_process = process
                self._active_job = job
                self._active_pgid = pgid
                self._active_cancel = cancel
            stop_watch = threading.Event()

            def watch() -> None:
                if cancel is None:
                    return
                while not stop_watch.wait(0.05):
                    if cancel.is_set():
                        self._terminate_record(process, job, pgid)
                        return

            def read_output() -> None:
                nonlocal detail
                try:
                    for line in process.stdout:
                        if line.strip():
                            detail = line.strip()
                            if self.on_output:
                                self.on_output(line.rstrip())
                except (OSError, ValueError):
                    pass

            watcher = threading.Thread(target=watch, name='local-h3-run-cancel', daemon=True) if cancel else None
            reader = threading.Thread(target=read_output, name='local-h3-run-output', daemon=True)
            if watcher is not None:
                watcher.start()
            reader.start()
            try:
                while process.poll() is None:
                    if cancel is not None and cancel.is_set():
                        self._terminate_record(process, job, pgid)
                        if self._cancel_cleanup_failed:
                            break
                    try:
                        process.wait(timeout=0.05)
                    except subprocess.TimeoutExpired:
                        continue
            except BaseException:
                self._terminate_record(process, job, pgid)
                if process.poll() is None:
                    try:
                        process.kill()
                    except OSError:
                        pass
                try:
                    process.wait(timeout=5)
                except (OSError, subprocess.SubprocessError):
                    pass
                raise
            finally:
                stop_watch.set()
                if watcher is not None:
                    watcher.join(timeout=10)
                if not self._cleanup_confirmed(process, job, pgid):
                    self._terminate_record(process, job, pgid)
                if process.poll() is None:
                    try:
                        process.kill()
                    except OSError:
                        pass
                    try:
                        process.wait(timeout=2)
                    except (OSError, subprocess.SubprocessError):
                        pass
                with self._process_lock:
                    if self._active_process is process:
                        self._active_process = None
                        self._active_job = None
                        self._active_pgid = None
                        self._active_cancel = None
                if job:
                    from opendirector.local_h3 import process_tree
                    process_tree.close_job(job)
                reader.join(timeout=1)
                if reader.is_alive():
                    process.stdout = None
        if self._cancel_cleanup_failed:
            if cancel is not None and cancel.is_set():
                raise LocalH3Error('local_model_cancel')
            raise LocalH3Error('local_model_cancel')
        self._check_cancel(cancel)
        if process.returncode:
            raise LocalH3Error('local_h3_python', detail=detail or f'exit {process.returncode}')
        return detail

    def _from_source(self, route, transfer, cancel: threading.Event | None = None):
        cancel = self._cancel(cancel)
        while True:
            self._check_cancel(cancel)
            selected = route.select(cancel) if cancel is not None else route.select()
            endpoint = asyncio.run(selected)
            self._check_cancel(cancel)
            host = source_host(endpoint)
            self._set_source_host(host, cancel)
            try:
                if self.on_output and host:
                    label = getattr(route, 'current_name', '') or getattr(route, 'name', '')
                    self.on_output(f'{label} · {host}')
                return transfer(endpoint)
            except LocalH3Cancelled:
                raise
            except (LocalH3Error, httpx.HTTPError):
                route.failed()
                if getattr(route, 'retry', False):
                    continue
                raise
            finally:
                self._clear_source_host(cancel)

    def _package(self, client, prefix, artifact, directory, cancel: threading.Event | None = None):
        cancel = self._cancel(cancel)
        self._check_cancel(cancel)
        url = prefix + artifact.path
        target = directory / artifact.filename
        transfer = DownloadTransfer(url)
        self._set_transfer(transfer, cancel)
        options = {'cancel': cancel} if cancel is not None else {}
        try:
            modelscope.download(client, url, target, size=artifact.size, sha256=artifact.sha256,
                                progress=transfer.update, **options)
        finally:
            self._clear_transfer(transfer)
        return target

    def ensure_source(self, cancel: threading.Event | None = None) -> str:
        with self._using_cancel(cancel) as active:
            return self._ensure_source(active)

    def _ensure_source(self, cancel: threading.Event | None) -> str:
        layout = self.layout
        self._check_cancel(cancel)
        if self.runtime_ready():
            return self._version()
        directory = layout.portable.parent
        directory.mkdir(parents=True, exist_ok=True)
        route = SourceRoute(config_root(), 'comfyui-portable', '/' + ORIGINS['github'] + PORTABLE.path)

        def portable(endpoint):
            prefix = ORIGINS['github']
            if endpoint != ORIGINS['comfyui-portable']:
                prefix = endpoint + '/' + prefix
            return (self._package(client, prefix, EXTRACTOR, directory, cancel),
                    self._package(client, prefix, PORTABLE, directory, cancel))

        try:
            client, owned = self._client_or_new()
            try:
                extractor, package = self._from_source(route, portable, cancel)
                self._check_cancel(cancel)
                wheel = self._from_source(
                    SourceRoute(config_root(), 'pypi', ORIGINS['pypi'] + MSVC.path),
                    lambda prefix: self._package(client, prefix, MSVC, directory, cancel), cancel)
            finally:
                if owned:
                    client.close()
            self._check_cancel(cancel)
            with tempfile.TemporaryDirectory(dir=directory) as stage:
                self._run([extractor, 'x', '-y', '-bsp0', '-o' + stage, package])
                self._check_cancel(cancel)
                bundle = Path(stage) / 'ComfyUI_windows_portable'
                if not (bundle / 'ComfyUI/main.py').is_file() or not (bundle / 'python_embeded/python.exe').is_file():
                    raise LocalH3Error('local_h3_source', detail=package.name)
                with ZipFile(wheel) as archive:
                    for name in MSVC_LIBRARIES:
                        data = archive.read('msvc_runtime-14.51.36231.data/data/' + name)
                        (bundle / 'python_embeded' / name).write_bytes(data)
                self._check_cancel(cancel)
                previous = Path(stage) / 'incomplete'
                if layout.portable.exists():
                    layout.portable.rename(previous)
                try:
                    bundle.rename(layout.portable)
                except OSError:
                    if previous.exists():
                        previous.rename(layout.portable)
                    raise
            self._check_cancel(cancel)
            package.unlink(missing_ok=True)
            wheel.unlink(missing_ok=True)
            return self._version()
        except LocalH3Cancelled:
            raise
        except (OSError, httpx.HTTPError) as error:
            raise LocalH3Error('local_h3_source', detail=type(error).__name__) from error

    def ensure_runtime(self, progress: Callable[[str], None] | None = None, *,
                       cancel: threading.Event | None = None) -> str:
        with self._using_cancel(cancel):
            runtime = self.layout.runtime
            runtime.parent.mkdir(parents=True, exist_ok=True)
            with FileLock(str(runtime_lock_path(self.layout)), timeout=900, thread_local=False):
                runtime.mkdir(parents=True, exist_ok=True)
                if self.layout.shared:
                    self._require_clear_runtime_owner()
                if self.runtime_ready():
                    if progress:
                        progress('installed')
                    return self._version()
                if progress:
                    progress('source')
                if self.layout.shared and self.layout.portable.exists():
                    from opendirector.local_h3.supervisor import Supervisor
                    if Supervisor.pids_in(self.layout.portable) != []:
                        raise local_error('local_runtime_in_use')
                version = self.ensure_source()
                if version != catalog.COMFYUI_VERSION:
                    raise LocalH3Error('local_h3_source', detail=f'ComfyUI {version} != {catalog.COMFYUI_VERSION}')
                if progress:
                    progress('environment')
                if not self.env_ready():
                    self.ensure_env()
                if not self.runtime_ready():
                    raise LocalH3Error('local_h3_python', detail='runtime readiness check failed')
                if progress:
                    progress('installed')
                return version

    def _version(self) -> str:
        path = self.layout.source / 'comfyui_version.py'
        try:
            for line in path.read_text(encoding='utf-8').splitlines():
                if line.startswith('__version__'):
                    return line.split('=', 1)[1].strip().strip('"\'')
        except OSError:
            pass
        return ''

    def runtime_ready(self) -> bool:
        return ((self.layout.source / 'main.py').is_file()
                and self._version() == catalog.COMFYUI_VERSION and self.env_ready())

    def env_ready(self) -> bool:
        return (self.layout.python.is_file() and (self.layout.portable / 'ready').is_file()
                and all(self.layout.python.with_name(name).is_file() for name in MSVC_LIBRARIES))

    def ensure_env(self) -> None:
        marker = self.layout.portable / 'ready'
        marker.unlink(missing_ok=True)
        self._run([self.layout.python, '-s', '-X', 'utf8', '-c',
                   'import torch, torchvision, torchaudio; print(torch.__version__, torch.version.cuda)'])
        self._check_cancel()
        marker.touch()

    def _client_or_new(self) -> tuple[httpx.Client, bool]:
        if self._client is not None:
            return self._client, False
        return httpx.Client(follow_redirects=True, timeout=httpx.Timeout(120, connect=20)), True

    def model_files(self, capabilities=None, reference: bool = False) -> list[catalog.Artifact]:
        selected = list(capabilities) if capabilities else list(catalog.DEFAULT_CAPABILITIES)
        if reference:
            selected.append('r2v')
        return list(catalog.artifacts_for(selected))

    def capability_ready(self, capability: str, files) -> bool:
        spec = next((item for item in self.capabilities if item.id == capability), None)
        return spec is not None and all(self.layout.has_weight(item) for item in (*spec.artifacts, *self.common))

    def weights_ready(self, capabilities=None, reference: bool = False) -> bool:
        return all(self.layout.has_weight(artifact) for artifact in self.model_files(capabilities, reference))

    def ensure_models(self, *, capabilities=None, reference: bool = False,
                      progress: Callable[[str, int, int], None] | None = None,
                      cancel: threading.Event | None = None) -> dict[str, str]:
        with self._using_cancel(cancel) as active:
            return self._ensure_models(capabilities=capabilities, reference=reference,
                                       progress=progress, cancel=active)

    def _ensure_models(self, *, capabilities=None, reference: bool = False,
                       progress: Callable[[str, int, int], None] | None = None,
                       cancel: threading.Event | None = None) -> dict[str, str]:
        layout = self.layout
        self._check_cancel(cancel)
        layout.models.mkdir(parents=True, exist_ok=True)
        client, owned = self._client_or_new()
        try:
            files = self.model_files(capabilities, reference)
            total = sum(artifact.size for artifact in files)
            finished = 0
            results = {}
            routes = {}
            for artifact in files:
                self._check_cancel(cancel)
                url = self.artifact_url(artifact)
                offset = finished

                def report(done: int, _size: int, *, name=artifact.path, base=offset) -> None:
                    if progress:
                        progress(name, base + done, total)

                destination = layout.models / artifact.path
                existing = layout.weight(artifact)
                verified = (modelscope.verify(existing, artifact.size, artifact.sha256, cancel=cancel)
                            if cancel is not None else
                            modelscope.verify(existing, artifact.size, artifact.sha256))
                if verified:
                    remember_verified_weight(existing, artifact)
                    report(artifact.size, artifact.size)
                    results[artifact.path] = 'reused'
                else:
                    remaining = modelscope.remaining_bytes(destination, artifact.size, artifact.sha256)
                    require_space(layout.models, local_hardware.disk_free_bytes(layout.models), remaining)
                    route = self.artifact_route(artifact)
                    if route is not None:
                        def transfer(url, *, active=cancel):
                            meter = DownloadTransfer(url, weight=artifact.path)

                            def update(done, size):
                                meter.update(offset + done, total)
                                self._set_transfer(meter, active)
                                report(done, size)

                            options = {'cancel': active} if active is not None else {}
                            try:
                                return modelscope.download(
                                    client, url, destination, size=artifact.size,
                                    sha256=artifact.sha256, progress=update, **options)
                            finally:
                                self._clear_transfer(meter)
                        results[artifact.path] = self._from_source(route, transfer, cancel)
                        self._check_cancel(cancel)
                        remember_verified_weight(destination, artifact)
                        finished += artifact.size
                        continue
                    name = 'huggingface' if url.startswith(ORIGINS['huggingface'] + '/') else 'modelscope'
                    if name == 'huggingface' and hub_offline():
                        raise LocalH3Error('local_h3_download', path=artifact.path)
                    suffix = url.removeprefix(ORIGINS[name])
                    if name not in routes:
                        routes[name] = SourceRoute(config_root(), name, suffix)

                    def transfer(endpoint, *, suffix=suffix, destination=destination,
                                 artifact=artifact, report=report, active=cancel,
                                 offset=offset, total=total):
                        self._check_cancel(active)
                        meter = DownloadTransfer(endpoint + suffix, weight=artifact.path)

                        def update(done, size):
                            meter.update(offset + done, total)
                            self._set_transfer(meter, active)
                            report(done, size)

                        options = {'cancel': active} if active is not None else {}
                        try:
                            return modelscope.download(client, endpoint + suffix, destination,
                                                       size=artifact.size, sha256=artifact.sha256,
                                                       progress=update, **options)
                        finally:
                            self._clear_transfer(meter)

                    results[artifact.path] = self._from_source(routes[name], transfer, cancel)
                    self._check_cancel(cancel)
                    remember_verified_weight(destination, artifact)
                finished += artifact.size
            self._check_cancel(cancel)
            if progress:
                progress('', total, total)
            return results
        finally:
            if owned:
                client.close()

    def status(self, *, capabilities=None, reference: bool = False,
               running: bool = False, port: int | None = None, pid: int | None = None) -> InstallStatus:
        source_version = self._version() if (self.layout.source / 'main.py').is_file() else None
        files = self.model_files(capabilities, reference)
        missing = [artifact.path for artifact in files if not self.layout.has_weight(artifact)]
        weights_bytes = 0
        partial_bytes = 0
        for artifact in self.all_files:
            weight_path = self.layout.models / artifact.path
            if weight_path.is_file():
                weights_bytes += weight_path.stat().st_size
            partial_bytes += self._partial_size(weight_path)
        runtime_partial_bytes = 0 if self.layout.shared else sum(
            self._partial_size(self.layout.portable.parent / artifact.filename)
            for artifact in catalog.RUNTIME_ARTIFACTS)
        enabled = self._enabled_capabilities()
        ready = {item.id: item.id in enabled and self.capability_ready(item.id, files)
                 for item in self.capabilities}
        available = not missing if capabilities or reference else any(ready.values())
        installed = source_version == catalog.COMFYUI_VERSION and self.env_ready() and available
        return InstallStatus(installed=installed, root=str(self.layout.root),
                             platform_ok=self.platform_ok, source_version=source_version,
                             env_ready=self.env_ready(), weights_ready=not missing,
                             weights_bytes=weights_bytes, partial_bytes=partial_bytes,
                             runtime_partial_bytes=runtime_partial_bytes, missing=missing,
                             capabilities=ready,
                             running=running, port=port, pid=pid)

    def artifact_state(self) -> list[dict]:
        return [{'path': artifact.path, 'bytes': artifact.size,
                 'installed': self.layout.has_weight(artifact)}
                for artifact in self.all_files]

    def _enabled_capabilities(self) -> set[str]:
        state = _read_json(self.layout.state)
        ids = {item.id for item in self.capabilities}
        stored = state.get('enabledCapabilities')
        if stored is None and self.layout.shared:
            return set()
        if stored is None:
            return {capability for capability in ids
                    if self.capability_ready(capability, ())}
        return {capability for capability in stored if capability in ids}

    def _write_enabled(self, enabled: set[str]) -> None:
        state = _read_json(self.layout.state)
        state['enabledCapabilities'] = sorted(enabled)
        state['capabilities'] = sorted(enabled)
        self.layout.state.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')

    @staticmethod
    def _remove_partial(destination: Path) -> None:
        destination.with_name(destination.name + '.part').unlink(missing_ok=True)
        destination.with_name(destination.name + '.part.json').unlink(missing_ok=True)

    @staticmethod
    def _partial_size(destination: Path) -> int:
        try:
            part = destination.with_name(destination.name + '.part')
            return part.stat().st_size if part.is_file() else 0
        except OSError:
            return 0

    @classmethod
    def _remove_artifact(cls, destination: Path) -> None:
        destination.unlink(missing_ok=True)
        cls._remove_partial(destination)

    def uninstall(self, *, capabilities=None, models: bool = False,
                  framework: bool = False) -> InstallStatus:
        """Remove selected capabilities, all weights, or the inference runtime."""
        layout = self.layout
        layout.ensure()
        enabled = self._enabled_capabilities()
        if framework:
            if not layout.shared and (layout.root / 'runtime').exists():
                shutil.rmtree(layout.root / 'runtime')
            if layout.shared:
                enabled.clear()
            layout.runtime_state.unlink(missing_ok=True)
        if models:
            for artifact in self.all_files:
                self._remove_artifact(layout.models / artifact.path)
            enabled = set()
        elif capabilities:
            selected = set(capabilities)
            unknown = selected - {item.id for item in self.capabilities}
            if unknown:
                raise ValueError(f'unknown local H3 capability: {sorted(unknown)[0]}')
            remaining = enabled - selected
            needed = {artifact.path for capability in remaining
                      for artifact in next(item for item in self.capabilities
                                           if item.id == capability).artifacts}
            for capability in selected:
                for artifact in next(item for item in self.capabilities
                                     if item.id == capability).artifacts:
                    if artifact.path not in needed:
                        self._remove_artifact(layout.models / artifact.path)
            enabled = remaining
        broad = not models and not capabilities and not framework
        if broad:
            for artifact in self.all_files:
                self._remove_partial(layout.models / artifact.path)
        if (broad or framework) and not layout.shared:
            for artifact in catalog.RUNTIME_ARTIFACTS:
                self._remove_partial(layout.portable.parent / artifact.filename)
        self._write_enabled(enabled)
        self.clear_interrupted()
        return self.status()

    def install(self, *, accept_license: bool, capabilities=None, reference: bool = False,
                progress: Callable[[dict], None] | None = None,
                cancel: threading.Event | None = None) -> InstallStatus:
        with self._using_cancel(cancel) as active:
            return self._install(accept_license=accept_license, capabilities=capabilities,
                                 reference=reference, progress=progress, cancel=active)

    def _install(self, *, accept_license: bool, capabilities=None, reference: bool = False,
                 progress: Callable[[dict], None] | None = None,
                 cancel: threading.Event | None = None) -> InstallStatus:
        self._check_cancel(cancel)
        if not self.platform_ok:
            raise LocalH3Error('local_h3_platform')
        if not accept_license:
            raise LocalH3Error('local_h3_license')
        files = self.model_files(capabilities, reference)
        ready = self.runtime_ready()
        cached = runtime_space(self.layout.root, ready, self.layout.shared, cancel=cancel)['cachedBytes']
        require_space(*installation_space(
            self.layout.root, self.layout.models, files, ready, verify=True,
            runtime_cached=cached, runtime_dir=self.layout.shared, cancel=cancel))
        self._check_cancel(cancel)
        total = catalog.artifact_bytes(files)
        self.layout.ensure()
        state = _read_json(self.layout.state)
        state.pop('interrupted', None)
        state.pop('interruptedProgress', None)
        started = int(time.time())
        selected = list(capabilities) if capabilities else list(catalog.DEFAULT_CAPABILITIES)
        if reference and 'r2v' not in selected:
            selected.append('r2v')
        state.update({'startedAt': started, 'comfyuiVersion': catalog.COMFYUI_VERSION,
                      'capabilities': selected})

        def emit(step: str, **extra) -> None:
            state['step'] = step
            state.update(extra)
            self.layout.state.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
            if progress:
                progress({'step': step, **extra})

        emit('source')
        runtime = self.layout.runtime
        runtime.parent.mkdir(parents=True, exist_ok=True)
        lock = FileLock(str(runtime_lock_path(self.layout)))
        while True:
            self._check_cancel(cancel)
            try:
                lock.acquire(timeout=0.05)
                break
            except Timeout:
                continue
        try:
            runtime.mkdir(parents=True, exist_ok=True)
            if self.layout.shared and self.runtime_ready():
                self._require_clear_runtime_owner()
            if not self.runtime_ready():
                if self.layout.shared and self.layout.portable.exists():
                    from opendirector.local_h3.supervisor import Supervisor
                    if Supervisor.pids_in(self.layout.portable) != []:
                        raise local_error('local_runtime_in_use')
                if self.layout.shared:
                    self._write_runtime_owner()
                version = self.ensure_source()
                if version != catalog.COMFYUI_VERSION:
                    raise LocalH3Error('local_h3_source', detail=f'ComfyUI {version} != {catalog.COMFYUI_VERSION}')
                self._check_cancel(cancel)
                emit('environment')
                self.ensure_env()
                self._check_cancel(cancel)
            if self.layout.shared and self.runtime_ready():
                self._require_clear_runtime_owner()
        finally:
            lock.release()
        emit('weights', total=total, artifact='', downloaded=0, percent=0)
        self.ensure_models(capabilities=capabilities, reference=reference,
                           progress=lambda name, done, total: emit(
                               'weights', artifact=name, downloaded=done, total=total,
                               percent=round(done * 100 / total) if total else 0))
        self._check_cancel(cancel)
        state.update({'installedAt': int(time.time()), 'step': 'installed',
                      'downloaded': total, 'percent': 100,
                      'enabledCapabilities': sorted(self._enabled_capabilities() | set(selected))})
        self.layout.state.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        if progress:
            progress({'step': 'installed'})
        return self.status(capabilities=capabilities, reference=reference)

    @property
    def _runtime_owner_path(self) -> Path:
        return self.layout.runtime / 'runtime-owner.json'

    @property
    def _runtime_owner_invalid_path(self) -> Path:
        return self.layout.runtime / 'runtime-owner.invalid'

    @staticmethod
    def _runtime_owner_error(detail: str) -> LocalH3Error:
        return LocalH3Error('local_h3_source', detail=detail)

    def _runtime_owner_matches(self, path: Path) -> bool:
        owner = _read_json(path).get('root')
        if not isinstance(owner, str) or not owner:
            return False
        try:
            return Path(owner).resolve() == self.layout.root.resolve()
        except OSError:
            return Path(owner) == self.layout.root

    def _invalidate_runtime_owner(self) -> bool:
        if not self.layout.shared:
            return True
        self._runtime_owner_failed = True
        invalid = self._runtime_owner_invalid_path
        try:
            invalid.parent.mkdir(parents=True, exist_ok=True)
            invalid.write_text('invalid', encoding='utf-8')
        except OSError:
            return False
        return True

    def _clear_runtime_owner(self) -> bool:
        if not self.layout.shared:
            return True
        if not self._invalidate_runtime_owner():
            return False
        marker = self._runtime_owner_path
        try:
            marker.unlink(missing_ok=True)
        except OSError:
            self._invalidate_runtime_owner()
            return False
        if _entry_present(marker):
            self._invalidate_runtime_owner()
            return False
        invalid = self._runtime_owner_invalid_path
        try:
            invalid.unlink(missing_ok=True)
        except OSError:
            self._invalidate_runtime_owner()
            return False
        if _entry_present(invalid):
            self._invalidate_runtime_owner()
            return False
        self._runtime_owner_failed = False
        return True

    def _require_clear_runtime_owner(self) -> None:
        if not self._clear_runtime_owner():
            raise self._runtime_owner_error('shared runtime ownership marker could not be cleared')

    def _write_runtime_owner(self) -> None:
        if not self.layout.shared:
            return
        path = self._runtime_owner_path
        temporary = path.with_name(path.name + '.tmp')
        try:
            if not self._invalidate_runtime_owner():
                raise OSError('runtime owner invalidation marker could not be written')
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary.write_text(json.dumps({'root': str(self.layout.root)}, ensure_ascii=False),
                                 encoding='utf-8')
            temporary.replace(path)
            if not self._runtime_owner_matches(path):
                raise OSError('runtime owner marker verification failed')
            self._runtime_owner_invalid_path.unlink(missing_ok=True)
            if _entry_present(self._runtime_owner_invalid_path):
                raise OSError('runtime owner invalidation marker could not be cleared')
        except OSError as error:
            self._runtime_owner_failed = True
            self._invalidate_runtime_owner()
            try:
                path.unlink(missing_ok=True)
            except OSError:
                pass
            try:
                temporary.unlink(missing_ok=True)
            except OSError:
                pass
            raise self._runtime_owner_error(
                'shared runtime ownership marker could not be updated') from error
        self._runtime_owner_failed = False

    def _owns_runtime_partial(self, state: dict) -> bool:
        if not self.layout.shared:
            return True
        if self._runtime_owner_failed or _entry_present(self._runtime_owner_invalid_path):
            return False
        return self._runtime_owner_matches(self._runtime_owner_path)

    def clear_interrupted(self) -> None:
        state = _read_json(self.layout.state)
        keys = ('interrupted', 'interruptedProgress', 'step', 'artifact', 'downloaded', 'total', 'percent')
        if any(key in state for key in keys):
            for key in keys:
                state.pop(key, None)
            try:
                self.layout.state.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
            except OSError:
                pass

    def mark_interrupted(self, progress: dict | None = None) -> None:
        try:
            self.layout.state.parent.mkdir(parents=True, exist_ok=True)
            state = _read_json(self.layout.state)
            state['interrupted'] = True
            if progress:
                state['interruptedProgress'] = dict(progress)
            self.layout.state.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        except OSError:
            pass

    def _partial_progress(self, destination: Path, artifact: catalog.Artifact, *, step: str,
                          phase: str, label: str | None = None) -> dict | None:
        part = destination.with_name(destination.name + '.part')
        if not part.is_file():
            return None
        try:
            remaining = modelscope.remaining_bytes(destination, artifact.size, artifact.sha256)
        except OSError:
            return None
        done = max(0, artifact.size - remaining)
        total = artifact.size
        percent = min(100, done * 100 // total) if total else 0
        return {'step': step, 'phase': phase, 'artifact': label or artifact.path,
                'downloaded': done, 'total': total, 'percent': percent,
                'completedBytes': done, 'totalBytes': total}

    def scoped_model_files(self) -> list[catalog.Artifact]:
        state = _read_json(self.layout.state)
        selected: list[str] = []
        for key in ('capabilities', 'enabledCapabilities'):
            value = state.get(key)
            if isinstance(value, list):
                selected.extend(item for item in value if isinstance(item, str))
        if selected:
            try:
                return list(catalog.artifacts_for(selected))
            except ValueError:
                pass
        return list(self.model_files())

    def interrupted_progress(self) -> dict | None:
        layout = self.layout
        for artifact in self.scoped_model_files():
            progress = self._partial_progress(layout.models / artifact.path, artifact,
                                              step='weights', phase='downloading_weights')
            if progress:
                return progress
        state = _read_json(layout.state)
        runtime_signal = state.get('interrupted') is True or state.get('step') == 'source'
        if (not self.runtime_ready() and runtime_signal
                and self._owns_runtime_partial(state)):
            directory = layout.portable.parent
            for artifact in (EXTRACTOR, PORTABLE, MSVC):
                progress = self._partial_progress(directory / artifact.filename, artifact,
                                                  step='package', phase='downloading_package',
                                                  label=artifact.filename)
                if progress:
                    if not self._owns_runtime_partial(state):
                        break
                    return progress
        if state.get('interrupted') is True:
            progress = state.get('interruptedProgress')
            return dict(progress) if isinstance(progress, dict) else {'phase': 'waiting_runtime'}
        return None
