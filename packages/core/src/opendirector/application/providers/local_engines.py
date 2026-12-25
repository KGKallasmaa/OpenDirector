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
from opendirector.domain.providers.local_models import CachedWeight, ERRORS, local_error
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
        self.failure: str | None = self._stored_failure()
        self.lock = asyncio.Lock()

    FAILURE_KEY = 'failureCode'

    def _state(self) -> dict[str, object]:
        try:
            value = json.loads(self.manager.layout.state.read_text(encoding='utf-8-sig'))
        except (OSError, ValueError):
            return {}
        return value if isinstance(value, dict) else {}

    def _stored_failure(self) -> str | None:
        value = self._state().get(self.FAILURE_KEY)
        return value if isinstance(value, str) and value else None

    def _write_failure(self, code: str | None) -> None:
        layout = self.manager.layout
        state = self._state()
        if code is None:
            if self.FAILURE_KEY not in state:
                return
            state.pop(self.FAILURE_KEY, None)
        else:
            state[self.FAILURE_KEY] = code
        try:
            layout.root.mkdir(parents=True, exist_ok=True)
            temporary = layout.state.with_suffix('.tmp')
            temporary.write_text(json.dumps(state, ensure_ascii=False), encoding='utf-8')
            temporary.replace(layout.state)
        except OSError:
            logger.warning('Unable to update local model failure state', exc_info=True)

    def _clear_failure(self) -> None:
        self.failure = None
        self._write_failure(None)

    def _set_failure(self, code: str) -> None:
        self.failure = code
        self._write_failure(code)

    @staticmethod
    def _raw_error_code(error: Exception) -> str:
        code = getattr(error, 'code', None)
        if code == 'local_model_start':
            cause = getattr(error, '__cause__', None)
            if isinstance(cause, BaseException):
                cause_code = getattr(cause, 'code', None)
                return (cause_code if isinstance(cause_code, str) and cause_code
                        else type(cause).__name__)
        return code if isinstance(code, str) and code else type(error).__name__

    @staticmethod
    def _is_busy(error: Exception) -> bool:
        if getattr(error, 'code', None) == 'local_model_busy':
            return True
        cause = getattr(error, '__cause__', None)
        return getattr(cause, 'code', None) == 'local_model_busy'

    def _failure_code(self, error: Exception, phase: str = 'install') -> str:
        if phase == 'register':
            return 'local_model_register'
        code = getattr(error, 'code', None)
        cause = getattr(error, '__cause__', None)
        if code == 'local_model_start' and isinstance(cause, BaseException):
            cause_code = getattr(cause, 'code', None)
            if isinstance(cause_code, str) and cause_code:
                code = cause_code
        if isinstance(code, str) and code in ERRORS:
            return code
        if isinstance(error, ProjectError) and error.code and error.code != 'local_model_start':
            return error.code
        mapped = {'local_h3_space': 'local_model_disk',
                  'local_h3_python': 'local_model_runtime',
                  'local_model_python': 'local_model_runtime',
                  'local_h3_source': 'local_model_runtime',
                  'local_h3_download': 'local_model_download',
                  'local_h3_integrity': 'local_model_integrity',
                  'local_h3_platform': 'local_model_platform'}.get(code)
        if mapped:
            return mapped
        if phase == 'start':
            return 'local_model_start'
        return 'local_model_runtime'

    def _fail_install(self, error: Exception, phase: str) -> str:
        code = self._failure_code(error, phase)
        self.logs.append_diagnostic_line(f'ERROR [{self._raw_error_code(error)}]')
        self._set_failure(code)
        self.logs.mark('failed', error=code)
        return code

    def directories(self) -> dict[str, str]:
        return {'runtime': str(self.manager.layout.runtime), 'weights': str(self.manager.layout.models),
                'logs': str(self.manager.layout.logs)}

    def recipes(self) -> list[Recipe]:
        return [catalog.library_recipe(system=self.device['platform'], arch=self.device['arch'])]

    async def deployment(self, recipe_id: str) -> dict[str, object] | None:
        if self.installing:
            progress = await asyncio.to_thread(self.progress)
            return {'id': recipe_id, 'recipeId': recipe_id, 'installed': False,
                    'state': 'downloading',
                    'progress': progress}
        status = await asyncio.to_thread(self.manager.status)
        capabilities = [key for key, enabled in status['capabilities'].items() if enabled]
        failure = self.failure or self._stored_failure()
        if not failure and not capabilities and (self.manager.layout.shared or not status['env_ready']) and not status['weights_bytes']:
            return None
        if status['running']:
            state = 'running'
        elif failure:
            state = 'failed'
        else:
            state = 'stopped'
        return {'id': recipe_id, 'recipeId': recipe_id, 'installed': status['installed'],
                'state': state, 'errorCode': failure,
                'capabilities': capabilities, 'totalBytes': status['weights_bytes']}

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

        self.manager.installer.install(accept_license=True, capabilities=capabilities, progress=progress)

    def begin_install(self, accept_license: bool, capabilities: list[str]) -> dict[str, bool]:
        if not accept_license:
            error = LocalH3Error('local_h3_license')
            raise ProjectError(str(error), 409, code=error.code)
        if not set(capabilities).issubset(catalog.CAPABILITY_IDS):
            raise local_error('local_model_recipe', 422)
        self._clear_failure()

        def run() -> None:
            phase = 'install'
            try:
                self.install_runtime(capabilities or None)
                phase = 'register'
                self.logs.mark('register')
                self.register_connection(None, True)
                self._clear_failure()
                self.logs.mark('stopped')
            except Exception as error:
                logger.exception('H3 installation or registration failed')
                self._fail_install(error, phase)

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
                    if command.action == 'restart':
                        await asyncio.to_thread(self.manager.stop)
                        self.catalog_revision += 1
                    self.logs.mark('start', begin=True)
                    phase = 'start'
                    try:
                        running = await asyncio.to_thread(self.manager.start)
                        self.check_idle()
                        phase = 'register'
                        await asyncio.to_thread(self.register_connection, None, False)
                    except Exception as error:
                        if phase == 'register':
                            try:
                                await asyncio.to_thread(self.manager.stop)
                            except Exception:
                                logger.warning('Unable to stop H3 runtime after registration failure',
                                               exc_info=True)
                            self.logs.mark('register')
                            code = self._fail_install(error, phase)
                            raise local_error(code) from error
                        if self._is_busy(error):
                            self.logs.append_diagnostic_line(f'ERROR [{self._raw_error_code(error)}]')
                            self.logs.mark('failed', error='local_model_busy')
                            raise local_error('local_model_busy') from error
                        code = self._fail_install(error, 'start')
                        raise local_error(code) from error
                    self._clear_failure()
                    self.logs.mark('service')
                    return {'pid': running.pid, 'port': running.port}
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
        failure = self.failure or self._stored_failure()
        if not self.installing and not failure and self.manager.removed:
            return None
        record = await super().deployment(recipe_id)
        if record:
            if record['state'] == 'running':
                record['state'] = 'ready'
            record['accelerated'] = self.install_accelerated if self.installing else self.manager.accelerated
            record['configId'] = next((item['id'] for item in self.connections()), None)
            if failure:
                record.update(state='failed', errorCode=failure)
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
        self._clear_failure()
        phase = 'install'
        try:
            capabilities = list(self.recipes()[0].capabilities)
            if accelerated:
                capabilities.append('accelerated')
            self.install_runtime(capabilities)
            self.logs.mark('start')
            phase = 'start'
            self.start_service(accelerated)
            self.logs.mark('service')
            phase = 'register'
            self.register_after_start()
            self._clear_failure()
        except Exception as error:
            logger.exception('%s installation or startup failed', self.directory_key)
            if phase == 'register':
                self.logs.mark('register')
            self._fail_install(error, phase)

    def start_service(self, accelerated: bool | None) -> None:
        try:
            self.manager.start(accelerated)
        except (LocalH3Error, OSError) as error:
            raise local_error('local_model_start') from error

    def register_after_start(self) -> None:
        try:
            self.register_connection(None, False)
        except Exception:
            self.manager.stop()
            raise

    def start_and_connect(self, accelerated: bool | None) -> None:
        self.start_service(accelerated)
        self.logs.mark('service')
        self.register_after_start()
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
            if command.action == 'restart':
                await asyncio.to_thread(self.manager.stop)
            self.logs.mark('start', begin=True)
            phase = 'start'
            try:
                await asyncio.to_thread(self.start_service, command.accelerated)
                phase = 'register'
                await asyncio.to_thread(self.register_after_start)
            except Exception as error:
                if phase == 'register':
                    self.logs.mark('register')
                    code = self._fail_install(error, phase)
                    raise local_error(code) from error
                if self._is_busy(error):
                    self.logs.append_diagnostic_line(f'ERROR [{self._raw_error_code(error)}]')
                    self.logs.mark('failed', error='local_model_busy')
                    raise local_error('local_model_busy') from error
                code = self._fail_install(error, 'start')
                raise local_error(code) from error
            self.logs.mark('service')
            self._clear_failure()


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
