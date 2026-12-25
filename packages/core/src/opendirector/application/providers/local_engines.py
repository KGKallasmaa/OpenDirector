import asyncio
import inspect
import json
import logging
import os
import shutil
import stat
import threading
from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field
from filelock import FileLock, Timeout

from .deployment_logs import DeploymentLogs
from opendirector.application.providers.local_models import LocalModels
from opendirector.domain.providers.local_catalog import ActionName, Recipe, model_library
from opendirector.domain.providers.local_models import CachedWeight, local_error
from opendirector.domain.projects import ProjectError
from opendirector.local_h3 import catalog, h3_image, moss
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error
from opendirector.local_h3.installer import runtime_lock_path
from opendirector.local_h3.manager import LocalH3Manager
from opendirector.local_h3.moss_runtime import ComfyImageManager
from opendirector.workspace_directories import is_reparse_or_link


logger = logging.getLogger(__name__)
CANCEL_TIMEOUT = 30.0


def _remove_readonly(func, target, _):
    os.chmod(target, stat.S_IWRITE)
    func(target)


class DeploymentControl(BaseModel):
    model_config = ConfigDict(extra='forbid', strict=True)
    recipeId: str = Field(min_length=1, max_length=200)
    deploymentId: str = Field(min_length=1, max_length=200)
    action: Literal['start', 'stop']


@dataclass(frozen=True, kw_only=True)
class LocalAction:
    action: ActionName
    deployment_id: str | None = None
    capabilities: tuple[str, ...] = ()
    accept_license: bool = False
    models: bool = False
    framework: bool = False
    accelerated: bool | None = None


class Engine(Protocol):
    catalog_revision: int

    async def execute(self, recipe: Recipe, command: LocalAction) -> None: ...

    def recipe_for_config(self, config: dict[str, object]) -> str | None: ...

    def recipes(self) -> list[Recipe]: ...

    async def deployment(self, recipe_id: str) -> dict[str, object] | None: ...

    def directories(self) -> dict[str, str]: ...


