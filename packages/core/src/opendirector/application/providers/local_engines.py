import asyncio
import json
import logging
import threading
from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field

from .deployment_logs import DeploymentLogs
from opendirector.application.providers.local_models import LocalModels
from opendirector.domain.providers.local_catalog import ActionName, Recipe, model_library
from opendirector.domain.providers.local_models import CachedWeight, local_error
from opendirector.domain.projects import ProjectError
from opendirector.local_h3 import catalog, h3_image, moss
from opendirector.local_h3.errors import LocalH3Error
from opendirector.local_h3.manager import LocalH3Manager
from opendirector.local_h3.moss_runtime import ComfyImageManager


logger = logging.getLogger(__name__)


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
        return {'library': model_library(recipes), 'deployments': deployments, 'directories': directories}

    @staticmethod
    def public_record(record: dict[str, object]) -> dict[str, object]:
        return {key: record[key] for key in ('id', 'recipeId', 'state', 'installed', 'errorCode', 'capabilities',
                                             'configId', 'attempt', 'statusRevision')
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
        self.failure: str | None = None
        self.lock = asyncio.Lock()
        self._transition: dict[str, object] | None = None
        self._attempt, self._status_revision = self._load_revision()
        self._observed_signature: str | None = None

    def _revision_path(self):
        return self.manager.root / 'local-engine-revision.json'

    def _load_revision(self) -> tuple[int, int]:
        try:
            value = json.loads(self._revision_path().read_text(encoding='utf-8'))
            return max(0, int(value.get('attempt', 0))), max(0, int(value.get('statusRevision', 0)))
        except (OSError, ValueError, TypeError, AttributeError):
            return 0, 0

    def _persist_revision(self) -> None:
        try:
            path = self._revision_path()
            path.parent.mkdir(parents=True, exist_ok=True)
            temporary = path.with_name(path.name + '.tmp')
            temporary.write_text(json.dumps({'attempt': self._attempt, 'statusRevision': self._status_revision}),
                                  encoding='utf-8')
            temporary.replace(path)
        except (OSError, ValueError, TypeError):
            logger.warning('Unable to persist local engine revision counters', exc_info=True)

    def _begin_attempt(self) -> None:
        self._attempt += 1
        self._status_revision += 1
        self._observed_signature = None
        self._persist_revision()

    def _begin_transition(self, state: str, *, installed: bool, progress: dict[str, object] | None = None) -> None:
        self._transition = {'state': state, 'installed': installed, 'progress': progress}
        self._begin_attempt()

    def directories(self) -> dict[str, str]:
        return {'runtime': str(self.manager.layout.runtime), 'weights': str(self.manager.layout.models),
                'logs': str(self.manager.layout.logs)}

    def recipes(self) -> list[Recipe]:
        return [catalog.library_recipe(system=self.device['platform'], arch=self.device['arch'])]

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        record = await self._deployment(recipe_id)
        if record is None:
            self._observed_signature = None
            return None
        signature = json.dumps(record, sort_keys=True, default=str)
        if signature != self._observed_signature:
            self._observed_signature = signature
            self._status_revision += 1
            self._persist_revision()
        record['attempt'] = self._attempt
        record['statusRevision'] = self._status_revision
        return record

    async def _deployment(self, recipe_id: str) -> dict[str, object] | None:
        if self._transition is not None and not self.installing:
            return {'id': recipe_id, 'recipeId': recipe_id,
                    'installed': self._transition.get('installed', True),
                    'state': self._transition['state'], 'errorCode': None,
                    'progress': self._transition.get('progress')}
        if self.installing:
            progress = await asyncio.to_thread(self.progress)
            return {'id': recipe_id, 'recipeId': recipe_id, 'installed': False,
                    'state': 'downloading',
                    'progress': progress}
        status = await asyncio.to_thread(self.manager.status)
        capabilities = [key for key, enabled in status['capabilities'].items() if enabled]
        if not self.failure and not capabilities and (self.manager.layout.shared or not status['env_ready']) and not status['weights_bytes']:
            return None
        if status['running']:
            state = 'running'
        elif self.failure:
            state = 'failed'
        else:
            state = 'stopped'
        return {'id': recipe_id, 'recipeId': recipe_id, 'installed': status['installed'],
                'state': state, 'errorCode': self.failure_code if state == 'failed' else None,
                'capabilities': capabilities, 'totalBytes': status['weights_bytes']}

    @property
    def failure_code(self) -> str | None:
        if self.failure in ('local_runtime_in_use', 'local_model_start'):
            return self.failure
        return 'local_model_download' if self.failure else None

    @property
    def installing(self) -> bool:
        return self.worker is not None and self.worker.is_alive()

    def progress(self) -> dict[str, object] | None:
        transfer = self.manager.installer.transfer
        if transfer is not None:
            return dict(transfer.snapshot) if transfer.snapshot else {'step': 'dependencies', 'phase': 'installing_dependencies',
                                         'sourceHost': transfer.index}
        try:
            value = json.loads(self.manager.installer.layout.state.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return None
        progress = {key: value[key] for key in ('step', 'artifact', 'downloaded', 'total', 'percent') if key in value}
        if host := self.manager.installer.source_host:
            progress['sourceHost'] = host
        return progress

    def recipe_for_config(self, config: dict[str, object]) -> str | None:
        if (config.get('protocol') == 'comfyui' and config.get('kind') == 'video'
                and config.get('modelId') == catalog.MODEL_ID and config.get('localCapabilities')
                and urlsplit(config['url']).hostname == '127.0.0.1'):
            return self.recipes()[0].id
        return None

    def connections(self) -> list[dict[str, object]]:
        return [item for item in self.configs.list() if self.recipe_for_config(item)]

    def check_idle(self) -> None:
        if self.installing or any(
            self.busy(item['id']) for item in self.configs.list()
            if item['protocol'] == 'comfyui' and item['kind'] == self.kind
            and (self.kind == 'video' or not item.get('modelId') or item['modelId'] == self.model.MODEL_ID)
        ):
            raise local_error('local_model_busy')

    def install_runtime(self, capabilities: list[str] | None) -> None:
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
            self.manager.installer.install(accept_license=True, capabilities=capabilities, progress=progress)
        except Exception as error:
            code = error.code if isinstance(error, LocalH3Error) else type(error).__name__
            self.logs.append_runtime_line(f'ERROR [{code}]')
            raise

    def begin_install(self, accept_license: bool, capabilities: list[str]) -> dict[str, bool]:
        if not accept_license:
            error = LocalH3Error('local_h3_license')
            raise ProjectError(str(error), 409, code=error.code)
        if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
            raise local_error('local_model_recipe', 422)
        self.failure = None
        self._begin_transition('preparing', installed=False, progress={'phase': 'resolving_files'})

        def run() -> None:
            self._transition = None
            try:
                self.install_runtime(capabilities or None)
                self.register_connection(None, True)
                self.logs.mark('stopped')
            except Exception as error:
                logger.exception('H3 installation or registration failed')
                self.failure = error.code if getattr(error, 'code', None) == 'local_runtime_in_use' else str(error)
                self.logs.mark('failed', error=self.failure_code)

        self.worker = threading.Thread(target=run, name='local-h3-install', daemon=True)
        try:
            self.worker.start()
        except Exception:
            self._transition = None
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

    async def perform(self, command: LocalAction) -> dict[str, object]:
        async with self.lock:
            self.check_idle()
            capabilities = list(command.capabilities)
            try:
                if command.action == 'deploy':
                    return self.begin_install(command.accept_license, capabilities)
                if command.action in ('start', 'restart'):
                    self.failure = None
                    self._begin_transition('starting', installed=True,
                                           progress={'phase': 'launching_process'})
                    try:
                        try:
                            if command.action == 'restart':
                                await asyncio.to_thread(self.manager.stop)
                                self.catalog_revision += 1
                            self.logs.mark('start', begin=True)
                            running = await asyncio.to_thread(self.manager.start)
                            await self.connect(None, False)
                        except Exception:
                            self.failure = 'local_model_start'
                            self.logs.mark('failed', error='local_model_start')
                            raise
                        self.logs.mark('service')
                        return {'pid': running.pid, 'port': running.port}
                    finally:
                        self._transition = None
                if command.action == 'stop':
                    self._transition = {'state': 'stopping', 'installed': True, 'progress': None}
                    try:
                        stopped = await asyncio.to_thread(self.manager.stop)
                        self.logs.mark('stopped')
                        self.catalog_revision += 1
                        return {'stopped': stopped}
                    finally:
                        self._transition = None
                if command.action != 'remove' or not (capabilities or command.models or command.framework):
                    raise local_error('local_model_recipe', 422)
                if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
                    raise local_error('local_model_recipe', 422)
                self._transition = {'state': 'stopping', 'installed': True, 'progress': None}
                try:
                    value = await asyncio.to_thread(self.manager.uninstall, capabilities or None,
                                                    models=command.models, framework=command.framework)
                    self.failure = None
                    if not any(value.capabilities.values()) or command.framework:
                        for item in self.connections():
                            self.configs.delete(item['id'])
                            self.catalog_revision += 1
                    elif self.connections():
                        await self.connect(None, True)
                    result = value.as_dict()
                    result['install'] = {'running': False, 'error': None, 'progress': self.progress()}
                    return result
                finally:
                    self._transition = None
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

    async def _deployment(self, recipe_id: str) -> dict[str, object] | None:
        if self._transition is None and not self.installing and not self.failure and self.manager.removed:
            return None
        record = await super()._deployment(recipe_id)
        if record:
            if self._transition is not None and not self.installing:
                record['accelerated'] = self.install_accelerated if self._transition.get('state') == 'preparing' else self.manager.accelerated
                record['configId'] = next((item['id'] for item in self.connections()), None)
                return record
            if record['state'] == 'running':
                record['state'] = 'ready'
            record['accelerated'] = self.install_accelerated if self.installing else self.manager.accelerated
            record['configId'] = next((item['id'] for item in self.connections()), None)
            if self.failure:
                record.update(state='failed', errorCode=self.failure)
            if progress := record.get('progress'):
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
        return record

    def install(self, accelerated: bool) -> None:
        self._transition = None
        try:
            capabilities = list(self.recipes()[0].capabilities)
            if accelerated:
                capabilities.append('accelerated')
            self.install_runtime(capabilities)
            self.logs.mark('start')
            self.start_and_connect(accelerated)
        except Exception as error:
            logger.exception('%s installation or startup failed', self.directory_key)
            if isinstance(error, ProjectError):
                self.failure = error.code
            else:
                self.failure = {'local_h3_space': 'local_model_disk', 'local_h3_source': 'local_model_runtime',
                                'local_h3_python': 'local_model_runtime'}.get(getattr(error, 'code', None), 'local_model_download')

            self.logs.mark('failed', error=self.failure)

    def start_and_connect(self, accelerated: bool | None) -> None:
        try:
            self.manager.start(accelerated)
            self.logs.mark('service')
            try:
                self.register_connection(None, False)
            except Exception:
                self.manager.stop()
                raise
            self.failure = None
        except (LocalH3Error, OSError) as error:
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
                self._transition = {'state': 'stopping', 'installed': True, 'progress': None}
                try:
                    try:
                        await asyncio.to_thread(self.manager.remove, models=command.models, framework=command.framework)
                    except LocalH3Error as error:
                        raise ProjectError(str(error), error.status, code=error.code) from None
                    for item in self.connections():
                        self.configs.delete(item['id'])
                        self.catalog_revision += 1
                    self.failure = None
                    return
                finally:
                    self._transition = None
            if command.action == 'deploy':
                if await asyncio.to_thread(self.manager.supervisor.running):
                    raise local_error('local_model_busy')
                await asyncio.to_thread(self.manager.installer.select_profile)
                self.failure = None
                self.install_accelerated = bool(recipe.acceleration) and command.accelerated is not False
                self._begin_transition('preparing', installed=False, progress={'phase': 'resolving_files'})
                self.worker = threading.Thread(target=self.install, args=(self.install_accelerated,),
                                               name=f'{recipe.id}-install', daemon=True)
                try:
                    self.worker.start()
                except Exception:
                    self._transition = None
                    raise
                return
            self.failure = None
            self._begin_transition('starting', installed=True,
                                   progress={'phase': 'launching_process'})
            try:
                try:
                    if command.action == 'restart':
                        await asyncio.to_thread(self.manager.stop)
                    self.logs.mark('start', begin=True)
                    await asyncio.to_thread(self.start_and_connect, command.accelerated)
                except Exception:
                    self.failure = 'local_model_start'
                    self.logs.mark('failed', error='local_model_start')
                    raise
            finally:
                self._transition = None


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
