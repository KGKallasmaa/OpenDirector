import asyncio
import io
import json
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from PIL import Image

from opendirector.agent.model_gateway import ModelGateway
from opendirector.application.providers.model_availability import requests_for
from opendirector.domain.generation import GenerationError
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import bailian
from opendirector.domain.providers.model_connection import connection_key
from opendirector.domain.providers.capabilities import ChatRequest, ImageRequest, SpeechRequest
from opendirector.domain.voices import effective_speech_voice
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.integrations.chat_completions import ChatCompletions
from opendirector.integrations.model_adapters import (
    BailianImages,
    BailianSpeech,
    OpenAIChat,
    adapter_for,
)
from opendirector.integrations import model_capabilities
from opendirector.integrations.model_capabilities import read_service_models
from opendirector_api.localization import localized_error_for_language
from opendirector_api.main import create_app


pytestmark = pytest.mark.cpu

SECRET = 'bailian-private-test-key'
URL = 'https://dashscope.aliyuncs.com/compatible-mode/v1'
WORKSPACE_URL = 'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1'
RESULT = 'https://93.184.215.14/result.png?signature=fixture-result-signature'
SPEECH_RESULT = 'https://93.184.215.14/speech.wav?signature=fixture-result-signature'
NATIVE_PATH = '/api/v1/services/aigc/multimodal-generation/generation'
IMAGE_CONFIG = dict(kind='image', url=URL, modelId='qwen-image-3.0', apiKey=SECRET,
                    protocol='bailian_image', connectionType='api', authMode='bearer')
AUDIO_CONFIG = dict(kind='audio', url=URL, modelId='qwen3-tts-flash', apiKey=SECRET,
                    protocol='bailian_audio', connectionType='api', authMode='bearer')
VIDEO_CONFIG = dict(kind='video', url=URL, modelId='happywan-prime', apiKey=SECRET,
                    protocol='happywan_video', connectionType='api', authMode='bearer')
AGENT_CONFIG = dict(kind='agent', url=URL, modelId='qwen3.8-max', apiKey=SECRET,
                    protocol='openai', connectionType='api', authMode='bearer')
ENTRIES = [
    {'kind': 'agent', 'protocol': 'openai', 'modelIds': ['qwen3.8-max']},
    {'kind': 'image', 'protocol': 'bailian_image', 'modelIds': ['qwen-image-3.0']},
    {'kind': 'video', 'protocol': 'happywan_video', 'modelIds': ['happywan-prime']},
    {'kind': 'audio', 'protocol': 'bailian_audio', 'modelIds': ['qwen3-tts-flash']},
]


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture
def api(tmp_path):
    store = LocalProjects(tmp_path)
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}
    with TestClient(create_app(store), headers=headers) as client:
        yield client, store


def picture(format='PNG', size=(32, 24)):
    output = io.BytesIO()
    Image.new('RGB', size, 'green').save(output, format=format)
    return output.getvalue()


def wave():
    return b'RIFF' + (36).to_bytes(4, 'little') + b'WAVE' + b'\x00' * 32


def connection_payload(entries=None, **changes):
    return {'url': URL, 'apiKey': SECRET, 'connectionType': 'api', 'authMode': 'bearer',
            'entries': entries if entries is not None else ENTRIES, **changes}


@pytest.mark.parametrize('url', [
    'https://dashscope.aliyuncs.com',
    'https://dashscope.aliyuncs.com/',
    'https://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1/',
    'https://dashscope.aliyuncs.com/api/v1',
    'https://dashscope-intl.aliyuncs.com/compatible-mode/v1',
    'https://DASHSCOPE.aliyuncs.com:443/compatible-mode/v1',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1',
    'https://llm-demo.ap-southeast-1.maas.aliyuncs.com:443/api/v1',
    'https://ws-demo.cn-hongkong.maas.aliyuncs.com/',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com/apps/anthropic',
])
def test_native_api_base_accepts_canonical_and_workspace_hosts(url):
    host = url.split('://', 1)[1].split('/', 1)[0].split(':')[0].lower()
    assert bailian.native_api_base(url) == f'https://{host}/api/v1'
    assert bailian.is_bailian_url(url)


