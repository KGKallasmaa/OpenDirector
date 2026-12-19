"""Model discovery, capability probes, and agent connection tests."""
import asyncio
import json
from uuid import uuid4

import pytest

from opendirector.application.providers.model_catalog import ModelCatalog
from opendirector.application.preferences import Preferences
from opendirector.domain.input_rules import input_rules
from opendirector.domain.providers.model_connection import connection_fields, model_fields
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.http_settings import trust_environment


pytestmark = pytest.mark.cpu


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


def test_discover_reuses_saved_key_for_the_same_address_and_does_not_write(tmp_path, monkeypatch):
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


def test_discover_uses_typed_key_without_reading_saved_configuration(monkeypatch):
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    store = Store(AssertionError('saved configuration was read'))
    found = asyncio.run(ModelCatalog(store).discover(
        'agent', 'https://models.example/v1', 'draft', 'typed-secret', str(uuid4())))
    assert found == ['only']
    assert calls[0]['apiKey'] == 'typed-secret'
    assert store.calls == []


def test_discover_without_a_saved_key_does_not_probe(monkeypatch):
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


def test_discover_without_auth_does_not_read_a_saved_key(monkeypatch):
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


def test_discover_proxy_mode_defaults_and_explicit_self_hosted_system_proxy(monkeypatch):
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    store = Store(AssertionError('saved configuration was read'))
    url = 'http://192.168.1.20:8093/v1'
    asyncio.run(ModelCatalog(store).discover(
        'agent', url, 'draft', 'typed-secret', connection_type='self_hosted',
        auth_mode='bearer', proxy_mode='system'))
    explicit = calls[-1]
    assert explicit['proxyMode'] == 'system'
    assert trust_environment(url, config=explicit) is True
    assert trust_environment('https://cdn.example/result.png', config=explicit) is True
    assert trust_environment('http://127.0.0.1:9000/v1', config=explicit) is False
    asyncio.run(ModelCatalog(store).discover(
        'agent', url, 'draft', 'typed-secret', connection_type='self_hosted', auth_mode='bearer'))
    assert calls[-1]['proxyMode'] == 'direct'
    assert trust_environment(url, config=calls[-1]) is False
    asyncio.run(ModelCatalog(store).discover(
        'agent', url, 'draft', 'typed-secret', connection_type='api', auth_mode='bearer'))
    assert calls[-1]['proxyMode'] == 'system'
    assert trust_environment(url, config=calls[-1]) is True


@pytest.mark.parametrize('explicit', [False, True])
def test_discover_and_test_with_saved_proxy_marker_preserve_legacy_or_explicit(tmp_path, monkeypatch, explicit):
    configs = ModelConfigs(tmp_path)
    config_id, provider_id = str(uuid4()), str(uuid4())
    url = 'http://192.168.1.20:8093/v1'
    document = {
        'version': 1,
        'services': {provider_id: {'url': url, 'apiKey': '', 'connectionType': 'self_hosted', 'authMode': 'none'}},
        'models': [{'id': config_id, 'kind': 'agent', 'providerId': provider_id,
                    'modelId': 'demo', 'protocol': 'openai', 'proxyMode': 'system'}],
    }
    if explicit:
        document['explicitProxyModeIds'] = [config_id]
    configs.path.write_text(json.dumps(document))
    calls, read = _reader([{'id': 'only'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    found = asyncio.run(ModelCatalog(configs).discover(
        'agent', url, '', '', config_id, connection_type='self_hosted',
        auth_mode='none', proxy_mode='system'))
    assert found == ['only']
    draft = calls[-1]
    assert draft['proxyMode'] == 'system' and draft['proxyModeExplicit'] is explicit
    assert trust_environment(url, config=draft) is explicit
    assert trust_environment('https://cdn.example/result.png', config=draft) is True
    tester = Scripted([{'type': 'delta', 'text': 'OK'}])
    asyncio.run(ModelCatalog(configs, tester).test_agent(
        url, 'demo', '', config_id, connection_type='self_hosted',
        auth_mode='none', proxy_mode='system'))
    tested = tester.calls[0][0]
    assert tested['proxyModeExplicit'] is explicit
    assert trust_environment(url, config=tested) is explicit


def test_agent_test_reuses_key_and_requires_visible_text(tmp_path):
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


def test_agent_test_keeps_provider_payload_rules_and_times_out(tmp_path):
    tester = Scripted([{'type': 'delta', 'text': 'OK'}])
    asyncio.run(ModelCatalog(ModelConfigs(tmp_path), tester).test_agent(
        'https://api.deepseek.com/v1', 'deepseek-chat', 'typed'))
    assert tester.calls[0][1]['thinking'] == {'type': 'enabled'}
    assert tester.calls[0][1]['max_tokens'] == 1024
    with pytest.raises(ProjectError, match='测试超时') as caught:
        asyncio.run(asyncio.wait_for(ModelCatalog(ModelConfigs(tmp_path), Silent()).test_agent(
            'https://models.example/v1', 'demo', 'typed', timeout=0.05), timeout=1))
    assert caught.value.status == 504


@pytest.mark.parametrize('region', ['cn', 'io'])
@pytest.mark.parametrize('model_id', ['MiniMax-M4', 'MiniMax-M3.1-Flash'])
def test_agent_connection_test_limits_minimax_thinking(tmp_path, region, model_id):
    tester = Scripted([{'type': 'thinking'}, {'type': 'delta', 'text': 'OK'}])
    asyncio.run(ModelCatalog(ModelConfigs(tmp_path), tester).test_agent(
        f'https://api.minimax.{region}/v1', model_id, 'fixture-key'))
    _, payload = tester.calls[0]
    assert payload['reasoning_effort'] == 'low'
    assert payload['max_tokens'] == 1024


def test_capability_preset_does_not_probe_or_require_a_key(monkeypatch):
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


def test_capability_probe_reuses_key_only_for_the_same_address(tmp_path, monkeypatch):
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


def test_capability_probe_accepts_a_saved_blank_key_that_discovery_rejects(monkeypatch):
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


def test_discover_many_isolates_kind_failures_and_keeps_each_protocol(tmp_path, monkeypatch):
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


def test_discover_many_reports_an_incompatible_protocol_as_that_kind_error(tmp_path, monkeypatch):
    calls, read = _reader([{'id': 'unused'}])
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_service_models', read)
    results = asyncio.run(ModelCatalog(ModelConfigs(tmp_path)).discover_many(
        [{'kind': 'video', 'protocol': 'openai'}], 'https://models.example/v1', 'typed-secret'))
    assert results[0]['models'] == []
    assert results[0]['error']['code'] == 'invalid_input'
    assert calls == []


def test_discover_many_route_serves_each_kind_and_rejects_more_than_five(tmp_path, monkeypatch):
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