class LocalEngines:
    def __init__(self, *engines: Engine) -> None:
        self.engines = engines

    @property
    def catalog_revision(self) -> int:
        return sum(engine.catalog_revision for engine in self.engines)

    def job_metadata(self, config: dict[str, object]) -> dict[str, str]:
        matches = [(engine, key) for engine in self.engines if (key := engine.recipe_for_config(config))]
        if not matches:
            return {}
        engine, key = matches[0]
        owner, recipe = self.resolve(key)
        if len(matches) != 1 or owner is not engine or recipe.model_id != config['modelId']:
            raise local_error('local_model_recipe')
        return {'localEngine': recipe.engine, 'localRecipeId': key}

    def library(self) -> dict[str, object]:
        return {'models': model_library(recipe for engine in self.engines for recipe in engine.recipes())}

    def frameworks(self) -> list[dict[str, object]]:
        merged = {}
        for engine in self.engines:
            statuses = getattr(engine, 'frameworks', None)
            if not statuses:
                continue
            for item in statuses():
                framework_id = item['id']
                if framework_id not in merged:
                    merged[framework_id] = dict(item)
                    continue
                current = merged[framework_id]
                current['supported'] = bool(current.get('supported') or item.get('supported'))
                if item.get('installed'):
                    current.update(installed=True, installing=False, progress=None,
                                   state='installed', error=None)
                elif item.get('installing') and not current.get('installed'):
                    current.update(installing=True, state=item.get('state'),
                                   progress=item.get('progress') or current.get('progress'))
                if not current.get('error') and item.get('error'):
                    current['error'] = item.get('error')
                if not current.get('directory') and item.get('directory'):
                    current['directory'] = item.get('directory')
                if not current.get('version') and item.get('version'):
                    current['version'] = item.get('version')
        return list(merged.values())

    def _framework_engines(self, framework_id: str) -> list[object]:
        found = []
        for engine in self.engines:
            statuses = getattr(engine, 'frameworks', None)
            if statuses and any(item['id'] == framework_id for item in statuses()):
                found.append(engine)
        return found

    def _framework_status(self, framework_id: str) -> dict[str, object] | None:
        return next((item for item in self.frameworks() if item['id'] == framework_id), None)

    def _framework_groups(self, framework_id: str) -> list[list[tuple[object, dict[str, object]]]]:
        groups: dict[object, list[tuple[object, dict[str, object]]]] = {}
        for engine in self._framework_engines(framework_id):
            status = next(item for item in engine.frameworks() if item['id'] == framework_id)
            directory = status.get('directory')
            key = (os.path.normcase(os.path.abspath(str(directory)))
                   if directory else f'engine:{id(engine)}')
            groups.setdefault(key, []).append((engine, status))
        return list(groups.values())

    async def install_framework(self, framework_id: str) -> dict[str, object]:
        groups = self._framework_groups(framework_id)
        if not groups:
            raise local_error('local_model_recipe', 404)
        status = self._framework_status(framework_id)
        if status is None or not status['supported']:
            raise local_error('local_model_platform')
        engines = self._framework_engines(framework_id)
        if any(getattr(engine, 'installing', False) for engine in engines):
            raise local_error('local_framework_busy')
        for group in groups:
            if all(item['installed'] or item['installing'] for _, item in group):
                continue
            owner = next((engine for engine, _ in group if hasattr(engine, 'install_framework')), None)
            if owner is None:
                raise local_error('local_model_recipe', 404)
            result = owner.install_framework(framework_id)
            if inspect.isawaitable(result):
                await result
        return self._framework_status(framework_id) or status

    async def remove_framework(self, framework_id: str) -> dict[str, object]:
        groups = self._framework_groups(framework_id)
        status = self._framework_status(framework_id)
        if not groups or status is None:
            raise local_error('local_model_recipe', 404)
        if not status['supported']:
            raise local_error('local_model_platform')
        engines = self._framework_engines(framework_id)
        if any(getattr(engine, 'framework_busy', lambda _: False)(framework_id) for engine in engines):
            raise local_error('local_framework_busy')
        for group in groups:
            owner = next((engine for engine, _ in group if hasattr(engine, 'remove_framework')), None)
            if owner is None:
                raise local_error('local_model_recipe', 404)
            result = owner.remove_framework(framework_id)
            if inspect.isawaitable(result):
                await result
        return self._framework_status(framework_id) or status

    async def snapshot(self) -> dict[str, object]:
        recipes = []
        deployments = []
        directories = {}
        for engine in self.engines:
            for recipe in engine.recipes():
                recipes.append(recipe)
                if not recipe.platform_supported:
                    continue
                directories[getattr(engine, 'directory_key', recipe.engine)] = engine.directories()
                record = await engine.deployment(recipe.id)
                if record:
                    deployments.append(record)
        return {'library': model_library(recipes), 'deployments': deployments, 'directories': directories,
                'frameworks': self.frameworks()}

    @staticmethod
    def public_record(record: dict[str, object]) -> dict[str, object]:
        return {key: record[key] for key in ('id', 'recipeId', 'state', 'installed', 'errorCode', 'capabilities', 'configId')
                if key in record}

    async def inventory(self) -> dict[str, object]:
        snapshot = await self.snapshot()
        return {'models': snapshot['library'],
                'deployments': [self.public_record(item) for item in snapshot['deployments']]}

    async def control(self, value: DeploymentControl) -> dict[str, object]:
        record = await self.deployment(value.recipeId)
        if not record or not record['installed'] or record['id'] != value.deploymentId:
            raise local_error('local_model_recipe')
        result = await self.execute(value.recipeId, LocalAction(action=value.action, deployment_id=value.deploymentId))
        deployment = result['deployment']
        return {'deployment': self.public_record(deployment) if deployment else None}

    async def logs(self, recipe_id, attempt, cursors, previous):
        engine, recipe = self.resolve(recipe_id)
        if not recipe.platform_supported:
            raise local_error('local_model_recipe', 404)
        source = DeploymentLogs(engine.directories()['logs'], recipe.id, comfy=recipe.engine == 'comfyui')
        return await asyncio.to_thread(source.read, attempt, cursors, previous)

    def resolve(self, recipe_id: str) -> tuple[Engine, Recipe]:
        matches = [(engine, recipe) for engine in self.engines for recipe in engine.recipes()
                   if recipe.id == recipe_id]
        if len(matches) != 1:
            raise local_error('local_model_recipe', 404)
        return matches[0]

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        engine, recipe = self.resolve(recipe_id)
        if not recipe.platform_supported:
            return None
        return await engine.deployment(recipe.id)

    async def execute(self, recipe_id: str, command: LocalAction) -> dict[str, dict[str, object] | None]:
        engine, recipe = self.resolve(recipe_id)
        if not recipe.platform_supported:
            raise local_error('local_model_recipe', 409)
        if command.accelerated is not None and (
            command.action not in ('start', 'deploy') or not recipe.acceleration
        ):
            raise local_error('local_model_recipe', 422)
        if (command.action not in recipe.actions
                or not set(command.capabilities).issubset(recipe.capabilities)
                or command.action != 'remove' and (command.models or command.framework)
                or command.action != 'deploy' and command.accept_license
                or command.action in ('start', 'stop', 'restart') and command.capabilities):
            raise local_error('local_model_recipe', 422)
        await engine.execute(recipe, command)
        return {'deployment': await engine.deployment(recipe_id)}