@pytest.mark.parametrize('url', [
    '', 'http://dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com.evil.test/compatible-mode/v1',
    'https://dashscope.aliyuncs.com:8443/compatible-mode/v1',
    'https://user:pass@dashscope.aliyuncs.com/compatible-mode/v1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1?key=1',
    'https://dashscope.aliyuncs.com/compatible-mode/v1#fragment',
    'https://dashscope.aliyuncs.com:abc/compatible-mode/v1',
    'https://dashscope.aliyuncs.com/apps/anthropic',
    'https://dashscope.aliyuncs.com/v2',
    'https://ws-demo.mars.maas.aliyuncs.com/api/v1',
    'https://ws-demo.cn-shanghai.maas.aliyuncs.com/api/v1',
    'https://api-demo.cn-beijing.maas.aliyuncs.com/api/v1',
    'https://ws-demo.cn-beijing.maas.aliyuncs.com/v2',
])
def test_native_api_base_rejects_lookalikes_and_unsafe_urls(url):
    with pytest.raises(ProjectError) as failure:
        bailian.native_api_base(url)
    assert failure.value.code == 'bailian_connection'
    assert not bailian.is_bailian_url(url)


def test_modality_profiles_adapters_and_speech_defaults():
    image = input_rules(IMAGE_CONFIG)
    assert image['profile'] == 'bailian-image'
    assert image['allowedKinds'] == ['text'] and image['maxImages'] == 0
    assert image['maxPromptCharacters'] == 8000
    assert image['imageOutputs'] == [{'aspectRatio': '1:1', 'size': '2048x2048'}]
    assert isinstance(adapter_for(IMAGE_CONFIG), BailianImages)
    assert adapter_for(IMAGE_CONFIG).capabilities == {'image.generate'}

    audio = input_rules(AUDIO_CONFIG)
    assert audio['profile'] == 'bailian-speech'
    assert audio['allowedKinds'] == [] and audio['maxImages'] == 0
    assert audio['voiceRequired'] and audio['referencesAllowed'] is False
    assert audio['maxPromptCharacters'] == 600
    assert audio['defaultVoice'] == 'Cherry'
    assert isinstance(adapter_for(AUDIO_CONFIG), BailianSpeech)
    assert adapter_for(AUDIO_CONFIG).capabilities == {'audio.speech'}
    assert effective_speech_voice(AUDIO_CONFIG, None) == 'Cherry'
    assert effective_speech_voice(AUDIO_CONFIG, 'Ethan') == 'Ethan'

    video = input_rules(VIDEO_CONFIG)
    assert video['profile'] == 'happywan'
    assert input_rules({**VIDEO_CONFIG, 'url': WORKSPACE_URL})['profile'] == 'happywan'
    assert input_rules(AGENT_CONFIG)['profile'] not in {'bailian-image', 'bailian-speech'}


@pytest.mark.parametrize('config, code', [
    ({**IMAGE_CONFIG, 'url': 'https://dashscope.aliyuncs.com/apps/anthropic'}, 'bailian_connection'),
    ({**IMAGE_CONFIG, 'authMode': 'none'}, 'bailian_connection'),
    ({**IMAGE_CONFIG, 'modelId': 'qwen-max'}, 'bailian_model'),
    ({**AUDIO_CONFIG, 'modelId': 'qwen-image-3.0'}, 'bailian_model'),
    ({**AUDIO_CONFIG, 'url': 'https://example.test/v1'}, 'bailian_connection'),
])
def test_connection_validation_rejects_wrong_region_auth_and_models(config, code):
    with pytest.raises(ProjectError) as failure:
        input_rules(config)
    assert failure.value.code == code


