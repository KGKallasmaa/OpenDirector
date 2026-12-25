"""Windows image deployments using the managed ComfyUI installer and supervisor."""
import json
import threading
from functools import cached_property
from pathlib import Path

import httpx

from opendirector import local_hardware
from opendirector.domain.providers.local_models import local_error
from opendirector.local_download_sources import (
    ORIGINS, ArtifactRoute, ArtifactSource, config_root, hf_override, hub_offline, load_policy,
)
from opendirector.local_h3 import catalog, hardware, h3_image, moss
from opendirector.local_h3.client import ComfyUIClient
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error
from opendirector.local_h3.installer import Installer, _read_json, managed_runtime_root
from opendirector.local_h3.manager import LocalH3Manager
from opendirector.local_h3.supervisor import Running, Supervisor


class ComfyImageInstaller(Installer):
    common = ()
    verify_space_cache = True

    @staticmethod
    def _device() -> local_hardware.NvidiaGpu | None:
        devices = local_hardware.visible_gpus(local_hardware.nvidia_gpus() or ())
        return hardware.largest_gpu(tuple(
            gpu for gpu in devices
            if gpu.vram_mb > 0 and hardware._driver_major(gpu.driver) >= hardware.MIN_DRIVER_MAJOR
        ))

    def check_device(self) -> local_hardware.NvidiaGpu:
        device = self._device() if self.platform_ok else None
        if not device:
            raise local_error('local_moss_cuda')
        return device


class MossInstaller(ComfyImageInstaller):
    artifact_url = staticmethod(moss.url)

    @cached_property
    def profile(self) -> moss.MemoryProfile:
        saved = _read_json(self.layout.state).get('memoryProfile')
        if saved in moss.PROFILES:
            return moss.MemoryProfile(saved)
        device = self._device()
        return moss.MemoryProfile.for_device(device.vram_mb) if device else moss.MemoryProfile.BF16

    @property
    def all_files(self):
        return (*moss.ARTIFACTS, moss.INT8)

    @property
    def capabilities(self):
        return (catalog.Capability('t2i', self.profile.artifacts[:-1]),)

    def model_files(self, capabilities=None, reference=False):
        if capabilities and set(capabilities) == {'accelerated'}:
            return [moss.LORA]
        files = self.profile.artifacts
        return list(files if capabilities and 'accelerated' in capabilities else files[:-1])

    def scoped_model_files(self):
        state = _read_json(self.layout.state)
        if not any(key in state for key in ('memoryProfile', 'accelerated', 'capabilities')):
            return list(self.all_files)
        saved = state.get('memoryProfile')
        profile = moss.MemoryProfile(saved) if saved in moss.PROFILES else self.profile
        files = list(profile.artifacts)
        accelerated = state.get('accelerated')
        if accelerated is None:
            capabilities = state.get('capabilities')
            accelerated = 'accelerated' in capabilities if isinstance(capabilities, list) else True
        return files if accelerated is True else files[:-1]

    def installed_space_capabilities(self) -> list[str]:
        enabled = self._enabled_capabilities()
        stored = _read_json(self.layout.state).get('enabledCapabilities')
        installed = []
        if ('t2i' in enabled
                and all(self.layout.has_weight(item) for item in self.model_files(['t2i']))):
            installed.append('t2i')
        if (isinstance(stored, list) and 'accelerated' in stored
                and all(self.layout.has_weight(item)
                        for item in self.model_files(['t2i', 'accelerated']))):
            installed.append('accelerated')
        return installed

    def space_plan(self, files: list[catalog.Artifact], *,
                   capabilities: list[str] | tuple[str, ...] | None = None) -> dict[str, object]:
        selected = tuple(files)
        if capabilities is None:
            capabilities = ('t2i', 'accelerated') if any(
                item.path == moss.LORA.path for item in selected) else ('t2i',)
        installed = self.installed_space_capabilities()
        retained = list(selected)
        if 't2i' in installed:
            retained.extend(self.model_files(['t2i']))
        if 'accelerated' in installed:
            retained.append(moss.LORA)
        return hardware.artifact_space_plan(
            self.layout.root, self.layout.models, selected, retained=retained,
            runtime_ready=self.runtime_ready(), runtime_dir=self.layout.shared, verify=self.verify_space_cache,
            capabilities=capabilities, installed_capabilities=installed)

    def artifact_route(self, artifact):
        if hf_override() is not None:
            return None
        root = config_root()
        policy = load_policy(root)
        paths = moss.source_paths(artifact)
        sources = ('modelscope',) if hub_offline() else ('modelscope', 'huggingface')
        candidates = []
        seen = set()
        for name in sources:
            for index, endpoint in enumerate((ORIGINS[name], *policy.mirrors.get(name, ()))):
                url = endpoint.rstrip('/') + paths[name]
                if url in seen:
                    continue
                seen.add(url)
                candidates.append(ArtifactSource(name, url, mirror=index > 0))
        return ArtifactRoute(root, candidates, artifact.size, policy=policy, error_path=artifact.path)

    def check_device(self) -> local_hardware.NvidiaGpu:
        device = self._device() if self.platform_ok else None
        if not device:
            raise local_error('local_moss_cuda')
        return device

    def select_profile(self) -> None:
        self.profile = moss.MemoryProfile.for_device(self.check_device().vram_mb)


