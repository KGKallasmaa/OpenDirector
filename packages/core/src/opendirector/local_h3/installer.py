"""Install the managed ComfyUI runtime and its ModelScope weights."""
from __future__ import annotations

import asyncio
import errno
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable
from urllib.parse import urlsplit
from zipfile import ZipFile

import httpx
from filelock import FileLock

from opendirector import local_hardware
from opendirector.domain.providers.local_models import local_error
from opendirector.local_download_sources import ORIGINS, SourceRoute, config_root, hub_offline
from opendirector.local_h3 import catalog, modelscope
from opendirector.local_h3.errors import LocalH3Error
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


@dataclass
class InstallStatus:
    installed: bool
    root: str
    platform_ok: bool
    source_version: str | None
    env_ready: bool
    weights_ready: bool
    weights_bytes: int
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
        self.started = int(time.time() * 1000)
        self.last_progress = self.started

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
        if previous is None or done != previous[0] or total != previous[1]:
            self.last_progress = stamp
        self.previous = (done, total, now, started)
        snapshot = dict(completedBytes=done, totalBytes=total, sourceHost=self.index,
                        bytesPerSecond=speed, phaseStartedAt=started, lastProgressAt=self.last_progress,
                        sampledAt=stamp,
                        milestone='downloading_weights' if self.weight else 'downloading_package',
                        percent=min(100, done * 100 // total) if total else 0)
        if self.weight:
            snapshot.update(step='weights', phase='downloading_weights', artifact=self.weight,
                            downloaded=done, total=total)
        else:
            snapshot.update(step='package', phase='downloading_package', artifact=self.artifact,
                            fileHost=self.index,
                            milestone=('package_downloaded' if total and done >= total else 'downloading_package'))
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

    progress_keys = ('step', 'phase', 'phaseStartedAt', 'lastProgressAt', 'milestone', 'milestoneAt',
                     'artifact', 'sourceHost', 'fileHost', 'downloaded', 'total', 'percent',
                     'completedBytes', 'totalBytes', 'bytesPerSecond', 'sampledAt', 'completed', 'unit')
    phase_scoped = ('step', 'artifact', 'sourceHost', 'fileHost', 'downloaded', 'total', 'percent',
                    'completedBytes', 'totalBytes', 'bytesPerSecond', 'sampledAt', 'completed', 'unit')
    disk_full_output = re.compile(
        r'no space left on device|not enough (?:free )?space|disk (?:is )?full|insufficient disk space|\benospc\b',
        re.IGNORECASE,
    )

    def artifact_route(self, artifact: catalog.Artifact):
        return None

    def __init__(self, root: Path | None = None, *, client: httpx.Client | None = None):
        self.layout = Layout(Path(root) if root else default_root())
        if root is None:
            self.layout.select_runtime()
        self._client = client
        self.on_output: Callable[[str], None] | None = None
        self.transfer: DownloadTransfer | None = None
        self.source_host = ''
        self._active_state: dict | None = None
        self._active_progress: Callable[[dict], None] | None = None

    @property
    def platform_ok(self) -> bool:
        return catalog.supported_host(platform.system(), platform.machine())

    def _write_state(self, state: dict) -> None:
        path = self.layout.state
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_name(path.name + '.tmp')
        temporary.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        os.replace(temporary, path)

    def _phase_update(self, state: dict, phase: str, *, step: str | None = None,
                      milestone: str | None = None, extra: dict | None = None,
                      reset: bool = False) -> None:
        now = int(time.time() * 1000)
        changed = reset or state.get('phase') != phase
        if changed or not isinstance(state.get('phaseStartedAt'), int):
            state['phaseStartedAt'] = now
        state['phase'] = phase
        if changed:
            for key in self.phase_scoped:
                state.pop(key, None)
        if step is not None:
            state['step'] = step
        if milestone is not None:
            if reset or state.get('milestone') != milestone:
                state['milestoneAt'] = now
            state['milestone'] = milestone
        if extra:
            state.update({key: value for key, value in extra.items() if value is not None})
        state['lastProgressAt'] = now

    def progress_snapshot(self, state: dict | None = None) -> dict:
        value = state if state is not None else _read_json(self.layout.state)
        return {key: value[key] for key in self.progress_keys if key in value and value[key] is not None}

    def record_phase(self, phase: str, *, step: str | None = None, milestone: str | None = None,
                     progress: Callable[[dict], None] | None = None, reset: bool = False,
                     **extra) -> dict:
        state = self._active_state if self._active_state is not None else _read_json(self.layout.state)
        self._phase_update(state, phase, step=step, milestone=milestone, extra=extra, reset=reset)
        self._write_state(state)
        snapshot = self.progress_snapshot(state)
        callback = progress or (self._active_progress if self._active_state is not None else None)
        if callback:
            callback(snapshot)
        return snapshot

    def current_phase(self) -> str | None:
        phase = _read_json(self.layout.state).get('phase')
        return phase if isinstance(phase, str) and phase else None

    def reset_preflight_phase(self) -> None:
        path = self.layout.state
        if not path.exists():
            return
        state = _read_json(path)
        for key in ('errorCode', 'failureStage', 'failedAt'):
            state.pop(key, None)
        self._phase_update(state, 'checking_environment', milestone='checking_environment', reset=True)
        self._write_state(state)

    def failure_info(self) -> tuple[str | None, str | None]:
        state = _read_json(self.layout.state)
        code = state.get('errorCode')
        stage = state.get('failureStage')
        return (code if isinstance(code, str) and code else None,
                stage if isinstance(stage, str) and stage else None)

    def record_failure(self, code: str, stage: str | None = None) -> None:
        state = self._active_state if self._active_state is not None else _read_json(self.layout.state)
        now = int(time.time() * 1000)
        if not isinstance(state.get('phase'), str):
            state['phase'] = stage or 'checking_environment'
        state['errorCode'] = code
        state['failureStage'] = stage or state['phase']
        state['failedAt'] = now
        state['lastProgressAt'] = now
        self._write_state(state)

    def clear_failure(self) -> None:
        path = self.layout.state
        if not path.exists() and self._active_state is None:
            return
        state = self._active_state if self._active_state is not None else _read_json(path)
        changed = False
        for key in ('errorCode', 'failureStage', 'failedAt'):
            if key in state:
                state.pop(key, None)
                changed = True
        if changed:
            self._write_state(state)

    def _run(self, args, cwd: Path | None = None) -> str:
        env = {**os.environ, **self.layout.temporary_env(),
               'PYTHONIOENCODING': 'utf-8', 'PYTHONUNBUFFERED': '1'}
        detail = ''
        disk_full = False
        with subprocess.Popen([str(item) for item in args], cwd=str(cwd) if cwd else None,
                              stdout=subprocess.PIPE, stderr=subprocess.STDOUT, stdin=subprocess.DEVNULL,
                              encoding='utf-8', errors='replace', env=env) as process:
            for line in process.stdout:
                if line.strip():
                    detail = line.strip()
                    if self.disk_full_output.search(detail):
                        disk_full = True
                    if self.on_output:
                        self.on_output(line.rstrip())
        if process.returncode:
            if disk_full:
                raise OSError(errno.ENOSPC, detail or 'No space left on device')
            raise LocalH3Error('local_h3_python', detail=detail or f'exit {process.returncode}')
        return detail

    def _from_source(self, route, transfer):
        while True:
            try:
                endpoint = asyncio.run(route.select())
            except httpx.HTTPError as error:
                sample = getattr(route, 'sample', '') or ''
                path = (getattr(route, 'error_path', '')
                        or urlsplit(sample).path.rsplit('/', 1)[-1] or type(error).__name__)
                raise LocalH3Error('local_h3_download', path=path) from error
            self.source_host = source_host(endpoint)
            try:
                if self.on_output and self.source_host:
                    label = getattr(route, 'current_name', '') or getattr(route, 'name', '')
                    self.on_output(f'{label} · {self.source_host}')
                return transfer(endpoint)
            except (LocalH3Error, httpx.HTTPError):
                route.failed()
                if getattr(route, 'retry', False):
                    continue
                raise
            finally:
                self.source_host = ''

    def _package(self, client, prefix, artifact, directory):
        url = prefix + artifact.path
        target = directory / artifact.filename
        self.record_phase('downloading_package', step='source', milestone='downloading_package',
                          artifact=artifact.filename)
        self.transfer = DownloadTransfer(url)
        completed = False
        try:
            modelscope.download(client, url, target, size=artifact.size, sha256=artifact.sha256,
                                progress=self.transfer.update)
            completed = True
        except httpx.HTTPError as error:
            raise LocalH3Error('local_h3_download', path=artifact.filename) from error
        finally:
            self.transfer = None
        if completed:
            self.record_phase('downloading_package', step='source', milestone='package_downloaded',
                              artifact=artifact.filename)
        return target

    def ensure_source(self) -> str:
        layout = self.layout
        if self.runtime_ready():
            return self._version()
        directory = layout.portable.parent
        directory.mkdir(parents=True, exist_ok=True)
        route = SourceRoute(config_root(), 'comfyui-portable', '/' + ORIGINS['github'] + PORTABLE.path)

        def portable(endpoint):
            prefix = ORIGINS['github']
            if endpoint != ORIGINS['comfyui-portable']:
                prefix = endpoint + '/' + prefix
            return (self._package(client, prefix, EXTRACTOR, directory),
                    self._package(client, prefix, PORTABLE, directory))

        try:
            client, owned = self._client_or_new()
            try:
                extractor, package = self._from_source(route, portable)
                wheel = self._from_source(
                    SourceRoute(config_root(), 'pypi', ORIGINS['pypi'] + MSVC.path),
                    lambda prefix: self._package(client, prefix, MSVC, directory))
            finally:
                if owned:
                    client.close()
            self.record_phase('extracting_environment', step='source', milestone='package_downloaded',
                              artifact=package.name)
            with tempfile.TemporaryDirectory(dir=directory) as stage:
                self._run([extractor, 'x', '-y', '-bsp0', '-o' + stage, package])
                bundle = Path(stage) / 'ComfyUI_windows_portable'
                if not (bundle / 'ComfyUI/main.py').is_file() or not (bundle / 'python_embeded/python.exe').is_file():
                    raise LocalH3Error('local_h3_source', detail=package.name)
                self.record_phase('installing_dependencies', step='source', milestone='installing_dependencies',
                                  artifact=wheel.name)
                with ZipFile(wheel) as archive:
                    for name in MSVC_LIBRARIES:
                        data = archive.read('msvc_runtime-14.51.36231.data/data/' + name)
                        (bundle / 'python_embeded' / name).write_bytes(data)
                previous = Path(stage) / 'incomplete'
                if layout.portable.exists():
                    layout.portable.rename(previous)
                try:
                    bundle.rename(layout.portable)
                except OSError:
                    if previous.exists():
                        previous.rename(layout.portable)
                    raise
            package.unlink(missing_ok=True)
            wheel.unlink(missing_ok=True)
            self.record_phase('checking_environment', step='source', milestone='environment_extracted')
            return self._version()
        except OSError as error:
            if error.errno == errno.ENOSPC:
                raise
            raise LocalH3Error('local_h3_source', detail=type(error).__name__) from error
        except httpx.HTTPError as error:
            raise LocalH3Error('local_h3_download', path='source') from error

    def ensure_runtime(self, progress: Callable[[str], None] | None = None) -> str:
        runtime = self.layout.runtime
        runtime.parent.mkdir(parents=True, exist_ok=True)
        with FileLock(str(runtime_lock_path(self.layout)), timeout=900, thread_local=False):
            runtime.mkdir(parents=True, exist_ok=True)
            if self.runtime_ready():
                self.record_phase('checking_environment', step='installed',
                                  milestone='environment_ready', reset=True)
                if progress:
                    progress('installed')
                return self._version()
            self.record_phase('checking_environment', step='source',
                              milestone='checking_environment', reset=True)
            if progress:
                progress('source')
            if self.layout.shared and self.layout.portable.exists():
                from opendirector.local_h3.supervisor import Supervisor
                if Supervisor.pids_in(self.layout.portable) != []:
                    raise local_error('local_runtime_in_use')
            version = self.ensure_source()
            if version != catalog.COMFYUI_VERSION:
                raise LocalH3Error('local_h3_source', detail=f'ComfyUI {version} != {catalog.COMFYUI_VERSION}')
            self.record_phase('checking_environment', step='environment', milestone='checking_environment')
            if progress:
                progress('environment')
            if not self.env_ready():
                self.ensure_env()
            if not self.runtime_ready():
                raise LocalH3Error('local_h3_python', detail='runtime readiness check failed')
            self.record_phase('checking_environment', step='installed', milestone='environment_ready')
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
        self.record_phase('checking_environment', step='environment', milestone='checking_environment')
        marker = self.layout.portable / 'ready'
        marker.unlink(missing_ok=True)
        self._run([self.layout.python, '-s', '-X', 'utf8', '-c',
                   'import torch, torchvision, torchaudio; print(torch.__version__, torch.version.cuda)'])
        marker.touch()
        self.record_phase('checking_environment', step='environment', milestone='environment_ready')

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
                      progress: Callable[[str, int, int], None] | None = None) -> dict[str, str]:
        layout = self.layout
        layout.models.mkdir(parents=True, exist_ok=True)
        client, owned = self._client_or_new()
        try:
            files = self.model_files(capabilities, reference)
            total = sum(artifact.size for artifact in files)
            finished = 0
            results = {}
            routes = {}
            for artifact in files:
                url = self.artifact_url(artifact)
                offset = finished

                def report(done: int, _size: int, *, name=artifact.path, base=offset) -> None:
                    if progress:
                        progress(name, base + done, total)

                destination = layout.models / artifact.path
                existing = layout.weight(artifact)
                if modelscope.verify(existing, artifact.size, artifact.sha256):
                    remember_verified_weight(existing, artifact)
                    report(artifact.size, artifact.size)
                    results[artifact.path] = 'reused'
                else:
                    report(0, artifact.size)
                    remaining = modelscope.remaining_bytes(destination, artifact.size, artifact.sha256)
                    require_space(layout.models, local_hardware.disk_free_bytes(layout.models), remaining)
                    route = self.artifact_route(artifact)
                    if route is not None:
                        def transfer(url):
                            meter = DownloadTransfer(url, weight=artifact.path)

                            def update(done, size):
                                meter.update(offset + done, total)
                                self.transfer = meter
                                report(done, size)

                            try:
                                return modelscope.download(
                                    client, url, destination, size=artifact.size,
                                    sha256=artifact.sha256, progress=update)
                            finally:
                                self.transfer = None
                        results[artifact.path] = self._from_source(route, transfer)
                        remember_verified_weight(destination, artifact)
                        finished += artifact.size
                        continue
                    name = 'huggingface' if url.startswith(ORIGINS['huggingface'] + '/') else 'modelscope'
                    if name == 'huggingface' and hub_offline():
                        raise LocalH3Error('local_h3_download', path=artifact.path)
                    suffix = url.removeprefix(ORIGINS[name])
                    if name not in routes:
                        routes[name] = SourceRoute(config_root(), name, suffix)

                    def transfer(endpoint):
                        meter = DownloadTransfer(endpoint + suffix, weight=artifact.path)

                        def update(done, size):
                            meter.update(offset + done, total)
                            self.transfer = meter
                            report(done, size)

                        try:
                            return modelscope.download(client, endpoint + suffix, destination,
                                                       size=artifact.size, sha256=artifact.sha256, progress=update)
                        finally:
                            self.transfer = None

                    results[artifact.path] = self._from_source(routes[name], transfer)
                    remember_verified_weight(destination, artifact)
                finished += artifact.size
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
        for artifact in self.all_files:
            weight_path = self.layout.models / artifact.path
            if weight_path.is_file():
                weights_bytes += weight_path.stat().st_size
        enabled = self._enabled_capabilities()
        ready = {item.id: item.id in enabled and self.capability_ready(item.id, files)
                 for item in self.capabilities}
        available = not missing if capabilities or reference else any(ready.values())
        installed = source_version == catalog.COMFYUI_VERSION and self.env_ready() and available
        return InstallStatus(installed=installed, root=str(self.layout.root),
                             platform_ok=self.platform_ok, source_version=source_version,
                             env_ready=self.env_ready(), weights_ready=not missing,
                             weights_bytes=weights_bytes, missing=missing,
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
                (layout.models / artifact.path).unlink(missing_ok=True)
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
                        (layout.models / artifact.path).unlink(missing_ok=True)
            enabled = remaining
        self._write_enabled(enabled)
        return self.status()

    def install(self, *, accept_license: bool, capabilities=None, reference: bool = False,
                progress: Callable[[dict], None] | None = None) -> InstallStatus:
        if not self.platform_ok:
            raise LocalH3Error('local_h3_platform')
        if not accept_license:
            raise LocalH3Error('local_h3_license')
        files = self.model_files(capabilities, reference)
        self.reset_preflight_phase()
        ready = self.runtime_ready()
        cached = runtime_space(self.layout.root, ready, self.layout.shared)['cachedBytes']
        require_space(*installation_space(
            self.layout.root, self.layout.models, files, ready, verify=True,
            runtime_cached=cached, runtime_dir=self.layout.shared))
        total = catalog.artifact_bytes(files)
        state = _read_json(self.layout.state)
        started = int(time.time())
        selected = list(capabilities) if capabilities else list(catalog.DEFAULT_CAPABILITIES)
        if reference and 'r2v' not in selected:
            selected.append('r2v')
        for key in (*self.phase_scoped, 'phase', 'phaseStartedAt', 'lastProgressAt',
                    'milestone', 'milestoneAt', 'errorCode', 'failureStage', 'failedAt'):
            state.pop(key, None)
        state.update({'startedAt': started, 'comfyuiVersion': catalog.COMFYUI_VERSION,
                      'capabilities': selected})

        def emit(phase: str, *, step: str, milestone: str, **extra) -> None:
            self._phase_update(state, phase, step=step, milestone=milestone, extra=extra)
            self._write_state(state)
            if progress:
                progress(self.progress_snapshot(state))

        self._active_state = state
        self._active_progress = progress
        try:
            emit('checking_environment', step='source', milestone='checking_environment')
            self.layout.ensure()
            runtime = self.layout.runtime
            runtime.parent.mkdir(parents=True, exist_ok=True)
            with FileLock(str(runtime_lock_path(self.layout))):
                runtime.mkdir(parents=True, exist_ok=True)
                if not self.runtime_ready():
                    if self.layout.shared and self.layout.portable.exists():
                        from opendirector.local_h3.supervisor import Supervisor
                        if Supervisor.pids_in(self.layout.portable) != []:
                            raise local_error('local_runtime_in_use')
                    version = self.ensure_source()
                    if version != catalog.COMFYUI_VERSION:
                        raise LocalH3Error('local_h3_source', detail=f'ComfyUI {version} != {catalog.COMFYUI_VERSION}')
                    emit('checking_environment', step='environment', milestone='checking_environment')
                    self.ensure_env()
            emit('checking_environment', step='environment', milestone='environment_ready')
            emit('downloading_weights', step='weights', milestone='downloading_weights',
                 total=total, artifact='', downloaded=0, percent=0)
            self.ensure_models(capabilities=capabilities, reference=reference,
                               progress=lambda name, done, total: emit(
                                   'downloading_weights', step='weights', milestone='downloading_weights',
                                   artifact=name, downloaded=done, total=total,
                                   percent=round(done * 100 / total) if total else 0))
            state.update({'installedAt': int(time.time()),
                          'enabledCapabilities': sorted(self._enabled_capabilities() | set(selected))})
            emit('finalizing_download', step='installed', milestone='installation_complete',
                 downloaded=total, percent=100)
            return self.status(capabilities=capabilities, reference=reference)
        finally:
            self._active_state = None
            self._active_progress = None