def test_image_and_speech_generation_inputs_enforce_official_limits():
    bailian.validate_image_input('A lake')
    bailian.validate_speech_input('Hello', 'Cherry')
    cases = [
        (bailian.validate_image_input, '', {}, 'bailian_image_prompt'),
        (bailian.validate_image_input, 'x' * 8001, {}, 'bailian_image_prompt'),
        (bailian.validate_image_input, 'A lake', {'has_images': True}, 'bailian_image_reference'),
        (bailian.validate_speech_input, '', {}, 'bailian_speech_text'),
        (bailian.validate_speech_input, 'x' * 601, {}, 'bailian_speech_text'),
        (bailian.validate_speech_input, 'Hello', {'has_references': True}, 'bailian_speech_reference'),
        (bailian.validate_speech_input, 'Hello', {'voice': '../tone'}, 'bailian_speech_voice'),
    ]
    for validate, value, kwargs, code in cases:
        with pytest.raises(ProjectError) as failure:
            validate(value, **kwargs)
        assert failure.value.code == code


def test_connection_saves_all_four_modalities_under_one_provider(api):
    client, store = api
    response = client.post('/api/model-configs/connections', json=connection_payload())
    assert response.status_code == 200, response.text
    assert SECRET not in response.text
    receipt = response.json()
    assert receipt['rejected'] == []
    assert receipt['kinds'] == ['agent', 'audio', 'image', 'video']
    saved = {item['kind']: item for item in receipt['saved']}
    assert set(saved) == {'agent', 'image', 'video', 'audio'}
    assert {item['providerId'] for item in receipt['saved']} == {receipt['providerId']}
    assert saved['agent']['protocol'] == 'openai'
    assert saved['image']['protocol'] == 'bailian_image'
    assert saved['image']['inputRules']['profile'] == 'bailian-image'
    assert saved['image']['inputRules']['imageOutputs'] == [{'aspectRatio': '1:1', 'size': '2048x2048'}]
    assert saved['video']['protocol'] == 'happywan_video'
    assert saved['video']['inputRules']['profile'] == 'happywan'
    assert saved['audio']['protocol'] == 'bailian_audio'
    assert saved['audio']['inputRules']['profile'] == 'bailian-speech'
    assert saved['audio']['inputRules']['defaultVoice'] == 'Cherry'
    listed = client.get('/api/model-configs').json()
    assert {item['providerId'] for item in listed} == {receipt['providerId']}
    raw = (store.state_dir / 'models.json').read_text()
    assert raw.count(SECRET) == 1
    assert len(json.loads(raw)['services']) == 1
    assert not store.root.exists()


def test_connection_accepts_workspace_url_and_reports_rejected_bailian_entry(api):
    client, store = api
    saved = client.post('/api/model-configs/connections', json=connection_payload(
        url=WORKSPACE_URL,
        entries=[{'kind': 'image', 'protocol': 'bailian_image', 'modelIds': ['qwen-image-3.0-pro']}]))
    assert saved.status_code == 200, saved.text
    assert saved.json()['rejected'] == []
    assert saved.json()['saved'][0]['url'] == WORKSPACE_URL
    response = client.post('/api/model-configs/connections', json=connection_payload(entries=[
        {'kind': 'image', 'protocol': 'bailian_image', 'modelIds': ['qwen-image-2.1-turbo', 'qwen-max']},
        {'kind': 'audio', 'protocol': 'bailian_audio', 'modelIds': ['qwen3-tts-flash']},
    ]))
    assert response.status_code == 200, response.text
    assert SECRET not in response.text
    receipt = response.json()
    assert [item['kind'] for item in receipt['saved']] == ['audio']
    assert [item['code'] for item in receipt['rejected']] == ['bailian_model']
    raw = (store.state_dir / 'models.json').read_text()
    assert raw.count(SECRET) == 2