class H3ImageInstaller(ComfyImageInstaller):
    artifact_url = staticmethod(h3_image.url)
    all_files = h3_image.ARTIFACTS
    capabilities = tuple(catalog.Capability(key, h3_image.ARTIFACTS) for key in h3_image.CAPABILITIES)

    def model_files(self, capabilities=None, reference=False):
        return list(self.all_files)

    def space_plan(self, files, *, capabilities=None):
        installed = self._enabled_capabilities() if all(self.layout.has_weight(f) for f in files) else set()
        return hardware.artifact_space_plan(
            self.layout.root, self.layout.models, files, retained=files,
            runtime_ready=self.runtime_ready(), runtime_dir=self.layout.shared, verify=True,
            capabilities=capabilities or h3_image.CAPABILITIES, installed_capabilities=sorted(installed))

    def select_profile(self):
        self.check_device()


class ComfyImageManager(LocalH3Manager):
    installer: ComfyImageInstaller

    def __init__(self, root: Path | None = None):
        installer = self.installer_type(root or managed_runtime_root(self.folder))
        if root is None:
            installer.layout.select_runtime()
        supervisor = Supervisor(installer, port=self.port, extra_args_env=self.extra_args_env)
        super().__init__(installer=installer, supervisor=supervisor)

    @property
    def memory_profile(self) -> str:
        return self.installer.profile.value

    @property
    def accelerated(self) -> bool:
        return _read_json(self.layout.state).get('accelerated', True) is True

    @property
    def removed(self) -> bool:
        return _read_json(self.layout.state).get('enabledCapabilities') == []

    def set_accelerated(self, accelerated: bool) -> None:
        state = _read_json(self.layout.state)
        state['accelerated'] = accelerated is True
        self.layout.state.parent.mkdir(parents=True, exist_ok=True)
        temporary = self.layout.state.with_suffix('.tmp')
        temporary.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
        temporary.replace(self.layout.state)

    def remove(self, *, models: bool, framework: bool) -> None:
        self.uninstall(models=models, framework=framework)
        self.installer._write_enabled(set())

    def status(self, capabilities=None) -> dict:
        running = self.supervisor.running() if self.layout.root.is_dir() else None
        return self.installer.status(
            running=bool(running), port=running.port if running else None,
            pid=running.pid if running else None,
        ).as_dict()

    def client(self) -> ComfyUIClient:
        if not self.installer.platform_ok:
            raise local_error('local_moss_cuda')
        if not self.installer.status().installed:
            raise local_error('local_model_runtime')
        return super().client()

    def check_cuda(self, cancel: threading.Event | None = None) -> None:
        with self.installer._using_cancel(cancel):
            self.installer._check_cancel()
            try:
                self.installer._run([self.layout.python, '-s', '-c',
                                     'import torch, sys; sys.exit(0 if torch.cuda.is_available() else 1)'])
            except LocalH3Cancelled:
                raise
            except LocalH3Error as error:
                if error.code == 'local_model_cancel':
                    raise
                raise local_error('local_moss_cuda') from None
            except OSError:
                raise local_error('local_moss_cuda') from None

    def start(self, accelerated: bool | None = None, *,
              cancel: threading.Event | None = None) -> Running:
        if cancel is None:
            cancel = self.installer.cancel_event
        with self.installer._using_cancel(cancel):
            self.installer._check_cancel()
            mode = self.accelerated if accelerated is None else accelerated
            gpu = self.installer.check_device()
            self.installer._check_cancel()
            vram_args = self.launch_args(gpu)
            if not self.installer.status().installed:
                raise local_error('local_model_runtime')
            self.installer._check_cancel()
            if self.supervisor.running():
                if mode != self.accelerated:
                    raise local_error('local_model_busy')
                return self.supervisor.start(cuda_uuid=gpu.uuid, vram_args=vram_args)
            self.check_cuda()
            self.installer._check_cancel()
            if mode:
                try:
                    self.installer.ensure_models(capabilities=['accelerated'])
                except LocalH3Cancelled:
                    raise
                except LocalH3Error as error:
                    if error.code == 'local_model_cancel':
                        raise
                    raise local_error('local_model_download') from error
                except (OSError, httpx.HTTPError) as error:
                    raise local_error('local_model_download') from error
            self.installer._check_cancel()
            running = self.supervisor.start(cuda_uuid=gpu.uuid, vram_args=vram_args)
            try:
                state = _read_json(self.layout.state)
                state['accelerated'] = mode
                state['memoryProfile'] = self.memory_profile
                temporary = self.layout.state.with_suffix('.tmp')
                temporary.write_text(json.dumps(state), encoding='utf-8')
                temporary.replace(self.layout.state)
            except OSError:
                self.stop()
                raise local_error('local_model_state') from None
            return running

    def connection(self, capabilities=None, *, require_running=True) -> dict:
        running = self.supervisor.running()
        if not running:
            raise local_error('local_model_stopped')
        return {'kind': 'image', 'url': f'http://127.0.0.1:{running.port}', 'modelId': self.model.MODEL_ID,
                'localCapabilities': self.local_capabilities()}


class MossManager(ComfyImageManager):
    model = moss
    installer_type = MossInstaller
    folder = 'local-moss-sft'
    port = 18288
    extra_args_env = 'OPENDIRECTOR_LOCAL_MOSS_ARGS'

    def launch_args(self, gpu):
        profile = self.installer.profile
        if moss.MemoryProfile.for_device(gpu.vram_mb) != profile:
            raise local_error('local_model_runtime')
        return profile.vram_args

    def local_capabilities(self):
        return moss.capabilities(self.accelerated, self.memory_profile)


class H3ImageManager(ComfyImageManager):
    model = h3_image
    installer_type = H3ImageInstaller
    folder = 'local-minimax-image'
    port = 18388
    extra_args_env = None
    accelerated = False
    memory_profile = 'w4a8-int8'

    def launch_args(self, gpu):
        return ('--lowvram', '--disable-smart-memory')

    def local_capabilities(self):
        return list(h3_image.CAPABILITIES)
