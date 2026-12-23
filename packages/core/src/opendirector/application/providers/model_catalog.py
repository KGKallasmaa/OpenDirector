"""Model discovery, capability probes, and connection tests.

A saved credential is reused only for the address it belongs to. These
probes never write configuration. Tool setup saves only after discovery.
"""
import asyncio
import time
from urllib.parse import urlsplit

import httpx

from opendirector.domain.generation import GenerationError
from opendirector.domain.input_rules import input_rules
from opendirector.domain.providers.model_connection import connection_fields, connection_key, model_fields
from opendirector.domain.projects import ProjectError
from opendirector.integrations.chat_completions import ChatCompletions, chat_payload
from opendirector.integrations.model_capabilities import read_service_models, read_video_capabilities
from opendirector.application.providers.model_availability import ModelAvailability, requests_for
from opendirector.application.providers.tool_models import TOOL_MODELS


AGENT_TEST_TIMEOUT_SECONDS = 30
MINIMAX_CHAT_TEST_HOSTS = {'api.minimax.cn', 'api.minimax.io'}
MINIMAX_CHAT_TEST_MODELS = {'MiniMax-M4', 'MiniMax-M3.1-Flash'}
AGENT_TEST_STAGE = {'stage': 'chat_test'}
_AGENT_TEST_TIMEOUT_MESSAGE = '对话测试超时或无法连接模型服务，请检查服务地址、网络和模型状态；未修改配置。'
_AGENT_TEST_CONNECTION_MESSAGE = '对话测试无法连接模型服务或连接中断，请检查服务地址、网络和代理设置；未修改配置。'
_AGENT_TEST_UNKNOWN_MESSAGE = '对话测试失败：模型服务返回了无法识别或不完整的响应，请检查 Chat Completions 兼容性；未修改配置。'


def _agent_test_http_message(status, category):
    if status == 403 or category == 'permission':
        hint = '该 API Key 无权访问该地址或模型'
    elif status == 401 or category == 'authentication':
        hint = 'API Key 无效、已过期或未被该服务接受'
    elif status == 402 or category == 'quota':
        hint = '账户余额或套餐额度不足，请核对账户余额和套餐额度'
    elif status == 429 or category == 'rate_limit':
        hint = '请求过于频繁或额度受限，请稍后重试'
    elif status == 404:
        hint = '请检查服务地址、/chat/completions 接口和模型 ID'
    elif category == 'temporary':
        hint = '模型服务暂时不可用，请稍后重试'
    elif status and status >= 500:
        hint = '服务端暂时不可用，请稍后重试'
    elif status in {400, 413, 422} or category == 'input':
        hint = '模型服务拒绝了测试对话请求，请检查模型 ID 与请求参数'
    elif category == 'provider':
        hint = '模型服务未能完成测试对话请求，请检查服务地址、模型和 API Key'
    else:
        hint = '请检查服务地址、模型 ID 和 API Key'
    label = f'（HTTP {status}）' if status else ''
    return f'对话测试失败{label}：{hint}。未修改配置。'


def _agent_test_details(error):
    details = dict(AGENT_TEST_STAGE)
    if isinstance(error, GenerationError):
        failure = error.details
        if failure.httpStatus is not None:
            details['httpStatus'] = failure.httpStatus
        if failure.category:
            details['category'] = failure.category
        if failure.providerCode:
            details['providerCode'] = failure.providerCode
        if failure.requestId:
            details['requestId'] = failure.requestId
    return details