@pytest.mark.parametrize('locale, expected', [
    ('zh-CN', '请选择支持图片生成的百炼模型。'),
    ('en-US', 'Choose a Model Studio model that supports this modality.'),
])
def test_bailian_save_error_is_localized(api, locale, expected):
    client, store = api
    response = client.post('/api/model-configs', headers={'Accept-Language': locale}, json={
        'kind': 'image', 'url': URL, 'modelId': 'qwen-max', 'apiKey': SECRET,
        'protocol': 'bailian_image', 'connectionType': 'api', 'authMode': 'bearer'})
    assert response.status_code == 422
    assert response.json()['detail'] == expected
    assert not (store.state_dir / 'models.json').exists()


def test_happywan_malformed_bracket_url_is_connection_error():
    from opendirector.domain.providers import happywan
    with pytest.raises(ProjectError) as failure:
        happywan.validate_connection({**VIDEO_CONFIG, 'url': 'https://[::1'})
    assert failure.value.code == 'happywan_connection'


def test_bailian_malformed_port_is_localized_connection_error():
    with pytest.raises(ProjectError) as failure:
        bailian.native_api_base('https://dashscope.aliyuncs.com:abc/compatible-mode/v1')
    assert failure.value.status == 422
    assert failure.value.code == 'bailian_connection'
    assert localized_error_for_language(
        'en-US', chinese=str(failure.value), status=failure.value.status,
        code=failure.value.code) == (
        'Use the Model Studio compatible-mode Base URL with API Key authentication.')


