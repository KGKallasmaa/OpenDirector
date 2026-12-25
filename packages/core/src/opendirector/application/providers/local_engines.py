import asyncio
import logging
import threading
from dataclasses import dataclass
from typing import Literal, Protocol
from urllib.parse import urlsplit

from pydantic import BaseModel, ConfigDict, Field

from .deployment_logs import DeploymentLogs
from opendirector.application.providers.local_models import LocalModels
from opendirector.domain.providers.local_catalog import ActionName, Recipe, model_library
from opendirector.domain.providers.local_models import CachedWeight, classify_local_failure, local_error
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
        self.failure_stage: str | None = None
        self.starting = False
        self.lock = asyncio.Lock()

    def _phase(self, phase: str, *, milestone: str | None = None, step: str | None = None,
               reset: bool = False, **extra) -> None:
        self.manager.installer.record_phase(phase, step=step, milestone=milestone, reset=reset, **extra)

    def _failure_values(self) -> tuple[str | None, str | None]:
        if self.failure:
            return self.failure, self.failure_stage
        return self.manager.installer.failure_info()

    def failure_code(self) -> str | None:
        return self._failure_values()[0]

    def _mark_failure(self, error: Exception, *, fallback: str = 'checking_environment') -> str:
        current = self.manager.installer.current_phase()
        if not current:
            current = fallback
        code = classify_local_failure(error, current)
        if code == 'local_model_busy':
            return code
        self.failure = code
        self.failure_stage = current
        self.manager.installer.record_failure(code, current)
        return code

    def _clear_failure(self) -> None:
        self.failure = None
        self.failure_stage = None
        self.manager.installer.clear_failure()

    def _prior_running(self) -> tuple[bool, tuple[int | None, int | None] | None]:
        try:
            status = self.manager.status()
        except Exception:
            return False, None
        if not isinstance(status, dict) or not status.get('running'):
            return False, None
        pid, port = status.get('pid'), status.get('port')
        return True, (pid, port) if pid is not None and port is not None else None

    @staticmethod
    def _reused_running(prior, running) -> bool:
        if running is None:
            return False
        reused = getattr(running, 'reused', None)
        if isinstance(reused, bool):
            return reused
        previously_running, identity = prior
        if not previously_running:
            return False
        if identity is None:
            return True
        return (getattr(running, 'pid', None), getattr(running, 'port', None)) == identity

    def _stop_started_service(self, prior, running) -> None:
        if self._reused_running(prior, running):
            return
        try:
            self.manager.stop()
        except Exception:
            logger.exception('failed to stop local service after registration failure')

    def directories(self) -> dict[str, str]:
        return {'runtime': str(self.manager.layout.runtime), 'weights': str(self.manager.layout.models),
                'logs': str(self.manager.layout.logs)}

    def recipes(self) -> list[Recipe]:
        return [catalog.library_recipe(system=self.device['platform'], arch=self.device['arch'])]

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        if self.installing or self.starting:
            progress = await asyncio.to_thread(self.progress)
            return {'id': recipe_id, 'recipeId': recipe_id, 'installed': not self.installing,
                    'state': 'starting' if self.starting else 'downloading',
                    'progress': progress}
        status = await asyncio.to_thread(self.manager.status)
        capabilities = [key for key, enabled in status['capabilities'].items() if enabled]
        failure, stage = self._failure_values()
        if not failure and not capabilities and (self.manager.layout.shared or not status['env_ready']) and not status['weights_bytes']:
            return None
        if failure:
            state = 'failed'
        elif status['running']:
            state = 'running'
        else:
            state = 'stopped'
        record = {'id': recipe_id, 'recipeId': recipe_id, 'installed': status['installed'],
                  'state': state, 'errorCode': failure,
                  'capabilities': capabilities, 'totalBytes': status['weights_bytes']}
        if failure and stage:
            record['failureStage'] = stage
        return record

    @property
    def installing(self) -> bool:
        return self.worker is not None and self.worker.is_alive()

    def progress(self) -> dict[str, object] | None:
        transfer = self.manager.installer.transfer
        if transfer is not None:
            if transfer.snapshot:
                return dict(transfer.snapshot)
            if transfer.weight:
                return {'step': 'weights', 'phase': 'downloading_weights', 'artifact': transfer.weight,
                        'sourceHost': transfer.index,
                        'phaseStartedAt': transfer.started, 'lastProgressAt': transfer.last_progress,
                        'milestone': 'downloading_weights'}
            return {'step': 'package', 'phase': 'downloading_package', 'artifact': transfer.artifact,
                    'sourceHost': transfer.index, 'fileHost': transfer.index,
                    'phaseStartedAt': transfer.started, 'lastProgressAt': transfer.last_progress,
                    'milestone': 'downloading_package'}
        progress = self.manager.installer.progress_snapshot()
        if host := self.manager.installer.source_host:
            progress['sourceHost'] = host
        return progress or None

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
        self._clear_failure()

        def run() -> None:
            try:
                self.install_runtime(capabilities or None)
                self._phase('registering_model', milestone='registering_model', step='installed')
                self.register_connection(None, True)
                self._phase('registering_model', milestone='model_registered', step='installed')
                self._clear_failure()
                self.logs.mark('stopped')
            except Exception as error:
                logger.exception('H3 installation or registration failed')
                code = self._mark_failure(error)
                self.logs.mark('failed', error=code)

        self.worker = threading.Thread(target=run, name='local-h3-install', daemon=True)
        self.worker.start()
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
                    prior = (False, None)
                    if command.action == 'restart':
                        await asyncio.to_thread(self.manager.stop)
                        self.catalog_revision += 1
                    else:
                        prior = await asyncio.to_thread(self._prior_running)
                    self._clear_failure()
                    self.logs.mark('start', begin=True)
                    self._phase('launching_process', milestone='launching_process', reset=True)
                    self.starting = True
                    try:
                        try:
                            running = await asyncio.to_thread(self.manager.start)
                        except Exception as error:
                            code = self._mark_failure(error, fallback='launching_process')
                            self.logs.mark('failed', error=code)
                            raise local_error(code) from error
                        self._phase('checking_service', milestone='service_ready')
                        self._phase('registering_model', milestone='registering_model')
                        try:
                            await self.connect(None, False)
                        except Exception as error:
                            await asyncio.to_thread(self._stop_started_service, prior, running)
                            code = self._mark_failure(error, fallback='registering_model')
                            self.logs.mark('failed', error=code)
                            raise local_error(code) from error
                        self._phase('registering_model', milestone='model_registered')
                        self._clear_failure()
                        self.logs.mark('service')
                        return {'pid': running.pid, 'port': running.port}
                    finally:
                        self.starting = False
                if command.action == 'stop':
                    stopped = await asyncio.to_thread(self.manager.stop)
                    self.logs.mark('stopped')
                    self.catalog_revision += 1
                    return {'stopped': stopped}
                if command.action != 'remove' or not (capabilities or command.models or command.framework):
                    raise local_error('local_model_recipe', 422)
                if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
                    raise local_error('local_model_recipe', 422)
                value = await asyncio.to_thread(self.manager.uninstall, capabilities or None,
                                                models=command.models, framework=command.framework)
                self._clear_failure()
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

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        failure, stage = self._failure_values()
        if not self.installing and not failure and self.manager.removed:
            return None
        record = await super().deployment(recipe_id)
        if record:
            if record['state'] == 'running':
                record['state'] = 'ready'
            record['accelerated'] = self.install_accelerated if self.installing else self.manager.accelerated
            record['configId'] = next((item['id'] for item in self.connections()), None)
            if progress := record.get('progress'):
                step = progress.get('step')
                phase = progress.get('phase')
                if phase:
                    if phase == 'downloading_weights':
                        if 'downloaded' in progress:
                            progress['completedBytes'] = progress.get('downloaded')
                        if 'total' in progress:
                            progress['totalBytes'] = progress.get('total')
                    if phase in ('downloading_weights', 'downloading_package', 'downloading_dependency',
                                 'resolving_files', 'merging_adapter', 'finalizing_download'):
                        record['state'] = 'downloading'
                    elif phase in ('launching_process', 'waiting_service', 'checking_service', 'registering_model'):
                        record['state'] = 'starting'
                    else:
                        record['state'] = 'preparing'
                elif step == 'weights':
                    progress['phase'] = 'downloading_weights'
                    if 'downloaded' in progress:
                        progress['completedBytes'] = progress.get('downloaded')
                    if 'total' in progress:
                        progress['totalBytes'] = progress.get('total')
                    record['state'] = 'downloading'
                elif step == 'package':
                    record['state'] = 'downloading'
                elif step == 'dependencies':
                    record['state'] = 'preparing'
                elif step == 'installed':
                    record.update(state='starting', progress={'phase': 'launching_process'})
                else:
                    record.update(state='preparing', progress={**progress, 'phase': 'creating_environment',
                                                              'sourceHost': progress.get('sourceHost', '')})
            if failure:
                record.update(state='failed', errorCode=failure)
                if stage:
                    record['failureStage'] = stage
        return record

    def install(self, accelerated: bool) -> None:
        try:
            capabilities = list(self.recipes()[0].capabilities)
            if accelerated:
                capabilities.append('accelerated')
            self.install_runtime(capabilities)
            self.logs.mark('start')
            self.start_and_connect(accelerated)
        except Exception as error:
            logger.exception('%s installation or startup failed', self.directory_key)
            code = self._mark_failure(error)
            self.logs.mark('failed', error=code)

    def start_and_connect(self, accelerated: bool | None, prior=None) -> None:
        if prior is None:
            prior = self._prior_running()
        self._phase('launching_process', milestone='launching_process')
        running = self.manager.start(accelerated)
        self.logs.mark('service')
        self._phase('checking_service', milestone='service_ready')
        self._phase('registering_model', milestone='registering_model')
        try:
            self.register_connection(None, False)
        except Exception:
            self._stop_started_service(prior, running)
            raise
        self._phase('registering_model', milestone='model_registered')
        self._clear_failure()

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
                self._clear_failure()
                return
            if command.action == 'deploy':
                if await asyncio.to_thread(self.manager.supervisor.running):
                    raise local_error('local_model_busy')
                await asyncio.to_thread(self.manager.installer.select_profile)
                self._clear_failure()
                self.install_accelerated = bool(recipe.acceleration) and command.accelerated is not False
                self.worker = threading.Thread(target=self.install, args=(self.install_accelerated,),
                                               name=f'{recipe.id}-install', daemon=True)
                self.worker.start()
                return
            prior = None
            if command.action == 'restart':
                await asyncio.to_thread(self.manager.stop)
                prior = (False, None)
            self._clear_failure()
            self.logs.mark('start', begin=True)
            self._phase('launching_process', milestone='launching_process', reset=True)
            self.starting = True
            try:
                try:
                    await asyncio.to_thread(self.start_and_connect, command.accelerated, prior)
                except Exception as error:
                    code = self._mark_failure(error, fallback='launching_process')
                    self.logs.mark('failed', error=code)
                    raise local_error(code) from error
            finally:
                self.starting = False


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
