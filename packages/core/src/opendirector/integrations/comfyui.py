"""Local generation through managed ComfyUI runtimes."""
from __future__ import annotations

import asyncio
import base64
import secrets
from contextlib import asynccontextmanager
from io import BytesIO
from urllib.parse import urlsplit

import httpx
from PIL import Image

from opendirector.domain.library.assets import MAX_ASSET_BYTES
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.comfyui import is_loopback_url, is_remote_comfyui
from opendirector.domain.providers.local_models import local_error
from opendirector.integrations.downloads import download_client
from opendirector.integrations.generation_errors import protocol_failure, transport_failure
from opendirector.integrations.http_settings import (MODEL_HTTP_HOOKS, auth_headers, public_target,
                                                      trust_environment)
from opendirector.integrations.reference_inputs import generation_references
from opendirector.integrations.volcengine import bounded
from opendirector.local_h3 import h3_image, moss
from opendirector.local_h3.moss_runtime import H3ImageManager, MossManager
from opendirector.local_h3.client import ComfyUIClient
from opendirector.local_h3.errors import LocalH3Error
from opendirector.local_h3.manager import LocalH3Manager, generate_with_client


def _origin(url):
    parts = urlsplit(url)
    scheme = parts.scheme.lower()
    if scheme not in {'http', 'https'} or not parts.hostname or parts.username or parts.password:
        return None
    return (scheme, parts.hostname.lower(), parts.port or {'http': 80, 'https': 443}[scheme])


async def _public_result_target(url):
    if is_loopback_url(url):
        raise protocol_failure(
            'download',
            message='生成结果地址无效或指向非公网地址，下载已停止。',
            suggestion='请检查服务返回的地址或本机域名解析设置，再恢复原任务的下载。')
    return await public_target(
        url,
        unsafe=lambda: protocol_failure(
            'download',
            message='生成结果地址无效或指向非公网地址，下载已停止。',
            suggestion='请检查服务返回的地址或本机域名解析设置，再恢复原任务的下载。'),
        unresolved=lambda: transport_failure('download'))


def _decode_frame(data_uri: str, index: int) -> tuple[str, bytes]:
    header, payload = data_uri.split(',', 1)
    mime = header.removeprefix('data:').split(';', 1)[0]
    suffix = mime.split('/')[1].replace('jpeg', 'jpg')
    return f'frame_{index}.{suffix}', base64.b64decode(payload)


class _ComfyGeneration:
    store: object

    def prepare_inputs(self, project_id, node, config, *, complete=True):
        prepared = generation_references(self.store, {**node, 'projectId': project_id}, config, complete=complete)
        return {'profile': prepared['rules']['profile'], 'references': prepared['manifest']}

    async def resume_result(self, config, suffix, url):
        raise ProjectError('本地生成结果保存在本机，不能通过远端地址恢复。', 409, code='local_h3_resume')


