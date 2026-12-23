import asyncio
import base64
import hashlib
import json
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from opendirector.application.preferences import Preferences
from opendirector.application.providers.model_availability import ModelAvailability, tool_request
from opendirector.application.providers.model_catalog import ModelCatalog
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.capability_contract import candidates_for, required_roles_for, resolve
from opendirector.domain.providers.model_connection import connection_fields, model_fields
from opendirector.domain.providers.omni_capabilities import timestamp
from opendirector.domain.providers.video_capabilities import seedance_20_variant, seedance_25_variant
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.capability_probe import CapabilityProbe
from opendirector.integrations.volcengine import VolcengineGeneration

pytestmark = pytest.mark.cpu


# Model catalog

# Model discovery, capability probes, and agent connection tests.


class Store:
    def __init__(self, existing=None):
        self.existing = existing
        self.calls = []

    def resolve(self, config_id, kind):
        self.calls.append((config_id, kind))
        if isinstance(self.existing, Exception):
            raise self.existing
        return self.existing


class Scripted:
    def __init__(self, events):
        self.events = events
        self.calls = []
        self.yielded = 0

    async def stream(self, config, payload):
        self.calls.append((config, payload))
        for event in self.events:
            self.yielded += 1
            yield event


class Silent:
    async def stream(self, config, payload):
        await asyncio.Event().wait()
        yield {'type': 'delta', 'text': 'OK'}


def _reader(result):
    calls = []

    async def read(config):
        calls.append(dict(config))
        return result

    return calls, read


def test_save_lists_public_config_and_delete_removes_it(tmp_path):
    catalog = ModelCatalog(ModelConfigs(tmp_path))
    saved = catalog.save('agent', 'https://models.example/v1', 'demo', 'test-secret')
    assert catalog.list()[0]['id'] == saved['id']
    assert 'test-secret' not in str(catalog.list())
    catalog.delete(saved['id'])
    assert catalog.list() == []