class OmniEngine:
    def __init__(self, service: LocalModels) -> None:
        self.service = service
        self.other_platform_recipes = getattr(service.backend, 'other_platform_recipes', ())

    @property
    def catalog_revision(self) -> int:
        return self.service.catalog_revision

    def recipe_for_config(self, config: dict[str, object]) -> str | None:
        record = self.service.for_config(config['id'])
        return record['recipeId'] if record else None

    def directories(self) -> dict[str, str]:
        return {'runtime': str(self.service.backend.root), 'weights': str(self.service.backend.cache),
                'logs': str(self.service.backend.root / 'logs')}

    def recipes(self) -> list[Recipe]:
        recipes = []
        for item in (*self.service.recipes.values(), *self.other_platform_recipes):
            is_local = item['id'] in self.service.recipes
            if is_local and 'optionalAdapter' in item:
                acceleration = self.service.backend.acceleration(item)
            else:
                acceleration = None
            adapter_bytes = item['optionalAdapter']['bytes'] if acceleration == 'missing' else 0
            recipes.append(Recipe(id=item['id'], model_id=item['modelId'], name=item['name'], kind=item['kind'],
                   engine='vllm-omni', backend=item.get('backend', 'metal'), capabilities=(item['operation'],),
                   actions=('deploy', 'start', 'stop', 'restart', 'remove'),
                   requirement=item.get('requirement', 'macOS 15+ · Apple Silicon · Python 3.12'),
                   setup=item.get('setup', 'standard'),
                   platform_supported=is_local and self.service.device['supported'],
                   download_bytes=item['downloadBytes'] + adapter_bytes, adapter_bytes=adapter_bytes,
                   dependencies=tuple(dep['modelId'] for dep in item.get('dependencies', ())),
                   acceleration=acceleration,
                    experimental=item['experimental'], reference_audio=item['referenceAudio']))
        return recipes

    def _host_backend(self) -> str:
        first = next(iter(self.service.recipes.values()), {})
        return first.get('backend', 'metal')

    def frameworks(self) -> list[dict[str, object]]:
        result = {}
        runtime = self.service.catalog.get('runtime', {})
        version = (runtime.get('versions') or {}).get('vllm-omni') or runtime.get('id')
        for recipe in self.recipes():
            framework_id = f'{recipe.engine}-{recipe.backend}'
            if framework_id in result:
                continue
            host = recipe.backend == self._host_backend()
            supported = host and bool(self.service.device.get('supported'))
            state = self.service.runtime_state if supported else 'unavailable'
            installed = supported and state == 'ready'
            installing = supported and state == 'preparing'
            result[framework_id] = {
                'id': framework_id, 'engine': 'vllm-omni', 'backend': recipe.backend,
                'name': 'vLLM-Omni', 'version': version,
                'requirement': recipe.requirement, 'supported': supported,
                'installed': installed, 'installing': installing, 'state': state,
                'progress': self.service.runtime_progress if supported else None,
                'error': self.service.runtime_error if supported else None,
                'directory': str(self.service.backend.runtime) if supported else None,
            }
        return list(result.values())

    def framework_busy(self, framework_id: str) -> bool:
        status = next((item for item in self.frameworks() if item['id'] == framework_id), None)
        return bool(status and status['supported'] and self.service.runtime_busy())

    async def install_framework(self, framework_id: str) -> dict[str, object] | None:
        status = next((item for item in self.frameworks() if item['id'] == framework_id), None)
        if status is None:
            raise local_error('local_model_recipe', 404)
        if not status['supported']:
            raise local_error('local_model_platform')
        await self.service.install_runtime()
        return next((item for item in self.frameworks() if item['id'] == framework_id), None)

    async def remove_framework(self, framework_id: str) -> dict[str, object] | None:
        status = next((item for item in self.frameworks() if item['id'] == framework_id), None)
        if status is None:
            raise local_error('local_model_recipe', 404)
        if not status['supported']:
            raise local_error('local_model_platform')
        await self.service.remove_runtime()
        return next((item for item in self.frameworks() if item['id'] == framework_id), None)

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        return next((record for record in self.service.deployments()
                     if record['recipeId'] == recipe_id), None)

    async def execute(self, recipe: Recipe, command: LocalAction) -> None:
        if command.models or command.framework or command.accept_license or command.capabilities:
            raise local_error('local_model_recipe', 422)
        if command.action == 'deploy':
            if command.deployment_id is not None:
                raise local_error('local_model_recipe', 422)
            await self.service.deploy(recipe.id, accelerated=command.accelerated)
            return
        key = command.deployment_id
        if not key or self.service.record(key)['recipeId'] != recipe.id:
            raise local_error('local_model_recipe', 404)
        if command.action == 'start':
            await self.service.start_deployment(key, accelerated=command.accelerated)
        elif command.action == 'restart':
            await self.service.restart(key)
        elif command.action == 'stop':
            await self.service.stop(key)
        elif command.action == 'remove':
            await self.service.remove(key)