class ComfyLocalGeneration(_ComfyGeneration):
    """Video adapter for the managed local H3 runtime."""

    def __init__(self, store, transport=None, poll_interval=3, manager: LocalH3Manager | None = None,
                 client_factory=None):
        self.store, self.transport, self.poll_interval = store, transport, poll_interval
        self.manager = manager or LocalH3Manager()
        self.client_factory = client_factory

    def _status(self) -> dict:
        try:
            return self.manager.status()
        except LocalH3Error as error:
            raise ProjectError(str(error), 409, code=error.code) from None

    def _client(self) -> ComfyUIClient:
        try:
            return self.client_factory(self.manager) if self.client_factory else self.manager.client()
        except LookupError:
            raise ProjectError('本地 H3 运行时尚未启动。', 409, code='local_h3_not_running') from None

    @asynccontextmanager
    async def _remote_client(self, config):
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=self.transport,
                                     trust_env=trust_environment(config['url'], config=config),
                                     timeout=httpx.Timeout(60, connect=10),
                                     follow_redirects=False) as http:
            yield ComfyUIClient(config['url'], client=http, headers=auth_headers(config),
                                max_view_bytes=MAX_ASSET_BYTES)

    def validate(self, kind, config):
        if kind != 'video':
            raise ProjectError('本地 H3 只用于视频生成。', 409, code='local_h3_kind')
        if is_remote_comfyui(config):
            return
        if not self._status()['installed']:
            raise ProjectError('本地 H3 运行时尚未安装。', 409, code='local_h3_not_installed')

    def _frames(self, prepared: dict):
        images = prepared.get('images') or []
        roles = prepared.get('imageRoles') or []
        first = last = None
        for index, (uri, role) in enumerate(zip(images, roles or ['first_frame'] * len(images)), 1):
            frame = _decode_frame(uri, index)
            if role == 'last_frame':
                last = last or frame
            elif first is None:
                first = frame
        return first, last

    async def _generate_remote(self, config, task, submitted):
        external_id = task.get('externalTaskId')
        try:
            async with self._remote_client(config) as client:
                if external_id:
                    result = await generate_with_client(client, '', poll=self.poll_interval,
                                                        resume_prompt_id=external_id)
                else:
                    prepared = await asyncio.to_thread(generation_references, self.store, task, config)
                    parameters = task.get('parameters') or {}
                    size = str(parameters.get('size') or '').lower()
                    width, height = (int(part) for part in size.split('x', 1)) if 'x' in size else (864, 480)
                    mode = task.get('videoMode', 'first_frame')
                    first = last = None
                    references = None
                    if mode == 'reference':
                        references = [self._decode(uri, index)
                                      for index, uri in enumerate((prepared.get('images') or [])[:9], 1)]
                    else:
                        first, last = self._frames(prepared)
                    result = await generate_with_client(
                        client, prepared['prompt'], width=width, height=height,
                        seconds=float(parameters.get('duration') or 5.0),
                        seed=parameters.get('seed'), turbo=bool(parameters.get('turbo', True)),
                        steps=parameters.get('steps'), first_frame=first, last_frame=last,
                        reference_images=references, mode=mode,
                        on_submitted=submitted, poll=self.poll_interval)
        except LocalH3Error as error:
            if error.code == 'local_h3_prompt':
                raise ProjectError('远程 ComfyUI 拒绝了这次生成请求。', 502,
                                   code='remote_comfyui_prompt') from None
            raise ProjectError('远程 ComfyUI 生成失败。', 502,
                               code='remote_comfyui_generation') from None
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError):
            raise ProjectError('远程 ComfyUI 生成失败。', 502,
                               code='remote_comfyui_generation') from None
        return 'mp4', result['data']

    async def generate(self, config, task, submitted, *, result_ready=None):
        if is_remote_comfyui(config):
            return await self._generate_remote(config, task, submitted)
        status = self._status()
        if not status['installed']:
            raise ProjectError('本地 H3 运行时尚未安装。', 409, code='local_h3_not_installed')
        prepared = await asyncio.to_thread(generation_references, self.store, task, config)
        parameters = task['parameters']
        size = str(parameters.get('size') or '').lower()
        width, height = (int(part) for part in size.split('x', 1)) if 'x' in size else (864, 480)
        mode = task.get('videoMode', 'first_frame')
        external_id = task.get('externalTaskId')
        try:
            await asyncio.to_thread(self.manager.start)
            if mode == 'reference':
                references = [self._decode(uri, index)
                              for index, uri in enumerate((prepared.get('images') or [])[:9], 1)]
                result = await self.manager.generate(
                    prepared['prompt'], width=width, height=height,
                    seconds=float(parameters.get('duration') or 5.0),
                    seed=parameters.get('seed'), turbo=bool(parameters.get('turbo', True)),
                    steps=parameters.get('steps'), mode='reference', reference_images=references,
                    on_submitted=None if external_id else submitted, poll=self.poll_interval,
                    client=self._client(), resume_prompt_id=external_id)
            else:
                first, last = self._frames(prepared)
                result = await self.manager.generate(
                    prepared['prompt'], width=width, height=height,
                    seconds=float(parameters.get('duration') or 5.0),
                    seed=parameters.get('seed'), turbo=bool(parameters.get('turbo', True)),
                    steps=parameters.get('steps'), first_frame=first, last_frame=last,
                    on_submitted=None if external_id else submitted, poll=self.poll_interval,
                    client=self._client(), resume_prompt_id=external_id)
        except LocalH3Error as error:
            raise ProjectError(str(error), 502, code=error.code) from None
        return 'mp4', result['data']

    @staticmethod
    def _decode(uri: str, index: int) -> tuple[str, bytes]:
        name, data = _decode_frame(uri, index)
        return name, data

    async def resume_result(self, config, suffix, url):
        if not is_remote_comfyui(config):
            return await super().resume_result(config, suffix, url)
        try:
            base_origin, target_origin = _origin(config['url']), _origin(url)
        except (ValueError, TypeError):
            raise protocol_failure('download') from None
        if base_origin is None or target_origin is None:
            raise protocol_failure('download')
        same_origin = base_origin == target_origin
        secrets = (config.get('apiKey') or '',)
        try:
            if same_origin:
                async with download_client(
                        pinned=False, event_hooks=MODEL_HTTP_HOOKS, transport=self.transport,
                        trust_env=trust_environment(url, config=config),
                        timeout=httpx.Timeout(240, connect=15), follow_redirects=False) as client:
                    async with client.stream('GET', url, headers=auth_headers(config),
                                             follow_redirects=False) as response:
                        return suffix, await bounded(response, stage='download', secrets=secrets)
            pinned, headers, extensions = await _public_result_target(url)
            extensions = {**extensions, 'model_secrets': secrets}
            async with download_client(
                    pinned=True, event_hooks=MODEL_HTTP_HOOKS, transport=self.transport,
                    trust_env=trust_environment(url, config=config),
                    timeout=httpx.Timeout(240, connect=15), follow_redirects=False) as client:
                async with client.stream('GET', pinned, headers=headers, extensions=extensions,
                                         follow_redirects=False) as response:
                    return suffix, await bounded(response, stage='download', secrets=secrets)
        except httpx.TimeoutException as failure:
            raise transport_failure('download', timeout=True, kind=type(failure).__name__) from None
        except httpx.HTTPError as failure:
            raise transport_failure('download', kind=type(failure).__name__) from None
        except (httpx.InvalidURL, ValueError, TypeError):
            raise protocol_failure('download') from None

    async def cancel(self, config, external_id):
        if not external_id:
            return 'not-ready'
        if is_remote_comfyui(config):
            try:
                async with self._remote_client(config) as client:
                    return 'accepted' if await client.cancel(external_id) else 'not-ready'
            except (LocalH3Error, httpx.HTTPError, LookupError, ProjectError, ValueError):
                return 'not-ready'
        try:
            return 'accepted' if await self._client().cancel(external_id) else 'not-ready'
        except (LocalH3Error, LookupError, ProjectError):
            return 'not-ready'