def test_discover_reuses_saved_key_for_the_same_address_and_does_not_write(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_discover_reuses_saved_key_for_the_same_address_and_does_not_write(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_discover_uses_typed_key_without_reading_saved_configuration(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_discover_without_a_saved_key_does_not_probe(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_discover_without_auth_does_not_read_a_saved_key(monkeypatch)


def check_discover_reuses_saved_key_for_the_same_address_and_does_not_write(tmp_path, monkeypatch):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('agent', 'https://models.example/v1', 'demo', 'test-secret')
    before = (tmp_path / '.opendirector' / 'models.json').read_bytes()
    calls, read = _reader([{'id': 'model-a'}, {'id': 'model-b'}, {'id': 'model-a'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    found = asyncio.run(ModelCatalog(configs).discover('agent', 'https://models.example/v1', '', '', saved['id']))
    assert found == ['model-a', 'model-b']
    assert calls[0]['apiKey'] == 'test-secret'
    assert calls[0]['modelId'] == 'discovery'
    assert (tmp_path / '.opendirector' / 'models.json').read_bytes() == before
    with pytest.raises(ProjectError, match='不能复用') as caught:
        asyncio.run(ModelCatalog(configs).discover('agent', 'https://other.example/v1', '', '', saved['id']))
    assert caught.value.status == 400
    assert len(calls) == 1


def check_discover_uses_typed_key_without_reading_saved_configuration(monkeypatch):
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    store = Store(AssertionError('saved configuration was read'))
    found = asyncio.run(ModelCatalog(store).discover(
        'agent', 'https://models.example/v1', 'draft', 'typed-secret', str(uuid4())))
    assert found == ['only']
    assert calls[0]['apiKey'] == 'typed-secret'
    assert store.calls == []


def check_discover_without_a_saved_key_does_not_probe(monkeypatch):
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    store = Store({'url': 'https://models.example/v1', 'apiKey': ''})
    with pytest.raises(ProjectError, match='不能复用'):
        asyncio.run(ModelCatalog(store).discover('agent', 'https://models.example/v1', '', '', 'config'))
    assert store.calls == [('config', 'agent')]
    assert calls == []
    with pytest.raises(ProjectError, match='不能复用'):
        asyncio.run(ModelCatalog(store).discover('agent', 'https://models.example/v1', '', '', None))
    assert store.calls == [('config', 'agent')]


def check_discover_without_auth_does_not_read_a_saved_key(monkeypatch):
    calls, read = _reader([{'id': 'sam'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    store = Store(AssertionError('saved configuration was read'))
    found = asyncio.run(ModelCatalog(store).discover(
        'image', 'http://gpu.example/v1', 'sam', '', 'ignored', connection_type='self_hosted',
        protocol='vllm_omni_segmentation', auth_mode='none'))
    assert found == ['sam']
    assert calls[0]['apiKey'] == ''
    assert calls[0]['authMode'] == 'none'


def test_missing_saved_model_is_rejected_before_a_probe(tmp_path, monkeypatch):
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    with pytest.raises(ProjectError, match='所选模型不存在') as caught:
        asyncio.run(ModelCatalog(ModelConfigs(tmp_path)).discover(
            'agent', 'https://models.example/v1', '', '', str(uuid4())))
    assert caught.value.status == 409
    assert calls == []


def test_agent_test_reuses_key_and_requires_visible_text(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_agent_test_reuses_key_and_requires_visible_text(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_agent_test_keeps_provider_payload_rules_and_times_out(tmp_path)


def check_agent_test_reuses_key_and_requires_visible_text(tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('agent', 'https://models.example/v1', 'demo', 'test-secret')
    before = (tmp_path / '.opendirector' / 'models.json').read_bytes()
    tester = Scripted([{'type': 'thinking'}, {'type': 'delta', 'text': ' \n'}, {'type': 'delta', 'text': 'OK'}])
    elapsed = asyncio.run(ModelCatalog(configs, tester).test_agent(
        'https://models.example/v1', 'draft-model', '', saved['id']))
    assert elapsed >= 0
    assert tester.yielded == 3
    config, payload = tester.calls[0]
    assert config['apiKey'] == 'test-secret'
    assert payload['model'] == 'draft-model'
    assert payload['max_tokens'] == 1024
    assert payload['stream'] is True
    assert (tmp_path / '.opendirector' / 'models.json').read_bytes() == before
    with pytest.raises(ProjectError, match='不能复用'):
        asyncio.run(ModelCatalog(configs, tester).test_agent(
            'https://other.example/v1', 'draft-model', '', saved['id']))
    assert len(tester.calls) == 1
    blank = Scripted([{'type': 'delta', 'text': '  '}])
    with pytest.raises(ProjectError, match='未返回正文') as caught:
        asyncio.run(ModelCatalog(configs, blank).test_agent('https://models.example/v1', 'demo', 'typed'))
    assert caught.value.status == 502


def check_agent_test_keeps_provider_payload_rules_and_times_out(tmp_path):
    tester = Scripted([{'type': 'delta', 'text': 'OK'}])
    asyncio.run(ModelCatalog(ModelConfigs(tmp_path), tester).test_agent(
        'https://api.deepseek.com/v1', 'deepseek-chat', 'typed'))
    assert tester.calls[0][1]['thinking'] == {'type': 'enabled'}
    assert tester.calls[0][1]['max_tokens'] == 1024
    with pytest.raises(ProjectError, match='测试超时') as caught:
        asyncio.run(asyncio.wait_for(ModelCatalog(ModelConfigs(tmp_path), Silent()).test_agent(
            'https://models.example/v1', 'demo', 'typed', timeout=0.05), timeout=1))
    assert caught.value.status == 504


def test_agent_test_plain_json_diagnostic_and_retry_with_streaming(tmp_path):
    from opendirector.integrations.chat_completions import ChatCompletions
    from opendirector.integrations.model_capabilities import read_service_models
    from opendirector_api.localization import localized_error_for_language

    configs = ModelConfigs(tmp_path)
    saved = configs.save('agent', 'https://models.example/v1', 'Qwen/Qwen3-0.6B', 'test-secret-key')
    loaded = configs.resolve(saved['id'], 'agent')
    before = (tmp_path / '.opendirector' / 'models.json').read_bytes()
    mode = ['plain']
    requests = []

    def handle(request):
        requests.append((request.method, request.url.path))
        assert request.headers['authorization'] == 'Bearer test-secret-key'
        if request.method == 'GET' and request.url.path == '/v1/models':
            return httpx.Response(200, json={'data': [{'id': 'Qwen/Qwen3-0.6B'}]})
        assert request.method == 'POST' and request.url.path == '/v1/chat/completions'
        assert json.loads(request.content)['stream'] is True
        if mode[0] == 'plain':
            return httpx.Response(200, json={
                'choices': [{'message': {'role': 'assistant', 'content': 'OK'}, 'finish_reason': 'stop'}],
            })
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=(
            b'data: {"choices":[{"delta":{"content":"OK"},"finish_reason":null}]}\n\n'
            b'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'
            b'data: [DONE]\n\n'
        ))

    transport = httpx.MockTransport(handle)
    assert [item['id'] for item in asyncio.run(read_service_models(loaded, transport))] == ['Qwen/Qwen3-0.6B']
    catalog = ModelCatalog(configs, ChatCompletions(transport))
    with pytest.raises(ProjectError) as caught:
        asyncio.run(catalog.test_agent('https://models.example/v1', 'Qwen/Qwen3-0.6B', '', saved['id']))
    error = caught.value
    assert (error.status, error.code) == (502, 'agent_test_stream_required')
    assert '对话测试' in str(error) and 'stream: true' in str(error) and '模型列表' not in str(error)
    assert 'test-secret-key' not in str(error) and 'test-secret-key' not in json.dumps(error.details)
    english = localized_error_for_language('en-US', chinese=str(error), status=error.status, code=error.code)
    assert 'Chat test failed' in english and 'stream: true' in english and 'Nothing was changed' in english
    assert 'model list' not in english.lower()
    assert localized_error_for_language('zh-CN', chinese=str(error), status=error.status, code=error.code) == str(error)
    assert (tmp_path / '.opendirector' / 'models.json').read_bytes() == before

    mode[0] = 'stream'
    elapsed = asyncio.run(catalog.test_agent('https://models.example/v1', 'Qwen/Qwen3-0.6B', '', saved['id']))
    assert elapsed >= 0
    assert requests == [('GET', '/v1/models'), ('POST', '/v1/chat/completions'), ('POST', '/v1/chat/completions')]
    assert (tmp_path / '.opendirector' / 'models.json').read_bytes() == before


def test_agent_test_unrecognized_non_stream_response_is_neutral(tmp_path):
    from opendirector.integrations.chat_completions import ChatCompletions
    from opendirector_api.localization import localized_error_for_language

    def handle(request):
        return httpx.Response(200, headers={'content-type': 'text/plain'}, text='upstream status: ok test-secret-key')

    catalog = ModelCatalog(ModelConfigs(tmp_path), ChatCompletions(httpx.MockTransport(handle)))
    with pytest.raises(ProjectError) as caught:
        asyncio.run(catalog.test_agent('https://models.example/v1', 'demo', 'test-secret-key'))
    error = caught.value
    assert (error.status, error.code) == (502, 'agent_test_stream_unrecognized')
    assert '对话测试' in str(error) and '未收到可识别的流式响应' in str(error)
    assert '不支持' not in str(error) and 'test-secret-key' not in str(error)
    english = localized_error_for_language('en-US', chinese=str(error), status=error.status, code=error.code)
    assert 'Chat test' in english and 'does not support' not in english.lower() and 'Nothing was changed' in english


def test_agent_test_connect_timeout_uses_chat_stage_diagnostic(tmp_path):
    from opendirector.integrations.chat_completions import ChatCompletions
    from opendirector_api.localization import localized_error_for_language

    def handle(request):
        raise httpx.ConnectTimeout('private timeout detail test-secret-key', request=request)

    catalog = ModelCatalog(ModelConfigs(tmp_path), ChatCompletions(httpx.MockTransport(handle)))
    with pytest.raises(ProjectError) as caught:
        asyncio.run(catalog.test_agent('https://models.example/v1', 'demo', 'test-secret-key'))
    error = caught.value
    assert (error.status, error.code) == (504, 'agent_test_timeout')
    message = str(error)
    assert '对话测试' in message and '超时' in message
    for forbidden in ('提交结果不明', '不会自动重新提交', '已生成内容', 'test-secret-key'):
        assert forbidden not in message and forbidden not in json.dumps(error.details)
    english = localized_error_for_language('en-US', chinese=message, status=error.status, code=error.code)
    assert 'chat test timed out' in english.lower()
    assert 'submission' not in english.lower() and 'resubmit' not in english.lower()
    assert error.details == {'stage': 'chat_test'}


def test_agent_connection_test_limits_minimax_thinking(tmp_path_factory):
    for model_id in ['MiniMax-M4', 'MiniMax-M3.1-Flash']:
        for region in ['cn', 'io']:
            tmp_path = tmp_path_factory.mktemp('case')
            tester = Scripted([{'type': 'thinking'}, {'type': 'delta', 'text': 'OK'}])
            asyncio.run(ModelCatalog(ModelConfigs(tmp_path), tester).test_agent(
                f'https://api.minimax.{region}/v1', model_id, 'fixture-key'))
            _, payload = tester.calls[0]
            assert payload['reasoning_effort'] == 'low'
            assert payload['max_tokens'] == 1024


def test_capability_preset_does_not_probe_or_require_a_key(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_capability_preset_does_not_probe_or_require_a_key(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_capability_probe_reuses_key_only_for_the_same_address(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_capability_probe_accepts_a_saved_blank_key_that_discovery_rejects(monkeypatch)


def check_capability_preset_does_not_probe_or_require_a_key(monkeypatch):
    calls, read = _reader({'outputs': []})
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_video_capabilities', read)
    store = Store(AssertionError('saved configuration was read'))
    result = asyncio.run(ModelCatalog(store).capabilities(
        'video', 'http://model.test/v1', 'custom-video', '', source='preset', connection_type='self_hosted',
        protocol='vllm_omni', auth_mode='bearer', video_adapter='fasth3'))
    config = {**model_fields('http://model.test/v1', 'custom-video', ''), 'kind': 'video',
              **connection_fields('video', 'self_hosted', 'vllm_omni', 'bearer', None), 'videoAdapter': 'fasth3'}
    assert result == input_rules(config).get('videoCapabilities')
    assert calls == []
    assert store.calls == []
    with pytest.raises(ProjectError, match='仅适用于视频'):
        asyncio.run(ModelCatalog(store).capabilities('image', 'not a url', 'x', '', source='service'))


def check_capability_probe_reuses_key_only_for_the_same_address(tmp_path, monkeypatch):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('video', 'http://model.test/v1', 'custom-video', 'test-secret',
                         connection_type='self_hosted', protocol='vllm_omni', auth_mode='bearer',
                         video_adapter='standard')
    before = (tmp_path / '.opendirector' / 'models.json').read_bytes()
    calls, read = _reader({'outputs': []})
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_video_capabilities', read)
    result = asyncio.run(ModelCatalog(configs).capabilities(
        'video', 'http://model.test/v1', 'custom-video', '', source='service', config_id=saved['id'],
        connection_type='self_hosted', protocol='vllm_omni', auth_mode='bearer', video_adapter='standard'))
    assert result == {'outputs': []}
    assert calls[0]['apiKey'] == 'test-secret'
    assert (tmp_path / '.opendirector' / 'models.json').read_bytes() == before
    with pytest.raises(ProjectError, match='不能复用'):
        asyncio.run(ModelCatalog(configs).capabilities(
            'video', 'http://different.test/v1', 'custom-video', '', source='service', config_id=saved['id'],
            connection_type='self_hosted', protocol='vllm_omni', auth_mode='bearer'))
    assert len(calls) == 1


def check_capability_probe_accepts_a_saved_blank_key_that_discovery_rejects(monkeypatch):
    calls, read = _reader({'outputs': []})
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_video_capabilities', read)
    store = Store({'url': 'http://model.test/v1', 'apiKey': ''})
    result = asyncio.run(ModelCatalog(store).capabilities(
        'video', 'http://model.test/v1', 'custom-video', '', source='service', config_id='config',
        connection_type='self_hosted', protocol='vllm_omni', auth_mode='bearer'))
    assert result == {'outputs': []}
    assert calls[0]['apiKey'] == ''
    assert store.calls == [('config', 'video')]


def test_preferences_round_trip_through_the_settings_store(tmp_path, monkeypatch):
    monkeypatch.delenv('OPENDIRECTOR_GENERATED_VIDEO_MAX_MIB', raising=False)
    service = Preferences(tmp_path)
    assert service.get() == {'removeWatermark': True, 'generatedVideoMaxMiB': 256}
    assert service.update({'removeWatermark': False}) == {
        'removeWatermark': False, 'generatedVideoMaxMiB': 256,
    }
    expected = {'removeWatermark': False, 'generatedVideoMaxMiB': 512}
    assert service.update({'generatedVideoMaxMiB': 512}) == expected
    assert Preferences(tmp_path).get() == expected


def test_discover_many_isolates_kind_failures_and_keeps_each_protocol(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_discover_many_isolates_kind_failures_and_keeps_each_protocol(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_discover_many_reports_an_incompatible_protocol_as_that_kind_error(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_discover_many_route_serves_each_kind_and_rejects_more_than_five(tmp_path, monkeypatch)


def check_discover_many_isolates_kind_failures_and_keeps_each_protocol(tmp_path, monkeypatch):
    configs = ModelConfigs(tmp_path)
    seen = []

    async def read(config):
        seen.append(config)
        if config['kind'] == 'agent':
            raise ProjectError('读取模型声明失败（HTTP 401），未修改配置。', code='model_list_http_error')
        return [{'id': f"{config['kind']}-a"}, {'id': f"{config['kind']}-b"}]

    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    results = asyncio.run(ModelCatalog(configs).discover_many(
        [{'kind': 'agent'}, {'kind': 'image', 'protocol': 'openai'}, {'kind': 'video', 'protocol': 'minimax_video_v2'}],
        'https://models.example/v1', 'typed-secret'))
    assert [item['kind'] for item in results] == ['agent', 'image', 'video']
    assert results[0]['models'] == []
    assert results[0]['error']['code'] == 'model_list_http_error'
    assert results[1] == {'kind': 'image', 'protocol': 'openai', 'models': ['image-a', 'image-b'], 'error': None}
    assert results[2]['protocol'] == 'minimax_video_v2' and results[2]['models']
    assert all(item['apiKey'] == 'typed-secret' for item in seen)
    assert not (tmp_path / '.opendirector' / 'models.json').exists()


def check_discover_many_reports_an_incompatible_protocol_as_that_kind_error(tmp_path, monkeypatch):
    calls, read = _reader([{'id': 'unused'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    results = asyncio.run(ModelCatalog(ModelConfigs(tmp_path)).discover_many(
        [{'kind': 'video', 'protocol': 'openai'}], 'https://models.example/v1', 'typed-secret'))
    assert results[0]['models'] == []
    assert results[0]['error']['code'] == 'invalid_input'
    assert calls == []


def check_discover_many_route_serves_each_kind_and_rejects_more_than_five(tmp_path, monkeypatch):
    from fastapi.testclient import TestClient
    from opendirector.infrastructure.local_projects import LocalProjects
    from opendirector_api.main import create_app

    async def read(config):
        if config['kind'] == 'agent':
            raise ProjectError('读取模型声明失败（HTTP 401），未修改配置。', code='model_list_http_error')
        assert config['url'] == 'https://models.example/v1'
        return [{'id': f"{config['kind']}-a"}]

    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    api = TestClient(create_app(LocalProjects(tmp_path)), headers={'X-OpenDirector-Request': '1'})
    response = api.post('/api/model-configs/discover-many', json={
        'url': 'https://models.example/v1', 'apiKey': 'typed-secret', 'authMode': 'bearer',
        'kinds': [{'kind': 'agent'}, {'kind': 'image', 'protocol': 'openai'}]})
    assert response.status_code == 200
    results = response.json()['results']
    assert [item['kind'] for item in results] == ['agent', 'image']
    assert results[0]['models'] == []
    assert results[0]['error']['code'] == 'model_list_http_error'
    assert results[1] == {'kind': 'image', 'protocol': 'openai', 'models': ['image-a'], 'error': None}
    too_many = api.post('/api/model-configs/discover-many', json={
        'url': 'https://models.example/v1', 'kinds': [{'kind': 'agent'}] * 6})
    assert too_many.status_code == 422


# Omni exported video capabilities

# Consume the actual Omni endpoint exports without renewing their timestamps.


def test_exported_endpoint_roles():
    for name, capability, status, reason in [
        ('wan-i2v', 'video.first_frame', 'available', 'supported'),
        ('wan-vace', 'video.first_frame', 'unavailable', 'input_unsupported'),
        ('seedvr2', 'video.edit', 'unavailable', 'input_unsupported'),
        ('h3-single-t2va', 'video.edit', 'unknown', 'declaration_incomplete'),
    ]:
        check_exported_endpoint_roles(name, capability, status, reason)


def check_exported_endpoint_roles(name, capability, status, reason):
    raw = json.loads((Path(__file__).resolve().parents[2] / 'fixtures' / 'omni_capabilities' / f'{name}.json').read_text())
    clock = [timestamp(raw['observed_at'])]
    probe = CapabilityProbe(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=raw)),
                            clock=lambda: clock[0], wall_clock=lambda: clock[0])
    config = {'id': 'exported', 'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://fixture/v1',
              'modelId': 'public-primary', 'connectionType': 'self_hosted'}
    try:
        availability = ModelAvailability(None, probe)
        availability.prepare(config)
        request = tool_request(config, capability, actual=True)
        result = availability.decision(config, request)
        assert (result['status'], result['reasonCode']) == (status, reason)
        assert (request.operation, request.profile) in candidates_for(capability)
        assert request.required_roles == frozenset(required_roles_for(capability))
        assert resolve(raw)['capabilities'][capability] == ('missing' if status == 'unavailable' else status)
        # A positive/negative role result must actually use the exported facts;
        # after expiry those facts cannot reject or grant this request.
        clock[0] += 30
        assert availability.decision(config, request)['status'] == 'unknown'
    finally:
        probe.close()


# Ark plan models

# Ark Agent Plan documents one model set per modality; rules must cover it.


BASE = 'https://ark.cn-beijing.volces.com/api/plan/v3'


def config(kind, model):
    return {'kind': kind, 'modelId': model, 'url': BASE, 'apiKey': 'private', 'protocol': 'volcengine'}


def test_documented_image_models_share_the_seedream_contract():
    for model in [
        'doubao-seedream-5.5',
        'doubao-seedream-5.0-pro',
        'doubao-seedream-5.0-flash',
    ]:
        rules = input_rules(config('image', model))
        assert rules['profile'] == 'seedream-5.0-pro'
        assert rules['maxImages'] == 10


def test_seedance_25_reaches_thirty_seconds_with_the_full_reference_budget():
    for model in [
        'doubao-seedance-2.5',
        'doubao-seedance-2-5-260628',
    ]:
        rules = input_rules(config('video', model))
        assert rules['profile'] == 'seedance-2.5'
        assert rules['outputResolutions'] == ['480P', '720P', '1080P', '4K']
        assert [item['durations'] for item in rules['videoCapabilities']['outputs']][0][-1] == 30
        assert [item['durations'] for item in rules['videoCapabilities']['outputs']][0][0] == 4
        assert (rules['maxImages'], rules['maxVideos'], rules['maxAudios']) == (30, 10, 10)
        assert rules['videoModes'] == ['first_frame', 'reference']


def test_seedance_25_flash_is_capped_at_720p_and_smaller_references():
    for model in [
        'doubao-seedance-2.5-flash',
        'doubao-seedance-2-5-flash-261115',
    ]:
        rules = input_rules(config('video', model))
        assert rules['profile'] == 'seedance-2.5'
        assert rules['outputResolutions'] == ['480P', '720P']
        assert (rules['maxImages'], rules['maxVideos'], rules['maxAudios']) == (10, 5, 5)


def test_seedance_20_keeps_its_fifteen_second_contract():
    for model, variant, last_second in [
        ('doubao-seedance-2.0', 'full', 15),
        ('doubao-seedance-2-0-fast-260128', 'fast', 15),
        ('doubao-seedance-2-0-mini-260615', 'mini', 15),
    ]:
        assert seedance_20_variant(model) == variant
        rules = input_rules(config('video', model))
        assert rules['profile'] == 'seedance-2.0'
        assert [item['durations'] for item in rules['videoCapabilities']['outputs']][0][-1] == last_second


def test_variant_parsers_do_not_confuse_the_two_families():
    assert seedance_25_variant('doubao-seedance-2.0') is None
    assert seedance_20_variant('doubao-seedance-2.5') is None
    assert seedance_25_variant('doubao-seedance-2.5') == 'full'
    assert seedance_25_variant('doubao-seedance-2.5-flash') == 'flash'


def test_observed_gateway_alias_keeps_the_full_contract_and_model_identity():
    selected = {**config('video', 'ByteDance-Seedance-2.5'), 'url': 'https://gateway.test/doubao/api/v3'}
    assert seedance_25_variant(selected['modelId']) == 'full'
    assert input_rules(selected) == input_rules(config('video', 'doubao-seedance-2.5'))
    assert selected['modelId'] == 'ByteDance-Seedance-2.5'


def test_unobserved_gateway_names_do_not_gain_video_reference_capabilities():
    for model in ['ByteDance-Seedance-2.5-custom', 'ByteDance-Seedance-2.5-flash', 'custom-video']:
        selected = {**config('video', model), 'url': 'https://gateway.test/doubao/api/v3'}
        assert seedance_25_variant(model) is None
        assert input_rules(selected)['maxVideos'] == 0


def test_voice_resource_id_needs_no_video_or_image_contract():
    rules = input_rules(config('audio', 'seed-tts-2.0'))
    assert rules['profile'] == 'tts'
    assert rules['allowedKinds'] == []


# Ark video references

# Ark video inputs reach the wire through the existing connection-owned TOS uploader.


STORAGE = dict(accessKey='storage-ak', secretKey='storage-sk', bucket='fixture-bucket', region='cn-beijing')
DATA = (Path(__file__).resolve().parents[2] / 'fixtures/timeline-text/visual-a.mp4').read_bytes()


class Media:
    def __init__(self, mime):
        self.mime = mime
        self.id = str(uuid4())

    def asset(self, project_id, asset_id):
        assert asset_id == self.id
        return DATA, dict(id=self.id, name='reference.mov' if self.mime == 'video/quicktime' else 'reference.mp4',
            type=self.mime, kind='video', durationMs=1000,
            fingerprint='sha256:' + hashlib.sha256(DATA).hexdigest())


def configuration(*, model='doubao-seedance-2.5', url=BASE, **extra):
    return dict(kind='video', modelId=model, url=url, apiKey='model-key',
                protocol='volcengine', authMode='bearer', **extra)


def task(media):
    return dict(id=str(uuid4()), projectId=str(uuid4()), kind='video', videoMode='reference',
                prompt='Follow the reference motion', referenceIds=[media.id],
                parameters={'duration': 5.0, 'resolution': '720p'})


def test_video_bytes_are_uploaded_and_the_signed_url_reaches_ark():
    for model, url in [('doubao-seedance-2.5', BASE),
                                         ('ByteDance-Seedance-2.5', 'https://gateway.test/doubao/api/v3')]:
        for mime, suffix in [('video/mp4', '.mp4'), ('video/quicktime', '.mov')]:
            check_video_bytes_are_uploaded_and_the_signed_url_reaches_ark(mime, suffix, model, url)


def check_video_bytes_are_uploaded_and_the_signed_url_reaches_ark(mime, suffix, model, url):
    media = Media(mime)
    request = task(media)
    before = json.loads(json.dumps(request))
    uploads, posts, accepted = [], [], []

    def handle(http):
        if http.url.host.endswith('.tos-cn-beijing.volces.com'):
            assert http.method == 'PUT'
            assert http.content == DATA
            assert http.headers['content-type'] == mime
            assert http.url.path.endswith(suffix)
            assert 'storage-ak' in http.headers['authorization']
            assert 'model-key' not in str(http.headers)
            uploads.append(http)
            return httpx.Response(200)
        if http.method == 'POST':
            assert http.headers['authorization'] == 'Bearer model-key'
            assert 'storage-sk' not in str(http.headers)
            posts.append(json.loads(http.content))
            return httpx.Response(200, json={'id': 'remote-original'})
        if http.url.host == 'cdn.test':
            assert 'authorization' not in http.headers
            return httpx.Response(200, content=b'fixture-output')
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://cdn.test/result.mp4'}})

    async def submitted(value):
        accepted.append(value)

    provider = VolcengineGeneration(media, httpx.MockTransport(handle), poll_interval=0)
    assert asyncio.run(provider.generate(configuration(model=model, url=url, storage=STORAGE), request, submitted)) == ('mp4', b'fixture-output')
    assert len(uploads) == len(posts) == 1
    assert accepted == ['remote-original']
    content = posts[0]['content']
    assert [part['type'] for part in content] == ['text', 'video_url']
    assert content[1]['role'] == 'reference_video'
    url = httpx.URL(content[1]['video_url']['url'])
    assert url.host == uploads[0].url.host and url.path == uploads[0].url.path
    assert url.params['X-Tos-Expires'] == '3600'
    assert url.params['X-Tos-Signature']
    assert posts[0]['model'] == model
    assert posts[0]['duration'] == 5 and type(posts[0]['duration']) is int
    assert request == before


def test_missing_storage_stops_preparation_and_submission_without_network():
    check_missing_storage_stops_preparation_and_submission_without_network()
    check_failed_storage_upload_does_not_submit_text_only()
    check_changed_reference_bytes_stop_before_upload_or_model_submission()


def check_missing_storage_stops_preparation_and_submission_without_network():
    media = Media('video/mp4')
    request = task(media)
    calls = []
    provider = VolcengineGeneration(media, httpx.MockTransport(lambda http: calls.append(http)))
    with pytest.raises(ProjectError) as prepared:
        provider.prepare_inputs(request['projectId'], request, configuration())
    assert prepared.value.code == 'seed_audio_storage'
    with pytest.raises(ProjectError):
        asyncio.run(provider.generate(configuration(), request, None))
    assert calls == []


def check_failed_storage_upload_does_not_submit_text_only():
    media = Media('video/mp4')
    calls = []
    def handle(http):
        calls.append(http)
        assert http.method == 'PUT'
        return httpx.Response(403)
    provider = VolcengineGeneration(media, httpx.MockTransport(handle))
    with pytest.raises(ProjectError) as failure:
        asyncio.run(provider.generate(configuration(storage=STORAGE), task(media), None))
    assert failure.value.code == 'seed_audio_storage_rejected'
    assert len(calls) == 1


def check_changed_reference_bytes_stop_before_upload_or_model_submission():
    class ChangedMedia(Media):
        def asset(self, *args):
            data, meta = super().asset(*args)
            return data + b'changed', meta
    media = ChangedMedia('video/mp4')
    calls = []
    provider = VolcengineGeneration(media, httpx.MockTransport(lambda request: calls.append(request)))
    with pytest.raises(ProjectError):
        asyncio.run(provider.generate(configuration(storage=STORAGE), task(media), None))
    assert calls == []


def test_recovery_only_polls_original_task_without_reading_or_uploading_inputs():
    check_recovery_only_polls_original_task_without_reading_or_uploading_inputs()
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_mixed_inputs_keep_roles_video_order_and_shared_uploads(monkeypatch)


def check_recovery_only_polls_original_task_without_reading_or_uploading_inputs():
    class MissingMedia:
        def asset(self, *args):
            raise AssertionError('Recovery must not read old references')
    calls = []
    def handle(http):
        calls.append(http)
        assert http.method == 'GET'
        if http.url.host == 'cdn.test':
            return httpx.Response(200, content=b'original-result')
        assert http.url.path.endswith('/remote-original')
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://cdn.test/original.mp4'}})
    provider = VolcengineGeneration(MissingMedia(), httpx.MockTransport(handle))
    request = dict(kind='video', externalTaskId='remote-original', prompt='saved prompt')
    assert asyncio.run(provider.generate(configuration(), request, None)) == ('mp4', b'original-result')
    assert len(calls) == 2


def check_mixed_inputs_keep_roles_video_order_and_shared_uploads(monkeypatch):
    one = 'data:video/mp4;base64,' + base64.b64encode(b'video-one').decode()
    two = 'data:video/quicktime;base64,' + base64.b64encode(b'video-two').decode()
    prepared = dict(prompt='mixed', images=['data:image/png;base64,aW1hZ2U='], imageRoles=['reference_image'],
                    audios=['data:audio/wav;base64,YXVkaW8='], videos=[one, two, one],
                    rules={'requestBytes': 100000})
    monkeypatch.setattr('opendirector.integrations.volcengine.generation_references', lambda *args: prepared)
    uploads, bodies = [], []
    def handle(http):
        if http.method == 'PUT':
            uploads.append(http.content)
            return httpx.Response(200)
        if http.method == 'POST':
            bodies.append(json.loads(http.content))
            return httpx.Response(200, json={'id': 'mixed-original'})
        if http.url.host == 'cdn.test':
            return httpx.Response(200, content=b'mixed-result')
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://cdn.test/mixed.mp4'}})
    async def accepted(value):
        assert value == 'mixed-original'
    provider = VolcengineGeneration(None, httpx.MockTransport(handle))
    asyncio.run(provider.generate(configuration(storage=STORAGE), dict(id='mixed', kind='video',
        videoMode='reference', prompt='mixed', parameters={}), accepted))
    assert uploads == [b'video-one', b'video-two']
    content = bodies[0]['content']
    assert [p['type'] for p in content] == ['text', 'image_url', 'audio_url', 'video_url', 'video_url', 'video_url']
    assert [p['role'] for p in content[1:]] == ['reference_image', 'reference_audio'] + ['reference_video'] * 3
    assert content[3]['video_url'] == content[5]['video_url']
    assert content[3]['video_url'] != content[4]['video_url']


def test_video_availability_describes_the_actual_request():
    from types import SimpleNamespace

    from opendirector.application.providers.model_availability import generation_request
    reference = SimpleNamespace(transmission='content', role='reference', asset=SimpleNamespace(kind='video'))
    spec = SimpleNamespace(kind='video', parameters=SimpleNamespace(videoMode='reference'))
    request = generation_request(configuration(), spec, [reference], parameters={'duration': 5.0})
    assert request.profile == 'video_to_video'
    assert request.path == '/api/plan/v3/contents/generations/tasks'
    assert dict(request.input_counts) == {'text': 1, 'video': 1, 'reference_video': 1}


def test_http_admission_and_completed_job_preserve_video_input(tmp_path_factory):
    for configured in [False, True]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_http_admission_and_completed_job_preserve_video_input(tmp_path, monkeypatch, configured)


def check_http_admission_and_completed_job_preserve_video_input(tmp_path, monkeypatch, configured):
    import time

    from fastapi.testclient import TestClient
    from opendirector.application.creation import creation_generation
    from opendirector.infrastructure.local_projects import LocalProjects
    from opendirector.integrations.providers import GenerationProviders
    from opendirector_api.main import create_app

    posts, uploads = [], []
    def handle(http):
        if http.url.host.endswith('.tos-cn-beijing.volces.com'):
            assert http.method == 'PUT' and http.content == DATA
            uploads.append(http)
            return httpx.Response(200)
        if http.method == 'POST':
            posts.append(json.loads(http.content))
            return httpx.Response(200, json={'id': 'http-original'})
        if http.url.host == 'cdn.test':
            return httpx.Response(200, content=DATA)
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://cdn.test/fixture.mp4'}})
    monkeypatch.setattr(creation_generation, 'GenerationProviders',
        lambda media: GenerationProviders(media, httpx.MockTransport(handle), poll_interval=0))
    pid, session = str(uuid4()), str(uuid4())
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': session}
    path = f'/api/creation/projects/{pid}'
    with TestClient(create_app(LocalProjects(tmp_path)), headers=headers) as client:
        def command(kind, payload, versions=()):
            response = client.post(path + '/commands', json=dict(commandId=str(uuid4()), projectId=pid,
                type=kind, payload=payload, expectedVersions=list(versions)))
            assert response.status_code == 200, response.text
            return response.json()
        model = client.post('/api/model-configs', json=dict(kind='video', url=BASE,
            protocol='volcengine', modelId='doubao-seedance-2.5', apiKey='model-key', capabilityAutoCheck=False)).json()
        if configured:
            assert client.post(f"/api/model-services/{model['id']}/storage", json=STORAGE).status_code == 200
        assert command('project.create', {'name': 'Ark video HTTP test'})['status'] == 'applied'
        assert client.post(path + '/open').status_code == 200
        upload = str(uuid4())
        assert client.put(path + '/uploads/' + upload, content=DATA,
            headers={'X-Asset-Name': 'reference.mp4', 'X-Asset-Kind': 'video'}).status_code == 200
        assert command('asset.import', dict(uploadHandle=upload, name='reference.mp4', expectedKind='video'))['status'] == 'applied'
        asset = client.get(path).json()['assets'][-1]
        spec_id, item_id = str(uuid4()), str(uuid4())
        assert command('creation.batch', {'operations': [
            {'type': 'generationSpec.create', 'payload': {'spec': dict(id=spec_id, projectId=pid,
                kind='video', purpose='generation', modelConfigId=model['id'], prompt='Follow the reference motion',
                parameters={'videoMode': 'reference', 'durationSeconds': 5.0, 'resolution': '720P'})}},
            {'type': 'canvas.show', 'payload': {'item': dict(id=item_id, projectId=pid, kind='video',
                binding={'role': 'generation', 'objectRef': {'id': spec_id}})}}
        ]})['status'] == 'applied'
        def versions():
            snapshot = client.get(path).json()
            spec = next(x for x in snapshot['generationSpecs'] if x['id'] == spec_id)
            item = next(x for x in snapshot['canvasItems'] if x['id'] == item_id)
            return [dict(objectType='generation_spec', id=spec_id, revision=spec['revision']),
                    dict(objectType='canvas_item', id=item_id, revision=item['revision'])]
        assert command('reference.add', {'reference': dict(id=str(uuid4()), projectId=pid,
            targetSpecId=spec_id, role='reference', binding='pinned',
            source={k: asset[k] for k in ('revision', 'fingerprint', 'kind')} | {'assetId': asset['id']})}, versions())['status'] == 'applied'
        receipt = command('generation.submit', dict(specId=spec_id, expectedSpecRevision=versions()[0]['revision'],
            originItemId=item_id), versions())
        if not configured:
            assert receipt['status'] == 'rejected'
            assert receipt['issues'][0]['code'] == 'seed_audio_storage'
            assert client.get(path).json()['jobs'] == []
            assert posts == uploads == []
            return
        assert receipt['status'] == 'accepted', receipt
        for _ in range(100):
            snapshot = client.get(path).json()
            job = snapshot['jobs'][-1]
            if job['status'] in {'failed', 'succeeded'}:
                break
            time.sleep(.05)
        assert job['status'] == 'succeeded', job.get('errorDetails')
        assert len(uploads) == len(posts) == 1
        assert job['inputSnapshot']['references'][0]['asset']['assetId'] == asset['id']
        assert job['inputSnapshot']['references'][0]['transmission'] == 'content'
        assert posts[0]['content'][1]['type'] == 'video_url'
        stored = json.dumps(snapshot)
        assert all(secret not in stored for secret in ('storage-ak', 'storage-sk', 'model-key', 'X-Tos-Signature'))