def _agent_test_failure(error):
    if isinstance(error, GenerationError):
        failure = error.details
        details = _agent_test_details(error)
        status, category = failure.httpStatus, failure.category
        if category in {'authentication', 'permission'} or status in {401, 403}:
            return ProjectError(_agent_test_http_message(status, category), 502,
                                code='agent_test_authentication', details=details)
        if status is not None and status >= 400:
            return ProjectError(_agent_test_http_message(status, category), 502,
                                code='agent_test_http_error', details=details)
        if category == 'submission_unknown':
            if error.status == 504:
                return ProjectError(_AGENT_TEST_TIMEOUT_MESSAGE, 504,
                                    code='agent_test_timeout', details=dict(AGENT_TEST_STAGE))
            return ProjectError(_AGENT_TEST_CONNECTION_MESSAGE, 502,
                                code='agent_test_connection', details=dict(AGENT_TEST_STAGE))
        if category in {'input', 'quota', 'rate_limit', 'provider', 'temporary'}:
            return ProjectError(_agent_test_http_message(status, category), 502,
                                code='agent_test_http_error', details=details)
        return ProjectError(_AGENT_TEST_UNKNOWN_MESSAGE, 502,
                            code='agent_test_unknown', details=details)
    if error.code == 'chat_stream_required':
        return ProjectError(
            '对话测试失败：服务返回了普通 JSON 完成响应，但对话请求要求流式响应。'
            '请核对服务是否支持 stream: true（SSE 流式响应）；未修改配置。',
            502, code='agent_test_stream_required', details=dict(AGENT_TEST_STAGE))
    if error.code == 'chat_stream_unrecognized':
        return ProjectError(
            '对话测试失败：未收到可识别的流式响应，无法确认响应类型。'
            '请检查服务地址与 Chat Completions 兼容性；未修改配置。',
            502, code='agent_test_stream_unrecognized', details=dict(AGENT_TEST_STAGE))
    if error.code.startswith('agent_test_'):
        return error
    return ProjectError(_AGENT_TEST_UNKNOWN_MESSAGE, 502,
                        code='agent_test_unknown', details=dict(AGENT_TEST_STAGE))


def _draft(kind, url, model_id, api_key, connection_type, protocol, auth_mode, proxy_mode, **extra):
    return {**model_fields(url, model_id, api_key), 'kind': kind,
            **connection_fields(kind, connection_type, protocol, auth_mode, proxy_mode), **extra}


async def _discover_ids(config):
    models = await read_service_models(config)
    return list(dict.fromkeys(item['id'] for item in models))


def _tool_preset(capability):
    preset = TOOL_MODELS.get(capability)
    if not preset:
        raise ProjectError('模型与协议不支持所需能力，请检查模型 ID。', code='tool_model_incompatible')
    return preset


async def _tool_ids(config):
    try:
        return await _discover_ids(config)
    except ProjectError as error:
        if error.code == 'model_list_http_error':
            raise
        raise ProjectError('无法读取模型列表，请检查服务地址、密钥和 /models 接口。',
                           code='tool_model_probe_failed') from None


def _matches_tool(capability, config):
    from opendirector.integrations.model_adapters import capabilities_of

    name = config['modelId'].rsplit('/', 1)[-1].lower()
    if capability in {'image.segment', 'video.matting'} and name not in {'sam3', 'sam-3'}:
        return False
    if capability == 'video.body_capture' and not name.startswith(('sam-3d-body', 'sam3d-body')):
        return False
    if capability == 'video.motion_capture' and not name.startswith(('video-depth-anything', 'vda-')) and name != 'vda':
        return False
    if config['protocol'] == 'openai' and input_rules(config)['profile'] == 'compatible':
        return False
    return capability in capabilities_of(config)