@pytest.mark.parametrize('existing, url, reused', [
    (URL, 'https://dashscope.aliyuncs.com/api/v1', True),
    ('https://dashscope.aliyuncs.com/api/v1', URL, True),
    (WORKSPACE_URL, 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', True),
    ('https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1', WORKSPACE_URL, True),
    (WORKSPACE_URL, 'https://ws-other.cn-beijing.maas.aliyuncs.com/api/v1', False),
    (URL, 'https://dashscope-intl.aliyuncs.com/compatible-mode/v1', False),
    ('http://127.0.0.1:12345/v1', 'http://127.0.0.1:12345/v2', False),
])
def test_connection_key_reuses_credentials_for_equivalent_bailian_endpoints(existing, url, reused):
    saved = {'url': existing, 'apiKey': SECRET}
    if reused:
        assert connection_key(url, '', 'bearer', saved) == SECRET
    else:
        with pytest.raises(ProjectError) as failure:
            connection_key(url, '', 'bearer', saved)
        assert failure.value.code == 'model_key_required'


def test_one_key_connections_edit_without_reentering_key(api):
    client, store = api
    created = client.post('/api/model-configs/connections', json=connection_payload(url=WORKSPACE_URL))
    assert created.status_code == 200, created.text
    receipt = created.json()
    agent = next(item for item in receipt['saved'] if item['kind'] == 'agent')
    compatible = WORKSPACE_URL.replace('/api/v1', '/compatible-mode/v1')
    edited = client.patch(f"/api/model-configs/{agent['id']}", json={
        'kind': 'agent', 'url': compatible, 'modelId': agent['modelId'], 'apiKey': '',
        'protocol': 'openai', 'connectionType': 'api', 'authMode': 'bearer'})
    assert edited.status_code == 200, edited.text
    assert edited.json()['url'] == compatible
    peers = [item for item in client.get('/api/model-configs').json() if item.get('providerId') == receipt['providerId']]
    assert {item['url'] for item in peers} == {compatible}

    canonical = client.post('/api/model-configs', json={
        'kind': 'image', 'url': URL, 'modelId': 'qwen-image-3.0', 'apiKey': SECRET,
        'protocol': 'bailian_image', 'connectionType': 'api', 'authMode': 'bearer'})
    assert canonical.status_code == 200, canonical.text
    media = canonical.json()
    native = URL.replace('/compatible-mode/v1', '/api/v1')
    media_edit = client.patch(f"/api/model-configs/{media['id']}", json={
        'kind': 'image', 'url': native, 'modelId': media['modelId'], 'apiKey': '',
        'protocol': 'bailian_image', 'connectionType': 'api', 'authMode': 'bearer'})
    assert media_edit.status_code == 200, media_edit.text
    assert media_edit.json()['url'] == native


def test_bailian_error_codes_have_english_messages():
    messages = {
        'bailian_connection': 'Use the Model Studio compatible-mode Base URL with API Key authentication.',
        'bailian_model': 'Choose a Model Studio model that supports this modality.',
        'bailian_image_prompt': 'Enter a Model Studio image prompt of at most 8,000 characters.',
        'bailian_image_reference': 'Model Studio image generation accepts text prompts only. Remove reference images.',
        'bailian_speech_text': 'Enter Model Studio speech text of at most 600 characters.',
        'bailian_speech_voice': 'Enter a valid Model Studio voice name.',
        'bailian_speech_reference': 'Model Studio speech synthesis does not accept references. Enter speech text and select a voice.',
    }
    for code, expected in messages.items():
        assert localized_error_for_language('en-US', chinese='中文', status=422, code=code) == expected
        assert localized_error_for_language('zh-CN', chinese='中文', status=422, code=code) == '中文'


def pages_handler(calls):
    page_one = [
        {'model': 'qwen-image-3.0-pro', 'capabilities': ['IG']},
        {'model': 'qwen3-tts-flash', 'capabilities': ['TTS']},
        {'model': 'qwen-max', 'capabilities': ['TG']},
        {'model': 'wanx-v1', 'capabilities': ['IG']},
        *[{'model': f'filler-{index:03d}', 'capabilities': []} for index in range(96)],
    ]
    page_two = [
        {'model': 'qwen-image-3.0', 'capabilities': ['IG']},
        {'model': 'qwen-plus', 'capabilities': ['TG', 'TTS']},
        {'model': 'qwen-image-2.1-pro', 'capabilities': ['IG']},
        {'model': 'qwen-image-2.1-turbo', 'capabilities': ['IG']},
    ]
    def handle(request):
        calls.append(request)
        assert request.method == 'GET'
        assert str(request.url).split('?')[0] == 'https://dashscope.aliyuncs.com/api/v1/models'
        assert request.headers['authorization'] == f'Bearer {SECRET}'
        params = dict(request.url.params)
        assert params['page_size'] == '100'
        page = int(params['page_no'])
        models = page_one if page == 1 else page_two
        return httpx.Response(200, json={'output': {'models': models, 'total': 103}})
    return handle


@pytest.mark.parametrize('kind, protocol, expected', [
    ('agent', 'openai', ['qwen-max', 'qwen-plus']),
    ('image', 'bailian_image', ['qwen-image-3.0-pro', 'qwen-image-3.0', 'qwen-image-2.1-pro', 'qwen-image-2.1-turbo']),
    ('audio', 'bailian_audio', ['qwen3-tts-flash']),
])
def test_native_discovery_paginates_and_filters_capabilities(kind, protocol, expected):
    calls = []
    config = {'kind': kind, 'url': URL, 'modelId': 'configured', 'protocol': protocol,
              'apiKey': SECRET, 'connectionType': 'api', 'authMode': 'bearer'}
    models = asyncio.run(read_service_models(config, httpx.MockTransport(pages_handler(calls))))
    assert [item['id'] for item in models] == expected
    assert [dict(call.url.params)['page_no'] for call in calls] == ['1', '2']


def test_native_discovery_stops_at_the_page_cap():
    calls = []
    def handle(request):
        calls.append(request)
        page = int(request.url.params['page_no'])
        models = [{'model': f'bulk-{page}-{index}', 'capabilities': []} for index in range(99)]
        models.append({'model': 'qwen3-tts-flash', 'capabilities': ['TTS']})
        return httpx.Response(200, json={'output': {'models': models, 'total': 100000}})
    models = asyncio.run(read_service_models(
        AUDIO_CONFIG, httpx.MockTransport(handle)))
    assert models == [{'id': 'qwen3-tts-flash'}]
    assert len(calls) == 20


def test_native_discovery_enforces_overall_deadline(monkeypatch):
    ticks = iter([0.0, 31.0])
    monkeypatch.setattr(model_capabilities, 'time', type('Clock', (), {
        'monotonic': staticmethod(lambda: next(ticks)),
    }))
    def handle(_):
        pytest.fail('a timed-out discovery must not issue another request')
    with pytest.raises(ProjectError) as failure:
        asyncio.run(read_service_models(
            AUDIO_CONFIG, httpx.MockTransport(handle)))
    assert failure.value.code == 'request_failed'


@pytest.mark.anyio
@pytest.mark.parametrize('stalled', ['response', 'chunk'])
async def test_native_discovery_deadline_covers_stalled_pages(monkeypatch, stalled):
    monkeypatch.setattr(model_capabilities, '_BAILIAN_MODEL_DEADLINE_SECONDS', 0.05)

    class StalledStream(httpx.AsyncByteStream):
        async def __aiter__(self):
            await asyncio.sleep(5)
            yield b'{}'

    async def handle(request):
        if stalled == 'response':
            await asyncio.sleep(5)
        return httpx.Response(200, stream=StalledStream())

    started = time.monotonic()
    with pytest.raises(ProjectError) as failure:
        await read_service_models(AUDIO_CONFIG, httpx.MockTransport(handle))
    assert failure.value.code == 'request_failed'
    assert time.monotonic() - started < 1


@pytest.mark.anyio
async def test_workspace_agent_requests_use_compatible_mode_endpoint():
    config = {**AGENT_CONFIG, 'url': WORKSPACE_URL}
    expected = 'https://ws-demo.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/chat/completions'
    assert requests_for(config)[0].path == '/compatible-mode/v1/chat/completions'

    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(
            200, headers={'content-type': 'text/event-stream'},
            content=b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    parts = [part async for part in ChatCompletions(httpx.MockTransport(handle)).stream(
        config, {'model': AGENT_CONFIG['modelId'], 'messages': [], 'stream': True})]
    assert any(part.get('text') == 'ok' for part in parts)
    assert str(calls[0].url) == expected

    def chat_handle(request):
        calls.append(request)
        return httpx.Response(200, json={'choices': [{'message': {'content': 'ok'}, 'finish_reason': 'stop'}]})
    answer = await OpenAIChat(httpx.MockTransport(chat_handle)).chat(
        config, ChatRequest(messages=({'role': 'user', 'content': 'hi'},), max_tokens=32))
    assert answer == 'ok'
    assert str(calls[-1].url) == expected

    gateway_calls = []
    def gateway_handle(request):
        gateway_calls.append(request)
        return httpx.Response(
            200, headers={'content-type': 'text/event-stream'},
            content=b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    gateway = ModelGateway(config, 'auto', 'local-token', 'project', 'turn',
                           httpx.MockTransport(gateway_handle))
    async def connect(reader, writer):
        gateway.connect(reader, writer)
    server = await asyncio.start_server(connect, '127.0.0.1', 0)
    try:
        async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
            async with client.stream(
                'POST', f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}/chat/completions',
                headers={'Authorization': 'Bearer local-token'},
                json={'messages': [{'role': 'user', 'content': 'hello'}]},
            ) as response:
                assert response.status_code == 200
                await response.aread()
        assert str(gateway_calls[0].url) == expected
    finally:
        server.close()
        await server.wait_closed()
        tasks = list(gateway.active)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def test_native_discovery_normalizes_workspace_base():
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(200, json={'output': {
            'models': [{'model': 'qwen3-tts-flash', 'capabilities': ['TTS']}], 'total': 1}})
    config = {**AUDIO_CONFIG, 'url': WORKSPACE_URL}
    models = asyncio.run(read_service_models(config, httpx.MockTransport(handle)))
    assert models == [{'id': 'qwen3-tts-flash'}]
    assert str(calls[0].url).split('?')[0] == (
        'https://ws-demo.cn-beijing.maas.aliyuncs.com/api/v1/models')


def test_native_discovery_reports_http_errors_without_leaking_key():
    def unauthorized(request):
        return httpx.Response(401, json={'code': 'InvalidApiKey', 'message': SECRET})
    config = {**IMAGE_CONFIG}
    with pytest.raises(ProjectError) as failure:
        asyncio.run(read_service_models(config, httpx.MockTransport(unauthorized)))
    assert failure.value.code == 'model_list_http_error'
    assert 'HTTP 401' in str(failure.value)
    assert SECRET not in str(failure.value)

    def malformed(request):
        return httpx.Response(200, json={'output': {'models': 'invalid'}})
    with pytest.raises(ProjectError) as failure:
        asyncio.run(read_service_models(config, httpx.MockTransport(malformed)))
    assert '模型列表格式无效' in str(failure.value)


def test_native_discovery_http_error_without_configured_model_id():
    def unauthorized(request):
        return httpx.Response(401, json={'code': 'InvalidApiKey', 'message': SECRET})
    config = {'kind': 'image', 'url': URL, 'protocol': 'bailian_image',
              'apiKey': SECRET, 'connectionType': 'api', 'authMode': 'bearer'}
    with pytest.raises(ProjectError) as failure:
        asyncio.run(read_service_models(config, httpx.MockTransport(unauthorized)))
    assert failure.value.code == 'model_list_http_error'


@pytest.mark.anyio
async def test_image_adapter_uses_native_wire_format_and_public_download():
    calls, checkpoints = [], []
    async def ready(suffix, url):
        checkpoints.append((suffix, url))
    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            assert str(request.url) == 'https://dashscope.aliyuncs.com' + NATIVE_PATH
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            assert json.loads(request.content) == {
                'model': 'qwen-image-3.0',
                'input': {'messages': [{'role': 'user', 'content': [{'text': 'A lake'}]}]},
                'parameters': {'size': '2048*2048'},
            }
            return httpx.Response(200, json={'output': {
                'choices': [{'message': {'content': [{'image': RESULT}]}}]}})
        assert checkpoints == [('png', RESULT)]
        assert str(request.url) == RESULT
        assert 'authorization' not in request.headers
        return httpx.Response(200, content=picture(size=(2048, 2048)))
    result = await BailianImages(httpx.MockTransport(handle)).image(
        IMAGE_CONFIG, ImageRequest('A lake', 2048, 2048), result_ready=ready)
    assert result.suffix == 'png'
    with Image.open(io.BytesIO(result.data)) as image:
        image.load()
        assert image.format == 'PNG' and image.size == (2048, 2048)
    assert [call.method for call in calls] == ['POST', 'GET']


@pytest.mark.anyio
@pytest.mark.parametrize('voice, expected', [(None, 'Cherry'), ('Ethan', 'Ethan')])
async def test_speech_adapter_defaults_voice_and_returns_wav(voice, expected):
    calls, checkpoints = [], []
    async def ready(suffix, url):
        checkpoints.append((suffix, url))
    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            assert str(request.url) == 'https://dashscope.aliyuncs.com' + NATIVE_PATH
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            assert json.loads(request.content) == {
                'model': 'qwen3-tts-flash',
                'input': {'text': 'Hello world', 'voice': expected},
            }
            return httpx.Response(200, json={'output': {'audio': {'url': SPEECH_RESULT}}})
        assert checkpoints == [('wav', SPEECH_RESULT)]
        assert str(request.url) == SPEECH_RESULT
        assert 'authorization' not in request.headers
        return httpx.Response(200, content=wave())
    result = await BailianSpeech(httpx.MockTransport(handle)).speech(
        AUDIO_CONFIG, SpeechRequest('Hello world', voice), result_ready=ready)
    assert result.suffix == 'wav' and result.data == wave()
    assert [call.method for call in calls] == ['POST', 'GET']


@pytest.mark.anyio
@pytest.mark.parametrize('request_value', [
    ImageRequest('', 2048, 2048),
    ImageRequest('x' * 8001, 2048, 2048),
    ImageRequest('A lake', 2048, 2048, image=b'image'),
    ImageRequest('A lake', 2048, 2048, references=(b'image',)),
])
async def test_image_adapter_rejects_invalid_input_without_submitting(request_value):
    def handle(_):
        pytest.fail('Invalid Model Studio image input must not submit')
    with pytest.raises(ProjectError):
        await BailianImages(httpx.MockTransport(handle)).image(IMAGE_CONFIG, request_value)


@pytest.mark.anyio
@pytest.mark.parametrize('response', [
    None,
    httpx.Response(200, json={'output': {'choices': []}}),
    httpx.Response(200, json={'code': 'InvalidParameter', 'message': SECRET}),
    httpx.Response(200, json={'output': {'choices': [
        {'message': {'content': [{'image': 'file:///tmp/result'}]}}]}}),
    httpx.Response(401, json={'error': {'code': 'InvalidApiKey', 'message': SECRET}}),
    httpx.Response(429, json={'error': {'code': 'Throttling', 'message': SECRET}}),
])
async def test_adapter_submission_errors_never_repost_or_leak_key(response):
    calls, adapter_response = [], response
    for config, request_value, adapter in [
        (IMAGE_CONFIG, ImageRequest('A lake', 2048, 2048), BailianImages),
        (AUDIO_CONFIG, SpeechRequest('Hello'), BailianSpeech),
    ]:
        calls.clear()
        def handle(request, adapter_response=adapter_response):
            calls.append(request)
            if adapter_response is None:
                raise httpx.ReadTimeout('unknown acceptance', request=request)
            return adapter_response
        with pytest.raises(GenerationError) as caught:
            if adapter is BailianImages:
                await adapter(httpx.MockTransport(handle)).image(config, request_value)
            else:
                await adapter(httpx.MockTransport(handle)).speech(config, request_value)
        assert len(calls) == 1 and caught.value.details.stage == 'submit'
        assert SECRET not in str(caught.value) + caught.value.details.model_dump_json()


@pytest.mark.anyio
@pytest.mark.parametrize('data', [b'not an image', b'\x89PNG\r\n\x1a\ntruncated'])
async def test_image_download_rejects_invalid_pixels(data):
    with pytest.raises(GenerationError) as caught:
        await BailianImages(httpx.MockTransport(lambda _: httpx.Response(200, content=data))).download(
            IMAGE_CONFIG, RESULT)
    assert caught.value.details.stage == 'download'


@pytest.mark.anyio
async def test_speech_download_rejects_non_wav_payload():
    with pytest.raises(GenerationError) as caught:
        await BailianSpeech(httpx.MockTransport(lambda _: httpx.Response(200, content=b'ID3mp3'))).download(
            AUDIO_CONFIG, SPEECH_RESULT)
    assert caught.value.details.stage == 'download'


@pytest.mark.anyio
async def test_result_redirect_to_private_network_is_rejected():
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(302, headers={'Location': 'http://127.0.0.1/private'})
    with pytest.raises(GenerationError) as caught:
        await BailianImages(httpx.MockTransport(handle)).download(IMAGE_CONFIG, RESULT)
    assert caught.value.details.stage == 'download'
    assert len(calls) == 1