def comfy_image_sampling(config):
    if config['modelId'] == h3_image.MODEL_ID:
        return h3_image.sampling()
    capabilities = config['localCapabilities']
    profile = next((name for name in moss.PROFILES if name in capabilities), 'bf16')
    return moss.sampling('accelerated' in capabilities, profile)


def comfy_image_sampling_matches(config, parameters):
    frozen = {key: value for key, value in parameters.items() if key not in {'size', 'seed'}}
    return frozen == comfy_image_sampling(config)


def _image_error(code, status=409):
    return ProjectError(str(LocalH3Error(code)), status, code=code)


def _verify_png(data, size):
    try:
        with Image.open(BytesIO(data), formats=['PNG']) as image:
            if image.size != size:
                raise _image_error('local_moss_output', 502)
            image.verify()
    except (OSError, SyntaxError, ValueError, Image.DecompressionBombError):
        raise _image_error('local_moss_output', 502) from None


class _ComfyImageGeneration(_ComfyGeneration):
    manager_type: type
    model_id: str
    mode_error: str
    generation_error: str

    def __init__(self, store, poll_interval=3):
        self.store = store
        self.poll_interval = poll_interval
        self.manager = self.manager_type()

    def _client(self, config):
        try:
            client = self.manager.client()
        except LookupError:
            raise local_error('local_model_stopped') from None
        capabilities = self._capabilities()
        if client.base_url != config['url'] or capabilities != config['localCapabilities']:
            raise _image_error(self.mode_error)
        return client

    def validate(self, kind, config):
        if kind != 'image' or config['modelId'] != self.model_id or 't2i' not in config.get('localCapabilities', []):
            raise local_error('local_model_recipe')
        self._client(config)

    async def generate(self, config, task, submitted, *, result_ready=None):
        params = task['parameters']
        if not comfy_image_sampling_matches(config, params):
            raise _image_error(self.mode_error)
        width, height = map(int, params['size'].split('x'))
        prompt_id = task.get('externalTaskId')
        client = await asyncio.to_thread(self._client, config)
        try:
            if not prompt_id:
                prepared = await asyncio.to_thread(generation_references, self.store, task, config)
                graph = await self._graph(client, prepared, width, height, params)
                prompt_id = await client.queue_prompt(graph, task['id'])
                await submitted(prompt_id)
            entry = await client.wait(prompt_id, poll=self.poll_interval)
            images = [image for output in entry['outputs'].values() for image in output.get('images', [])
                      if image.get('type') == 'output']
            if len(images) != 1:
                raise _image_error('local_moss_output', 502)
            data = await client.view(images[0]['filename'], images[0].get('subfolder', ''))
        except LocalH3Error as error:
            if error.code == 'local_h3_prompt':
                raise ProjectError(str(error), 502, code=error.code) from None
            raise _image_error(self.generation_error, 502) from error
        except (httpx.HTTPError, ValueError, KeyError, TypeError, AttributeError) as error:
            raise _image_error(self.generation_error, 502) from error
        await asyncio.to_thread(_verify_png, data, (width, height))
        return 'png', data

    async def cancel(self, config, external_id):
        if not external_id:
            return 'not-ready'
        try:
            client = await asyncio.to_thread(self._client, config)
            return 'accepted' if await client.cancel(external_id) else 'not-ready'
        except (LocalH3Error, ProjectError, httpx.HTTPError):
            return 'not-ready'


class ComfyMossGeneration(_ComfyImageGeneration):
    manager_type = MossManager
    model_id = moss.MODEL_ID
    mode_error = 'local_moss_mode'
    generation_error = 'local_moss_generation'

    def _capabilities(self):
        return moss.capabilities(self.manager.accelerated, self.manager.memory_profile)

    async def _graph(self, client, prepared, width, height, params):
        return moss.workflow(prepared['prompt'], width, height, params['seed'],
                             'imageAdapterId' in params, params['memoryProfile'])


class ComfyH3ImageGeneration(_ComfyImageGeneration):
    mode_error = 'local_image_mode'
    generation_error = 'local_image_generation'
    manager_type = H3ImageManager
    model_id = h3_image.MODEL_ID

    def _capabilities(self):
        return list(h3_image.CAPABILITIES)

    async def _graph(self, client, prepared, width, height, params):
        images = []
        prefix = secrets.token_hex(16)
        for index, uri in enumerate(prepared['images'], 1):
            name, data = _decode_frame(uri, index)
            images.append(await client.upload_image(f'{prefix}_{name}', data))
        return h3_image.workflow(prepared['prompt'], width, height, params['seed'], images)