class ModelCatalog:
    """Saved model configuration plus read-only service probes."""

    def __init__(self, configs, tester=None, availability=None):
        self.configs = configs
        self.tester = tester or ChatCompletions()
        self.availability = availability or ModelAvailability(configs)

    def list(self):
        return self.availability.catalog()

    async def check_availability(self, kind, url, model_id, api_key, config_id=None, *, connection_type='api',
                                 protocol=None, auth_mode=None, proxy_mode=None, video_adapter=None, capability_auto_check=None):
        config = _draft(kind, url, model_id, api_key, connection_type, protocol, auth_mode, proxy_mode,
                        videoAdapter=video_adapter or 'auto', _capability_namespace='draft')
        if capability_auto_check is not None:
            config['capabilityAutoCheck'] = capability_auto_check
        config = await self._with_saved_key(config, config_id, kind, require_key=True, threaded=True)
        await asyncio.to_thread(self.availability.prepare, config, manual=True)
        return self.availability.model(config)

    def save(self, kind, url, model_id, api_key, config_id=None, **options):
        return self.configs.save(kind, url, model_id, api_key, config_id, **options)

    def save_many(self, kind, url, model_ids, api_key, config_id=None, **options):
        return self.configs.save_many(kind, url, model_ids, api_key, config_id, **options)

    def delete(self, config_id):
        self.configs.delete(config_id)

    async def discover_many(self, kinds, url, api_key, *, connection_type='api', auth_mode=None, proxy_mode=None):
        outcomes = await asyncio.gather(*(
            self._discover_one(kind['kind'], url, api_key, connection_type=connection_type,
                               protocol=kind.get('protocol'), auth_mode=auth_mode, proxy_mode=proxy_mode)
            for kind in kinds))
        return [{'kind': kind['kind'], 'protocol': outcome['protocol'], 'models': outcome['models'], 'error': outcome['error']}
                for kind, outcome in zip(kinds, outcomes)]

    async def _discover_one(self, kind, url, api_key, *, connection_type, protocol, auth_mode, proxy_mode):
        try:
            config = _draft(kind, url, 'discovery', api_key, connection_type, protocol, auth_mode, proxy_mode)
            models = await read_service_models(config)
            return {'protocol': config['protocol'], 'models': list(dict.fromkeys(item['id'] for item in models)), 'error': None}
        except ProjectError as error:
            resolved = None
            try:
                resolved = connection_fields(kind, connection_type, protocol, auth_mode, proxy_mode)['protocol']
            except ProjectError:
                pass
            return {'protocol': resolved, 'models': [], 'error': {'code': error.code, 'message': str(error)}}

    def save_connection(self, entries, url, api_key, *, connection_type='api', auth_mode=None, proxy_mode=None,
                        capability_auto_check=None, provider_id=None, request_id=None, previous_request_id=None):
        return self.configs.save_connection(url, api_key, entries, connection_type=connection_type,
                                            auth_mode=auth_mode, proxy_mode=proxy_mode,
                                            capability_auto_check=capability_auto_check, provider_id=provider_id,
                                            request_id=request_id, previous_request_id=previous_request_id)

    def delete_service(self, config_id):
        self.configs.delete_service(config_id)

    async def _existing(self, config_id, kind, *, threaded):
        if not config_id:
            return None
        # Discovery and agent tests read the saved key off the event loop.
        # Capability lookup stays on the caller, as the previous handler did.
        if threaded:
            return await asyncio.to_thread(self.configs.resolve, config_id, kind)
        return self.configs.resolve(config_id, kind)

    async def _with_saved_key(self, config, config_id, kind, *, require_key, threaded):
        if config['authMode'] != 'bearer' or config['apiKey']:
            return config
        existing = await self._existing(config_id, kind, threaded=threaded)
        config['apiKey'] = connection_key(config['url'], config['apiKey'], config['authMode'], existing, require_key=require_key)
        return config

    async def _tool_connection(self, preset, model_id, url, api_key, config_id):
        source = await self._existing(config_id, preset.kind, threaded=True)
        if source and (url or api_key or source['protocol'] not in preset.source_protocols()):
            raise ProjectError('请选择兼容的已保存服务，或单独填写新地址。', code='tool_connection_invalid')
        config = _draft(preset.kind, source['url'] if source else url, model_id, api_key,
                        source['connectionType'] if source else 'self_hosted', preset.protocol,
                        source['authMode'] if source else ('bearer' if api_key.strip() else 'none'),
                        source['proxyMode'] if source else 'direct')
        config['apiKey'] = connection_key(config['url'], config['apiKey'], config['authMode'], source)
        return config, source

    async def discover_tool(self, capabilities, url='', api_key='', config_id=None):
        presets = {key: _tool_preset(key) for key in capabilities}
        first = next(iter(presets.values()))
        if any(preset.kind != first.kind for preset in presets.values()):
            raise ProjectError('请选择兼容的已保存服务，或单独填写新地址。', code='tool_connection_invalid')
        config, source = await self._tool_connection(first, first.model_id, url, api_key, config_id)
        models = await _tool_ids(config)
        peers = {}
        if source:
            provider = source.get('providerId', source['id'])
            peers = {(row['protocol'], row['modelId']): row for row in await asyncio.to_thread(self.configs.list)
                     if row.get('providerId', row['id']) == provider}
        compatible = {
            key: [name for name in models if _matches_tool(key, peers.get((preset.protocol, name)) or
                    {**config, 'protocol': preset.protocol, 'modelId': name})]
            for key, preset in presets.items()
        }
        return {'models': models, 'compatible': compatible}

    async def connect_tool(self, capability, model_id, url='', api_key='', config_id=None):
        from opendirector.integrations.model_adapters import capabilities_of

        config, source = await self._tool_connection(_tool_preset(capability), model_id, url, api_key, config_id)
        if not _matches_tool(capability, config):
            raise ProjectError('模型与协议不支持所需能力，请检查模型 ID。', code='tool_model_incompatible')
        models = await _tool_ids(config)
        if config['modelId'] not in models:
            raise ProjectError('服务未列出此模型，请检查模型 ID 和服务地址。', code='tool_model_not_listed')
        saved = await asyncio.to_thread(self.configs.add_checked, config, source)
        if capability not in capabilities_of(saved):
            raise ProjectError('现有模型的适配器不支持此能力，请在设置中检查。', 409, code='tool_adapter_conflict')
        return saved

    async def discover(self, kind, url, model_id, api_key, config_id=None, *, connection_type='api', protocol=None,
                       auth_mode=None, proxy_mode=None):
        config = _draft(kind, url, model_id or 'discovery', api_key, connection_type, protocol, auth_mode, proxy_mode)
        config = await self._with_saved_key(config, config_id, kind, require_key=True, threaded=True)
        return await _discover_ids(config)

    async def test_agent(self, url, model_id, api_key, config_id=None, *, connection_type='api', protocol=None,
                         auth_mode=None, proxy_mode=None, timeout=AGENT_TEST_TIMEOUT_SECONDS, capability_auto_check=None):
        config = _draft('agent', url, model_id, api_key, connection_type, protocol, auth_mode, proxy_mode, _capability_namespace='draft')
        if capability_auto_check is not None:
            config['capabilityAutoCheck'] = capability_auto_check
        config = await self._with_saved_key(config, config_id, 'agent', require_key=True, threaded=True)
        await asyncio.to_thread(self.availability.prepare, config)
        self.availability.require(config, requests_for(config, inputs={'text'})[0])
        uses_minimax = (config['modelId'] in MINIMAX_CHAT_TEST_MODELS
                        and urlsplit(config['url']).hostname in MINIMAX_CHAT_TEST_HOSTS)
        thinking = 'low' if uses_minimax else 'auto'
        payload = chat_payload(config, [{'role': 'user', 'content': 'Reply with OK only.'}], thinking, max_tokens=1024)
        started = time.monotonic()
        received = False
        try:
            async with asyncio.timeout(timeout):
                async for event in self.tester.stream(config, payload):
                    if event['type'] == 'delta' and event['text'].strip():
                        received = True
        except TimeoutError:
            raise ProjectError(_AGENT_TEST_TIMEOUT_MESSAGE, 504,
                               code='agent_test_timeout', details=dict(AGENT_TEST_STAGE)) from None
        except ProjectError as error:
            raise _agent_test_failure(error) from None
        except httpx.TimeoutException:
            raise ProjectError(_AGENT_TEST_TIMEOUT_MESSAGE, 504,
                               code='agent_test_timeout', details=dict(AGENT_TEST_STAGE)) from None
        except httpx.HTTPError:
            raise ProjectError(_AGENT_TEST_CONNECTION_MESSAGE, 502,
                               code='agent_test_connection', details=dict(AGENT_TEST_STAGE)) from None
        if not received:
            raise ProjectError('对话测试未返回正文，请检查 Chat Completions 兼容性；未修改配置。', 502,
                               code='agent_test_empty_reply', details=dict(AGENT_TEST_STAGE))
        return round((time.monotonic() - started) * 1000)

    async def capabilities(self, kind, url, model_id, api_key, *, source='preset', config_id=None,
                           connection_type='api', protocol=None, auth_mode=None, proxy_mode=None, video_adapter=None):
        if kind != 'video':
            raise ProjectError('能力配置仅适用于视频模型。')
        config = _draft(kind, url, model_id, api_key, connection_type, protocol, auth_mode, proxy_mode,
                        videoAdapter=video_adapter or 'auto')
        if source == 'preset':
            return input_rules(config).get('videoCapabilities')
        config = await self._with_saved_key(config, config_id, 'video', require_key=False, threaded=False)
        return await read_video_capabilities(config)