class ComfyEngine:
    kind = 'video'

    def __init__(self, manager: LocalH3Manager, host: LocalModels) -> None:
        self.manager = manager
        self.logs = DeploymentLogs(manager.layout.logs, getattr(self, 'directory_key', 'comfyui-h3-lite'), comfy=True)
        manager.installer.on_output = self.logs.append_runtime_line
        self.catalog_revision = 0
        self.device = host.device
        self.configs = host.configs
        self.busy = host.busy
        self.worker: threading.Thread | None = None
        self.runtime_worker: threading.Thread | None = None
        self.runtime_failure: str | None = None
        self.runtime_stage: str | None = None
        self._runtime_cancel: threading.Event | None = None
        self.failure: str | None = None
        self.cancel_event: threading.Event | None = None
        self._cancelling = False
        self._cancelled = False
        self._cancel_progress: dict[str, object] | None = None
        self._state_lock = threading.RLock()
        self._deployment_active = False
        self._runtime_active = False
        self.lock = asyncio.Lock()

    def directories(self) -> dict[str, str]:
        return {'runtime': str(self.manager.layout.runtime), 'weights': str(self.manager.layout.models),
                'logs': str(self.manager.layout.logs)}

    def recipes(self) -> list[Recipe]:
        return [catalog.library_recipe(system=self.device['platform'], arch=self.device['arch'])]

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        if self.installing:
            progress = await asyncio.to_thread(self.progress)
            return {'id': recipe_id, 'recipeId': recipe_id, 'installed': False,
                    'state': 'cancelling' if self._cancelling else 'downloading',
                    'progress': progress}
        status = await asyncio.to_thread(self.manager.status)
        capabilities = [key for key, enabled in status['capabilities'].items() if enabled]
        progress = None
        interrupted = None
        if not self.failure:
            if self._cancelled:
                progress = self._cancel_progress or await asyncio.to_thread(
                    self.manager.installer.interrupted_progress)
            else:
                interrupted = await asyncio.to_thread(self.manager.installer.interrupted_progress)
        if self.failure:
            state = 'failed'
        elif status['running']:
            state = 'running'
        elif self._cancelled or interrupted:
            state = 'cancelled'
            if not self._cancelled:
                progress = interrupted
        elif not capabilities and (self.manager.layout.shared or not status['env_ready']) and not status['weights_bytes']:
            return None
        else:
            state = 'stopped'
        record = {'id': recipe_id, 'recipeId': recipe_id, 'installed': status['installed'],
                  'state': state, 'errorCode': self.failure_code,
                  'capabilities': capabilities, 'totalBytes': status['weights_bytes']}
        if progress:
            record['progress'] = progress
        return record

    @property
    def failure_code(self) -> str | None:
        if self.failure in ('local_runtime_in_use', 'local_model_cancel'):
            return self.failure
        return 'local_model_download' if self.failure else None

    @property
    def installing(self) -> bool:
        with self._state_lock:
            return self._deployment_active or (self.worker is not None and self.worker.is_alive())

    @property
    def cancelling(self) -> bool:
        return self.installing and self._cancelling

    @property
    def cancelled(self) -> bool:
        return self._cancelled and not self.installing

    def install_state(self) -> str | None:
        if self.installing:
            return 'cancelling' if self._cancelling else 'running'
        if self.failure:
            return 'failed'
        if self._cancelled:
            return 'cancelled'
        try:
            if self.manager.installer.interrupted_progress():
                return 'cancelled'
        except OSError:
            pass
        return None

    @property
    def framework_id(self) -> str:
        recipes = self.recipes()
        return f'comfyui-{recipes[0].backend if recipes else "cuda"}'

    @property
    def runtime_installing(self) -> bool:
        with self._state_lock:
            return self._runtime_active or (self.runtime_worker is not None and self.runtime_worker.is_alive())

    def _framework_progress(self) -> dict[str, object] | None:
        installer = self.manager.installer
        transfer = installer.transfer_for(self._runtime_cancel)
        if transfer is None and self.runtime_installing:
            transfer = installer.transfer_for(None)
        if transfer is not None:
            return transfer.snapshot or {'phase': 'downloading_package'}
        if self.runtime_stage == 'environment':
            return {'phase': 'checking_environment'}
        if self.runtime_stage == 'source':
            return {'phase': 'downloading_package'}
        if self.installing and not installer.runtime_ready():
            return self.progress()
        return None

    def frameworks(self) -> list[dict[str, object]]:
        recipes = self.recipes()
        if not recipes:
            return []
        recipe = recipes[0]
        installer = self.manager.installer
        installed = installer.runtime_ready()
        installing = bool(self.runtime_installing or (self.installing and not installed))
        state = ('installed' if installed else 'failed' if self.runtime_failure else
                 'preparing' if installing else 'not_installed')
        return [{
            'id': self.framework_id, 'engine': 'comfyui', 'backend': recipe.backend,
            'name': 'ComfyUI', 'version': catalog.COMFYUI_VERSION,
            'requirement': recipe.requirement, 'supported': recipe.platform_supported,
            'installed': installed, 'installing': installing, 'state': state,
            'progress': self._framework_progress() if installing else None,
            'error': self.runtime_failure, 'directory': str(installer.layout.runtime),
        }]

    def framework_busy(self, framework_id: str) -> bool:
        if framework_id != self.framework_id:
            return False
        if self.installing or self.runtime_installing:
            return True
        if self.manager.supervisor.running() is not None:
            return True
        pids = self.manager.supervisor.pids_in(self.manager.installer.layout.portable)
        if pids is None or any(pid != os.getpid() for pid in pids):
            return True
        return any(self.busy(item['id']) for item in self.configs.list()
                   if item.get('protocol') == 'comfyui' and item.get('kind') == self.kind)

    def install_framework(self, framework_id: str) -> dict[str, object] | None:
        if framework_id != self.framework_id:
            raise local_error('local_model_recipe', 404)
        recipe = self.recipes()[0]
        if not recipe.platform_supported:
            raise local_error('local_model_platform')
        with self._state_lock:
            if self.runtime_installing:
                return next((item for item in self.frameworks() if item['id'] == framework_id), None)
            if self.installing:
                raise local_error('local_framework_busy')
            if self.manager.installer.runtime_ready():
                return next((item for item in self.frameworks() if item['id'] == framework_id), None)
            runtime_cancel = threading.Event()
            self._runtime_cancel = runtime_cancel
            self._runtime_active = True
            self.runtime_failure = None
            self.runtime_stage = 'source'

            def run() -> None:
                try:
                    with self.manager.installer._using_cancel(runtime_cancel):
                        self.manager.installer.ensure_runtime(
                            progress=lambda step: setattr(self, 'runtime_stage', step))
                except Exception as error:
                    logger.exception('ComfyUI framework installation failed')
                    code = error.code if isinstance(error, LocalH3Error) else type(error).__name__
                    self.runtime_failure = {
                        'local_h3_download': 'local_model_download',
                        'local_h3_source': 'local_model_runtime',
                        'local_h3_python': 'local_model_runtime',
                        'local_h3_space': 'local_model_disk',
                    }.get(code, code)
                finally:
                    with self._state_lock:
                        self.runtime_stage = None
                        self._runtime_active = False
                        if self._runtime_cancel is runtime_cancel:
                            self._runtime_cancel = None

            worker = threading.Thread(target=run, name='local-comfy-runtime', daemon=True)
            self.runtime_worker = worker
            try:
                worker.start()
            except BaseException:
                self._runtime_active = False
                self._runtime_cancel = None
                self.runtime_stage = None
                raise
        return next((item for item in self.frameworks() if item['id'] == framework_id), None)

    def remove_framework(self, framework_id: str) -> dict[str, object] | None:
        if framework_id != self.framework_id:
            raise local_error('local_model_recipe', 404)
        recipe = self.recipes()[0]
        if not recipe.platform_supported:
            raise local_error('local_model_platform')
        if self.framework_busy(framework_id):
            raise local_error('local_framework_busy')
        runtime = self.manager.installer.layout.runtime
        if runtime.exists() or runtime.is_symlink():
            lock_path = runtime_lock_path(self.manager.installer.layout)
            try:
                lock = FileLock(str(lock_path), timeout=0, thread_local=False)
                lock.acquire(timeout=0)
            except Timeout:
                raise local_error('local_framework_busy') from None
            try:
                if self.framework_busy(framework_id):
                    raise local_error('local_framework_busy')
                if is_reparse_or_link(runtime) or not runtime.is_dir():
                    raise OSError('runtime path is not a directory')
                shutil.rmtree(runtime, onerror=_remove_readonly)
            except OSError as error:
                logger.exception('Unable to remove shared ComfyUI framework')
                raise local_error('local_model_runtime') from error
            finally:
                lock.release()
        self.runtime_failure = None
        self.runtime_stage = None
        return next((item for item in self.frameworks() if item['id'] == framework_id), None)

    def progress(self) -> dict[str, object] | None:
        installer = self.manager.installer
        owner = self.cancel_event if self.installing else None
        transfer = installer.transfer_for(owner)
        if transfer is not None:
            return dict(transfer.snapshot) if transfer.snapshot else {'step': 'dependencies', 'phase': 'installing_dependencies',
                                         'sourceHost': transfer.index}
        try:
            value = json.loads(installer.layout.state.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return None
        progress = {key: value[key] for key in ('step', 'artifact', 'downloaded', 'total', 'percent') if key in value}
        if host := installer.source_host_for(owner):
            progress['sourceHost'] = host
        return progress

    def _capture_progress(self) -> dict[str, object] | None:
        try:
            value = self.progress()
            return dict(value) if isinstance(value, dict) else None
        except Exception:
            return None

    def _clear_cancelled(self) -> None:
        self._cancelled = False
        self._cancelling = False
        self._cancel_progress = None
        try:
            self.manager.installer.clear_interrupted()
        except OSError:
            pass

    def _mark_success(self) -> None:
        self.failure = None
        self._clear_cancelled()

    def _mark_cancelled(self, progress: dict[str, object] | None = None) -> None:
        self.failure = None
        self._cancelled = True
        self._cancelling = False
        actual = None
        try:
            actual = self.manager.installer.interrupted_progress()
        except OSError:
            pass
        self._cancel_progress = actual or progress or self._cancel_progress or self._capture_progress()
        try:
            self.manager.installer.mark_interrupted(self._cancel_progress)
        except OSError:
            pass
        self.logs.mark('stopped')
        self.catalog_revision += 1

    def _mark_failure(self, failure: str, log_error: str) -> None:
        self.failure = failure
        self._cancelled = False
        self._cancelling = False
        self._cancel_progress = None
        self.logs.mark('failed', error=log_error)

    def recipe_for_config(self, config: dict[str, object]) -> str | None:
        if (config.get('protocol') == 'comfyui' and config.get('kind') == 'video'
                and config.get('modelId') == catalog.MODEL_ID and config.get('localCapabilities')
                and urlsplit(config['url']).hostname == '127.0.0.1'):
            return self.recipes()[0].id
        return None

    def connections(self) -> list[dict[str, object]]:
        return [item for item in self.configs.list() if self.recipe_for_config(item)]

    def active_busy(self) -> bool:
        return any(
            self.busy(item['id']) for item in self.configs.list()
            if item['protocol'] == 'comfyui' and item['kind'] == self.kind
            and (self.kind == 'video' or not item.get('modelId') or item['modelId'] == self.model.MODEL_ID)
        )

    def check_idle(self) -> None:
        if self.installing or self.active_busy():
            raise local_error('local_model_busy')

    def check_active(self) -> None:
        if self.active_busy():
            raise local_error('local_model_busy')

    def install_runtime(self, capabilities: list[str] | None,
                        cancel: threading.Event | None = None) -> None:
        self.logs.mark('environment', begin=True)
        last = None

        def progress(event):
            nonlocal last
            step = event['step']
            artifact = event.get('artifact', '')
            key = (step, artifact, event.get('percent', 0) // 5)
            if key == last:
                return
            if step == 'weights':
                if not last or last[0] != step:
                    self.logs.mark('download')
                self.logs.append_runtime_line(f"weights {artifact} {event['downloaded']}/{event['total']} B")
            else:
                self.logs.append_runtime_line(f'ComfyUI {catalog.COMFYUI_VERSION} [{step}]')
            last = key

        try:
            self.manager.installer.install(accept_license=True, capabilities=capabilities,
                                           progress=progress, cancel=cancel)
        except LocalH3Cancelled:
            raise
        except Exception as error:
            code = error.code if isinstance(error, LocalH3Error) else type(error).__name__
            self.logs.append_runtime_line(f'ERROR [{code}]')
            raise

    def _reserve_deployment(self) -> None:
        with self._state_lock:
            if self.installing:
                raise local_error('local_model_busy')
            self._deployment_active = True

    def _release_deployment(self) -> None:
        with self._state_lock:
            self._deployment_active = False

    def _new_cancel_event(self) -> threading.Event:
        event = threading.Event()
        self.cancel_event = event
        self.manager.installer.cancel_event = event
        self._cancelling = False
        self._cancelled = False
        self._cancel_progress = None
        try:
            self.manager.installer.clear_interrupted()
        except OSError:
            pass
        return event

    def begin_install(self, accept_license: bool, capabilities: list[str]) -> dict[str, bool]:
        if not accept_license:
            error = LocalH3Error('local_h3_license')
            raise ProjectError(str(error), 409, code=error.code)
        if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
            raise local_error('local_model_recipe', 422)
        self._reserve_deployment()
        try:
            self.failure = None
            event = self._new_cancel_event()

            def run() -> None:
                try:
                    self.install_runtime(capabilities or None, cancel=event)
                    if event.is_set():
                        raise LocalH3Cancelled()
                    self.register_connection(None, True)
                    self._mark_success()
                    self.logs.mark('stopped')
                except LocalH3Cancelled:
                    self._mark_cancelled()
                except Exception as error:
                    logger.exception('H3 installation or registration failed')
                    if isinstance(error, LocalH3Error) and error.code == 'local_model_cancel':
                        self._mark_failure('local_model_cancel', 'local_model_cancel')
                    elif getattr(error, 'code', None) == 'local_runtime_in_use':
                        self._mark_failure('local_runtime_in_use', 'local_runtime_in_use')
                    else:
                        self._mark_failure(str(error), 'local_model_download')
                finally:
                    self._cancelling = False
                    if self.manager.installer.cancel_event is event:
                        self.manager.installer.cancel_event = None
                    self._release_deployment()

            self.worker = threading.Thread(target=run, name='local-h3-install', daemon=True)
            self.worker.start()
        except BaseException:
            self._release_deployment()
            raise
        return {'started': True}

    async def connect(self, capabilities: list[str] | None, allow_stopped: bool) -> dict[str, object]:
        self.check_idle()
        return await asyncio.to_thread(self.register_connection, capabilities, allow_stopped)

    def register_connection(self, capabilities: list[str] | None, allow_stopped: bool) -> dict[str, object]:
        try:
            value = self.manager.connection(capabilities, require_running=not allow_stopped)
        except LookupError:
            error = LocalH3Error('local_h3_not_running')
            raise ProjectError(str(error), 409, code=error.code) from None
        if not value['localCapabilities']:
            error = LocalH3Error('local_h3_not_installed')
            raise ProjectError(str(error), 409, code=error.code)
        existing = next(iter(self.connections()), None)
        saved = self.configs.save(value['kind'], value['url'], value['modelId'], '',
                                 existing['id'] if existing else None, connection_type='self_hosted',
                                 protocol='comfyui', auth_mode='none', local_capabilities=value['localCapabilities'])
        self.catalog_revision += 1
        return saved

    async def _cancel_install(self) -> dict[str, object]:
        worker = self.worker
        event = self.cancel_event
        self._cancelling = True
        if self._cancel_progress is None:
            self._cancel_progress = await asyncio.to_thread(self._capture_progress)
        if event is not None:
            event.set()
        try:
            if event is not None:
                await asyncio.to_thread(self.manager.installer.terminate_active, event)
        except Exception:
            logger.warning('Unable to terminate the active local model installer process', exc_info=True)
        if worker is not None:
            await asyncio.to_thread(worker.join, CANCEL_TIMEOUT)
            if worker.is_alive():
                self._cancelling = False
                raise local_error('local_model_cancel', 409)
        self._cancelling = False
        if self.failure == 'local_model_cancel':
            raise local_error('local_model_cancel', 409)
        if self._cancelled:
            self.catalog_revision += 1
            return {'stopped': True, 'cancelled': True}
        if self.failure:
            return {'stopped': False, 'failed': True}
        stopped = await asyncio.to_thread(self.manager.stop)
        self.logs.mark('stopped')
        self.catalog_revision += 1
        self._clear_cancelled()
        return {'stopped': stopped}

    async def perform(self, command: LocalAction) -> dict[str, object]:
        async with self.lock:
            capabilities = list(command.capabilities)
            try:
                if command.action == 'stop':
                    self.check_active()
                    if self.installing:
                        return await self._cancel_install()
                    stopped = await asyncio.to_thread(self.manager.stop)
                    self.logs.mark('stopped')
                    self.catalog_revision += 1
                    return {'stopped': stopped}
                self.check_idle()
                if command.action == 'deploy':
                    return self.begin_install(command.accept_license, capabilities)
                if command.action in ('start', 'restart'):
                    if command.action == 'restart':
                        await asyncio.to_thread(self.manager.stop)
                        self.catalog_revision += 1
                    self.logs.mark('start', begin=True)
                    try:
                        running = await asyncio.to_thread(self.manager.start)
                        await self.connect(None, False)
                    except Exception:
                        self.logs.mark('failed', error='local_model_start')
                        raise
                    self.failure = None
                    self._clear_cancelled()
                    self.logs.mark('service')
                    return {'pid': running.pid, 'port': running.port}
                if command.action != 'remove' or not (capabilities or command.models or command.framework):
                    raise local_error('local_model_recipe', 422)
                if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
                    raise local_error('local_model_recipe', 422)
                value = await asyncio.to_thread(self.manager.uninstall, capabilities or None,
                                                models=command.models, framework=command.framework)
                self.failure = None
                self._clear_cancelled()
                if not any(value.capabilities.values()) or command.framework:
                    for item in self.connections():
                        self.configs.delete(item['id'])
                        self.catalog_revision += 1
                elif self.connections():
                    await self.connect(None, True)
                result = value.as_dict()
                result['install'] = {'running': False, 'error': None, 'progress': self.progress()}
                return result
            except LocalH3Error as error:
                raise ProjectError(str(error), error.status, code=error.code) from None

    async def execute(self, recipe: Recipe, command: LocalAction) -> None:
        if command.action != 'deploy' and command.deployment_id != recipe.id:
            raise local_error('local_model_recipe', 404)
        if command.action == 'deploy' and command.deployment_id is not None:
            raise local_error('local_model_recipe', 404)
        await self.perform(command)


class ComfyImageEngine(ComfyEngine):
    kind = 'image'
    manager: ComfyImageManager
    install_accelerated = True

    def cached_weight(self) -> CachedWeight | None:
        if not self.recipes() or not self.manager.layout.models.is_dir():
            return None
        status = self.manager.installer.status()
        if not status.weights_bytes:
            return None
        return CachedWeight(modelId=self.model.MODEL_ID, revision=self.model.REVISION,
                            path=str(self.manager.layout.models), bytes=status.weights_bytes,
                            complete=status.weights_ready, recipeIds=[self.directory_key],
                            inUse=self.installing or not self.manager.removed, cleanupAvailable=True)

    async def remove_cached_weight(self) -> None:
        async with self.lock:
            self.check_idle()
            weight = await asyncio.to_thread(self.cached_weight)
            if not weight:
                raise local_error('local_weights_changed')
            if weight.inUse or self.connections():
                raise local_error('local_weights_busy')
            await asyncio.to_thread(self.manager.remove, models=True, framework=False)

    def recipe_for_config(self, config: dict[str, object]) -> str | None:
        if (config.get('protocol') == 'comfyui' and config.get('kind') == 'image'
                and config.get('modelId') == self.model.MODEL_ID and 't2i' in (config.get('localCapabilities') or [])
                and urlsplit(config['url']).hostname == '127.0.0.1' and self.recipes()):
            return self.directory_key
        return None

    def _normalize_progress(self, progress: dict[str, object]) -> dict[str, object]:
        step = progress.get('step')
        if step == 'weights':
            progress.update(phase='downloading_weights', completedBytes=progress.get('downloaded'),
                            totalBytes=progress.get('total'))
        elif step == 'package':
            progress.setdefault('phase', 'downloading_package')
            progress.setdefault('completedBytes', progress.get('downloaded'))
            progress.setdefault('totalBytes', progress.get('total'))
        return progress

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        if not self.installing and not self.failure and not self._cancelled and self.manager.removed:
            if not await asyncio.to_thread(self.manager.installer.interrupted_progress):
                return None
        record = await super().deployment(recipe_id)
        if record:
            if record['state'] == 'running':
                record['state'] = 'ready'
            record['accelerated'] = self.install_accelerated if self.installing else self.manager.accelerated
            record['configId'] = next((item['id'] for item in self.connections()), None)
            if self.failure:
                record.update(state='failed', errorCode=self.failure)
            if progress := record.get('progress'):
                progress = dict(progress)
                if record['state'] in ('cancelling', 'cancelled'):
                    record['progress'] = self._normalize_progress(progress)
                else:
                    step = progress.get('step')
                    if step == 'weights':
                        progress.update(phase='downloading_weights', completedBytes=progress.get('downloaded'),
                                        totalBytes=progress.get('total'))
                    elif step == 'package':
                        record['state'] = 'downloading'
                    elif step == 'dependencies':
                        record['state'] = 'preparing'
                    elif step == 'installed':
                        record.update(state='starting', progress={'phase': 'launching_process'})
                    else:
                        record.update(state='preparing', progress={'phase': 'creating_environment',
                                                                  'sourceHost': progress.get('sourceHost', '')})
                    record['progress'] = progress
        return record

    def install(self, accelerated: bool, cancel: threading.Event | None = None) -> None:
        cancel = cancel if cancel is not None else self.cancel_event
        with self._state_lock:
            self._deployment_active = True
        try:
            capabilities = list(self.recipes()[0].capabilities)
            if accelerated:
                capabilities.append('accelerated')
            self.install_runtime(capabilities, cancel=cancel)
            if cancel is not None and cancel.is_set():
                raise LocalH3Cancelled()
            self.logs.mark('start')
            self.start_and_connect(accelerated, cancel)
        except LocalH3Cancelled:
            self._mark_cancelled()
        except Exception as error:
            logger.exception('%s installation or startup failed', self.directory_key)
            if isinstance(error, ProjectError):
                failure = error.code
            elif getattr(error, 'code', None) == 'local_model_cancel':
                failure = 'local_model_cancel'
            else:
                failure = {'local_h3_space': 'local_model_disk', 'local_h3_source': 'local_model_runtime',
                           'local_h3_python': 'local_model_runtime'}.get(getattr(error, 'code', None), 'local_model_download')
            self._mark_failure(failure, failure)
        finally:
            self._cancelling = False
            if cancel is not None and self.manager.installer.cancel_event is cancel:
                self.manager.installer.cancel_event = None
            self._release_deployment()

    def start_and_connect(self, accelerated: bool | None,
                          cancel: threading.Event | None = None) -> None:
        if cancel is not None and cancel.is_set():
            raise LocalH3Cancelled()
        try:
            with self.manager.installer._using_cancel(cancel):
                self.manager.start(accelerated)
            if cancel is not None and cancel.is_set():
                self.manager.stop()
                raise LocalH3Cancelled()
            self.logs.mark('service')
            try:
                self.register_connection(None, False)
            except Exception:
                self.manager.stop()
                raise
            self.failure = None
            self._clear_cancelled()
        except LocalH3Cancelled:
            raise
        except LocalH3Error as error:
            if error.code == 'local_model_cancel':
                raise
            raise local_error('local_model_start') from error
        except OSError as error:
            raise local_error('local_model_start') from error

    async def execute(self, recipe: Recipe, command: LocalAction) -> None:
        if command.deployment_id != (None if command.action == 'deploy' else recipe.id):
            raise local_error('local_model_recipe', 404)
        if command.action == 'stop':
            await self.perform(command)
            return
        async with self.lock:
            self.check_idle()
            if command.action == 'remove':
                try:
                    await asyncio.to_thread(self.manager.remove, models=command.models, framework=command.framework)
                except LocalH3Error as error:
                    raise ProjectError(str(error), error.status, code=error.code) from None
                for item in self.connections():
                    self.configs.delete(item['id'])
                    self.catalog_revision += 1
                self.failure = None
                self._clear_cancelled()
                return
            if command.action == 'deploy':
                self._reserve_deployment()
                try:
                    if await asyncio.to_thread(self.manager.supervisor.running):
                        raise local_error('local_model_busy')
                    await asyncio.to_thread(self.manager.installer.select_profile)
                    self.failure = None
                    event = self._new_cancel_event()
                    self.install_accelerated = bool(recipe.acceleration) and command.accelerated is not False
                    if bool(recipe.acceleration):
                        try:
                            await asyncio.to_thread(self.manager.set_accelerated, self.install_accelerated)
                        except OSError as error:
                            raise local_error('local_model_state') from error
                    self.worker = threading.Thread(target=self.install, args=(self.install_accelerated, event),
                                                   name=f'{recipe.id}-install', daemon=True)
                    self.worker.start()
                except BaseException:
                    self._release_deployment()
                    raise
                return
            if command.action == 'restart':
                await asyncio.to_thread(self.manager.stop)
            self.logs.mark('start', begin=True)
            try:
                await asyncio.to_thread(self.start_and_connect, command.accelerated)
            except Exception:
                self.logs.mark('failed', error='local_model_start')
                raise


class MossEngine(ComfyImageEngine):
    model = moss
    directory_key = moss.RECIPE_ID

    def recipes(self) -> list[Recipe]:
        if not catalog.supported_host(self.device['platform'], self.device['arch']):
            return []
        return [Recipe(
            id=moss.RECIPE_ID, model_id=moss.MODEL_ID, name='MOSS-Image-SFT', kind='image',
            engine='comfyui', backend='cuda', capabilities=('t2i',), acceleration='available',
            actions=('deploy', 'start', 'stop', 'restart', 'remove'), platform_supported=True,
            requirement='Windows x64 · NVIDIA CUDA', download_bytes=catalog.artifact_bytes(self.manager.installer.profile.artifacts),
            memory_profile=self.manager.memory_profile,
            adapter_bytes=moss.LORA.size,
        )]


class H3ImageEngine(ComfyImageEngine):
    model = h3_image
    directory_key = h3_image.RECIPE_ID

    def recipes(self) -> list[Recipe]:
        if not catalog.supported_host(self.device['platform'], self.device['arch']):
            return []
        return [Recipe(
            id=self.directory_key, model_id=self.model.MODEL_ID, name='MiniMax-H3-Image', kind='image',
            engine='comfyui', backend='cuda', capabilities=h3_image.CAPABILITIES,
            actions=('deploy', 'start', 'stop', 'restart', 'remove'), platform_supported=True,
            requirement='Windows x64 · NVIDIA CUDA', download_bytes=catalog.artifact_bytes(h3_image.ARTIFACTS),
            experimental=True,
        )]
