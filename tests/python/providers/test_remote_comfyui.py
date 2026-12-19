import asyncio
import base64
import json
import socket
from types import SimpleNamespace

import httpx
import pytest
from fastapi.testclient import TestClient

import opendirector.integrations.comfyui as comfyui_integration

from opendirector.application.providers.local_engines import ComfyEngine
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.comfyui import is_local_comfyui, is_remote_comfyui
from opendirector.integrations.comfyui import ComfyLocalGeneration
from opendirector.local_h3.client import ComfyUIClient
from opendirector.local_h3.manager import LocalH3Manager
from opendirector_api.main import create_app


pytestmark = pytest.mark.cpu

REMOTE_URL = 'https://comfy.remote.example:8188'
SECRET = 'remote-comfy-secret'


class ForbiddenManager:
    def status(self):
        raise AssertionError('manager.status must not be called for a remote connection')

    def start(self):
        raise AssertionError('manager.start must not be called for a remote connection')

    def client(self):
        raise AssertionError('manager.client must not be called for a remote connection')

    async def generate(self, *args, **kwargs):
        raise AssertionError('manager.generate must not be called for a remote connection')


def remote_config(auth_mode='bearer'):
    return {'id': 'remote-comfy', 'kind': 'video', 'protocol': 'comfyui', 'modelId': 'minimax-h3-lite',
            'url': REMOTE_URL, 'connectionType': 'self_hosted', 'authMode': auth_mode,
            'apiKey': SECRET if auth_mode == 'bearer' else '', 'videoAdapter': 'auto'}


def task(external_task_id=None):
    value = {'id': 'task-1', 'projectId': 'project-1', 'kind': 'video', 'prompt': 'a fox in snow',
             'referenceIds': [], 'videoMode': 'first_frame',
             'parameters': {'size': '640x384', 'duration': 2, 'turbo': True, 'steps': 1}}
    if external_task_id:
        value['externalTaskId'] = external_task_id
    return value


def require_remote(request, auth_mode='bearer'):
    assert (request.url.scheme, request.url.host, request.url.port) == ('https', 'comfy.remote.example', 8188)
    assert request.headers.get('authorization') == ('Bearer ' + SECRET if auth_mode == 'bearer' else None)
    assert 'x-opendirector-token' not in request.headers


def completion(prompt_id, filename='result.mp4'):
    return {prompt_id: {'status': {'completed': True}, 'outputs': {
        '15': {'images': [{'filename': filename, 'subfolder': 'videos', 'type': 'output'}]}}}}


@pytest.fixture
def public_dns(monkeypatch):
    addresses = ['93.184.216.34']
    lookups = []

    def resolve(host, port, *args, **kwargs):
        lookups.append(host)
        return [(socket.AF_INET6 if ':' in address else socket.AF_INET,
                 socket.SOCK_STREAM, 6, '', (address, port)) for address in addresses]

    monkeypatch.setattr(socket, 'getaddrinfo', resolve)
    return addresses, lookups


def png_uri():
    return 'data:image/png;base64,' + base64.b64encode(b'image').decode()


@pytest.mark.parametrize('auth_mode', ['bearer', 'none'])
def test_remote_generate_submits_polls_and_views_saved_service(auth_mode):
    calls, accepted = [], []

    def handle(request):
        require_remote(request, auth_mode)
        calls.append((request.method, request.url.path))
        if request.url.path == '/prompt':
            return httpx.Response(200, json={'prompt_id': 'remote-1'})
        if request.url.path == '/history/remote-1':
            return httpx.Response(200, json=completion('remote-1'))
        if request.url.path == '/view':
            assert request.url.params['filename'] == 'result.mp4'
            assert request.url.params['subfolder'] == 'videos'
            assert request.url.params['type'] == 'output'
            return httpx.Response(200, content=b'mp4-bytes')
        return httpx.Response(404)

    async def submitted(value):
        accepted.append(value)

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), poll_interval=0,
                                   manager=ForbiddenManager())
    result = asyncio.run(adapter.generate(remote_config(auth_mode), task(), submitted))
    assert result == ('mp4', b'mp4-bytes')
    assert accepted == ['remote-1']
    assert calls == [('POST', '/prompt'), ('GET', '/history/remote-1'), ('GET', '/view')]


@pytest.mark.parametrize('auth_mode', ['bearer', 'none'])
def test_remote_generate_resumes_external_task_on_the_same_service(auth_mode):
    calls, accepted = [], []

    def handle(request):
        require_remote(request, auth_mode)
        calls.append((request.method, request.url.path))
        if request.url.path == '/history/remote-old':
            return httpx.Response(200, json=completion('remote-old', 'old.mp4'))
        if request.url.path == '/view':
            assert request.url.params['filename'] == 'old.mp4'
            return httpx.Response(200, content=b'resumed-bytes')
        return httpx.Response(404)

    async def submitted(value):
        accepted.append(value)

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), poll_interval=0,
                                   manager=ForbiddenManager())
    result = asyncio.run(adapter.generate(remote_config(auth_mode), task('remote-old'), submitted))
    assert result == ('mp4', b'resumed-bytes')
    assert accepted == []
    assert calls == [('GET', '/history/remote-old'), ('GET', '/view')]


@pytest.mark.parametrize('auth_mode', ['bearer', 'none'])
def test_remote_cancel_uses_saved_service_and_credentials(auth_mode):
    calls = []

    def handle(request):
        require_remote(request, auth_mode)
        calls.append((request.method, request.url.path))
        return httpx.Response(200, json={'cancelled': True})

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    assert asyncio.run(adapter.cancel(remote_config(auth_mode), 'job-1')) == 'accepted'
    assert calls == [('POST', '/api/jobs/job-1/cancel')]


def test_remote_result_download_keeps_auth_same_origin_only(public_dns):
    addresses, lookups = public_dns
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(200, content=b'video-bytes')

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    config = remote_config('bearer')
    same = REMOTE_URL + '/view?filename=result.mp4&type=output'
    assert asyncio.run(adapter.resume_result(config, 'mp4', same)) == ('mp4', b'video-bytes')
    cross = 'https://comfy-cdn.example/result.mp4'
    assert asyncio.run(adapter.resume_result(config, 'mp4', cross)) == ('mp4', b'video-bytes')
    assert str(calls[0].url) == same
    assert str(calls[1].url) == 'https://93.184.216.34/result.mp4'
    assert calls[1].headers['host'] == 'comfy-cdn.example'
    assert calls[1].extensions['sni_hostname'] == 'comfy-cdn.example'
    assert calls[0].headers['authorization'] == 'Bearer ' + SECRET
    assert calls[1].headers.get('authorization') is None
    assert lookups == ['comfy-cdn.example']
    none_config = remote_config('none')
    assert asyncio.run(adapter.resume_result(none_config, 'mp4', same)) == ('mp4', b'video-bytes')
    assert calls[2].headers.get('authorization') is None


@pytest.mark.parametrize('url', [
    'http://127.0.0.1:8019/private', 'http://127.1/private', 'http://localhost/private',
    'http://10.0.0.1/private', 'http://172.16.0.1/private', 'http://169.254.169.254/latest/meta-data',
    'http://[::1]/private', 'http://[::ffff:127.0.0.1]/private', 'file:///private.mp4',
    'https://user:pass@comfy.remote.example:8188/view',
    'https://user:pass@comfy-cdn.example/result.mp4',
    'https://comfy.remote.example:99999/view',
])
def test_remote_result_rejects_local_userinfo_or_invalid_before_get(url, public_dns):
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(200, content=b'private-data')

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    with pytest.raises(ProjectError):
        asyncio.run(adapter.resume_result(remote_config('bearer'), 'mp4', url))
    assert calls == []


@pytest.mark.parametrize('addresses', [
    ['127.0.0.1'], ['169.254.169.254'], ['::1'], ['::ffff:192.168.1.1'],
    ['93.184.216.34', '10.0.0.1'], [],
])
def test_remote_cross_origin_result_rejects_private_or_mixed_dns_before_get(addresses, public_dns):
    resolve_addresses, _ = public_dns
    resolve_addresses[:] = addresses
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(200, content=b'private-data')

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    with pytest.raises(ProjectError):
        asyncio.run(adapter.resume_result(
            remote_config('bearer'), 'mp4', 'https://comfy-cdn.example/result.mp4'))
    assert calls == []


def test_remote_result_download_does_not_follow_redirects_with_credentials():
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(302, headers={'Location': 'https://other.example/result.mp4'})

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    with pytest.raises(ProjectError):
        asyncio.run(adapter.resume_result(remote_config('bearer'), 'mp4', REMOTE_URL + '/view'))
    assert len(calls) == 1
    assert calls[0].headers['authorization'] == 'Bearer ' + SECRET


def test_remote_cross_origin_result_does_not_follow_redirect_to_private(public_dns):
    calls = []

    def handle(request):
        calls.append(request)
        return httpx.Response(302, headers={'Location': 'http://127.0.0.1:8019/private'})

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), manager=ForbiddenManager())
    with pytest.raises(ProjectError):
        asyncio.run(adapter.resume_result(
            remote_config('bearer'), 'mp4', 'https://comfy-cdn.example/result.mp4'))
    assert len(calls) == 1
    assert str(calls[0].url) == 'https://93.184.216.34/result.mp4'
    assert calls[0].headers['host'] == 'comfy-cdn.example'
    assert calls[0].headers.get('authorization') is None


def test_local_result_resume_still_rejects_remote_locator():
    adapter = ComfyLocalGeneration(None, manager=ForbiddenManager())
    local = {**remote_config('none'), 'url': 'http://127.0.0.1:18188'}
    with pytest.raises(ProjectError) as error:
        asyncio.run(adapter.resume_result(local, 'mp4', local['url'] + '/view'))
    assert error.value.code == 'local_h3_resume'


def test_remote_validate_and_local_validate_keep_runtime_requirements():
    adapter = ComfyLocalGeneration(None, manager=ForbiddenManager())
    adapter.validate('video', remote_config('bearer'))
    adapter.validate('video', remote_config('none'))

    class Missing:
        def status(self):
            return {'installed': False}

    local_adapter = ComfyLocalGeneration(None, manager=Missing())
    with pytest.raises(ProjectError) as error:
        local_adapter.validate('video', {'protocol': 'comfyui', 'url': 'http://127.0.0.1:18188'})
    assert error.value.code == 'local_h3_not_installed'
    with pytest.raises(ProjectError) as kind_error:
        local_adapter.validate('image', remote_config())
    assert kind_error.value.code == 'local_h3_kind'


def test_model_list_probes_only_managed_loopback_comfyui(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from opendirector.local_h3.supervisor import Supervisor

    probed = []
    monkeypatch.setattr(Supervisor, 'healthy',
                        lambda self, port, timeout=2: probed.append(port) or False)
    headers = {'x-opendirector-request': '1'}
    with TestClient(create_app(), headers=headers) as client:
        remote = client.post('/api/model-configs', json={
            'kind': 'video', 'url': REMOTE_URL, 'modelId': 'minimax-h3-lite',
            'connectionType': 'self_hosted', 'protocol': 'comfyui',
            'authMode': 'bearer', 'apiKey': SECRET})
        assert remote.status_code == 200, remote.text
        rows = client.get('/api/model-configs').json()
        remote_row = next(item for item in rows if item['url'] == REMOTE_URL)
        assert 'localRuntimeRunning' not in remote_row
        assert probed == []

        local = client.post('/api/model-configs', json={
            'kind': 'video', 'url': 'http://127.0.0.1:18999', 'modelId': 'minimax-h3-lite',
            'connectionType': 'self_hosted', 'protocol': 'comfyui', 'authMode': 'none'})
        assert local.status_code == 200, local.text
        rows = client.get('/api/model-configs').json()
        local_row = next(item for item in rows if item['url'] == 'http://127.0.0.1:18999')
        assert local_row['localRuntimeRunning'] is False
        assert probed and probed[-1] == 18999


def test_remote_comfyui_classification_is_shared_with_local_engines(tmp_path):
    assert is_remote_comfyui(remote_config())
    assert not is_local_comfyui(remote_config())
    image = {**remote_config(), 'kind': 'image'}
    assert not is_remote_comfyui(image)
    assert is_local_comfyui(image)
    for url in ('http://127.0.0.1:8188', 'http://127.1:8188', 'http://2130706433:8188',
                'http://0177.0.0.1:8188', 'http://localhost:8188', 'http://[::1]:8188',
                'http://[::ffff:127.0.0.1]:8188', 'http://[::ffff:7f00:1]:8188'):
        local = {**remote_config(), 'url': url}
        assert is_local_comfyui(local) and not is_remote_comfyui(local)
    host = SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'},
                           configs=SimpleNamespace(list=lambda: []), busy=lambda _: False)
    engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), host)
    remote = {**remote_config(), 'modelId': 'minimax-h3-lite', 'localCapabilities': ['t2v']}
    assert engine.recipe_for_config(remote) is None
    assert engine.recipe_for_config({**remote, 'url': 'http://127.0.0.1:18188'}) == 'comfyui-h3-lite'


def test_comfy_client_applies_auth_headers_and_preserves_local_token():
    from opendirector.local_h3.client import ComfyUIClient

    calls = []

    def handle(request):
        calls.append((request.url.path, request.headers.get('authorization'),
                      request.headers.get('x-opendirector-token')))
        if request.url.path == '/upload/image':
            return httpx.Response(200, json={'name': 'frame.png', 'subfolder': ''})
        if request.url.path == '/prompt':
            return httpx.Response(200, json={'prompt_id': 'p1'})
        return httpx.Response(404)

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            remote = ComfyUIClient(REMOTE_URL, client=http, headers={'Authorization': 'Bearer ' + SECRET})
            assert await remote.upload_image('frame.png', b'image') == 'frame.png'
            assert await remote.queue_prompt({'1': {}}, 'client-1') == 'p1'
            local = ComfyUIClient('http://127.0.0.1:18188', client=http, token='local-token')
            assert await local.upload_image('frame.png', b'image') == 'frame.png'
            assert await local.queue_prompt({'1': {}}, 'client-2') == 'p1'

    asyncio.run(run())
    assert calls == [
        ('/upload/image', 'Bearer ' + SECRET, None),
        ('/prompt', 'Bearer ' + SECRET, None),
        ('/upload/image', None, 'local-token'),
        ('/prompt', None, 'local-token'),
    ]



@pytest.mark.parametrize('auth_mode', ['bearer', 'none'])
def test_remote_reference_generate_uploads_with_saved_credentials(monkeypatch, auth_mode):
    monkeypatch.setattr(comfyui_integration, 'generation_references',
                        lambda *args: {'prompt': 'ref prompt', 'images': [png_uri()],
                                       'imageRoles': ['reference']})
    calls, accepted = [], []

    def handle(request):
        require_remote(request, auth_mode)
        calls.append((request.method, request.url.path))
        if request.url.path == '/upload/image':
            assert request.headers['content-type'].startswith('multipart/form-data')
            return httpx.Response(200, json={'name': 'ref_1_frame_1.png', 'subfolder': ''})
        if request.url.path == '/prompt':
            return httpx.Response(200, json={'prompt_id': 'remote-ref'})
        if request.url.path == '/history/remote-ref':
            return httpx.Response(200, json=completion('remote-ref'))
        if request.url.path == '/view':
            return httpx.Response(200, content=b'ref-mp4')
        return httpx.Response(404)

    async def submitted(value):
        accepted.append(value)

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), poll_interval=0,
                                   manager=ForbiddenManager())
    result = asyncio.run(adapter.generate(remote_config(auth_mode),
                                          {**task(), 'videoMode': 'reference'}, submitted))
    assert result == ('mp4', b'ref-mp4')
    assert accepted == ['remote-ref']
    assert calls[0] == ('POST', '/upload/image')
    assert ('POST', '/prompt') in calls and ('GET', '/view') in calls


@pytest.mark.parametrize('failure', ['upload', 'prompt'])
def test_remote_generate_sanitizes_provider_error_bodies(monkeypatch, failure):
    if failure == 'upload':
        monkeypatch.setattr(comfyui_integration, 'generation_references',
                            lambda *args: {'prompt': 'p', 'images': [png_uri()],
                                           'imageRoles': ['first_frame']})
    else:
        monkeypatch.setattr(comfyui_integration, 'generation_references',
                            lambda *args: {'prompt': 'p', 'images': [], 'imageRoles': []})

    def handle(request):
        require_remote(request)
        if request.url.path in {'/upload/image', '/prompt'}:
            return httpx.Response(400, text=f'secret-body {SECRET} node_errors: private prompt')
        return httpx.Response(404)

    async def submitted(value):
        raise AssertionError('failed submission must not report an external task id')

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), poll_interval=0,
                                   manager=ForbiddenManager())
    with pytest.raises(ProjectError) as error:
        asyncio.run(adapter.generate(remote_config(), task(), submitted))
    assert error.value.code == 'remote_comfyui_prompt'
    message = str(error.value)
    assert SECRET not in message and 'secret-body' not in message and 'node_errors' not in message


def test_remote_generate_bounds_view_result_reads(monkeypatch):
    monkeypatch.setattr(comfyui_integration, 'generation_references',
                        lambda *args: {'prompt': 'p', 'images': [], 'imageRoles': []})
    monkeypatch.setattr(comfyui_integration, 'MAX_ASSET_BYTES', 8)

    def handle(request):
        require_remote(request)
        if request.url.path == '/prompt':
            return httpx.Response(200, json={'prompt_id': 'remote-big'})
        if request.url.path == '/history/remote-big':
            return httpx.Response(200, json=completion('remote-big'))
        if request.url.path == '/view':
            return httpx.Response(200, content=b'much-too-large-video')
        return httpx.Response(404)

    async def submitted(value):
        pass

    adapter = ComfyLocalGeneration(None, httpx.MockTransport(handle), poll_interval=0,
                                   manager=ForbiddenManager())
    with pytest.raises(ProjectError) as error:
        asyncio.run(adapter.generate(remote_config(), task(), submitted))
    assert error.value.code == 'remote_comfyui_generation'
    assert 'much-too-large-video' not in str(error.value)


def test_remote_generate_error_codes_localize_to_remote_english_messages():
    from opendirector_api.localization import ENGLISH_BY_CODE, localized_error_for_language

    cases = [
        ('remote_comfyui_prompt', '远程 ComfyUI 拒绝了这次生成请求。',
         'The remote ComfyUI service rejected the generation request.'),
        ('remote_comfyui_generation', '远程 ComfyUI 生成失败。', 'Remote ComfyUI generation failed.'),
    ]
    for code, chinese, english in cases:
        assert ENGLISH_BY_CODE[code] == english
        assert localized_error_for_language('en-US', chinese=chinese, status=502, code=code) == english
        assert localized_error_for_language('zh-CN', chinese=chinese, status=502, code=code) == chinese
        assert 'local' not in english.lower()


def test_local_managed_generate_keeps_manager_sequence_and_token(monkeypatch):
    monkeypatch.setattr(comfyui_integration, 'generation_references',
                        lambda *args: {'prompt': 'local prompt', 'images': [], 'imageRoles': []})
    manager_calls, http_calls = [], []

    def handle(request):
        assert (request.url.host, request.url.port) == ('127.0.0.1', 18188)
        assert request.headers.get('x-opendirector-token') == 'local-token'
        assert request.headers.get('authorization') is None
        http_calls.append((request.method, request.url.path))
        if request.url.path == '/prompt':
            return httpx.Response(200, json={'prompt_id': 'local-1'})
        if request.url.path == '/history/local-1':
            return httpx.Response(200, json=completion('local-1'))
        if request.url.path == '/view':
            return httpx.Response(200, content=b'local-mp4')
        return httpx.Response(404)

    class LocalManager:
        def __init__(self, http):
            self.http = http

        def status(self):
            manager_calls.append('status')
            return {'installed': True}

        def start(self):
            manager_calls.append('start')

        def client(self):
            manager_calls.append('client')
            return ComfyUIClient('http://127.0.0.1:18188', client=self.http, token='local-token')

        async def generate(self, prompt, **kwargs):
            manager_calls.append('generate')
            from opendirector.local_h3.manager import generate_with_client
            return await generate_with_client(kwargs.pop('client'), prompt, **kwargs)

    async def submitted(value):
        pass

    async def run():
        async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as http:
            adapter = ComfyLocalGeneration(None, manager=LocalManager(http), poll_interval=0)
            local = {**remote_config('none'), 'url': 'http://127.0.0.1:18188'}
            return await adapter.generate(local, task(), submitted)

    assert asyncio.run(run()) == ('mp4', b'local-mp4')
    assert manager_calls == ['status', 'start', 'client', 'generate']
    assert http_calls == [('POST', '/prompt'), ('GET', '/history/local-1'), ('GET', '/view')]



def test_model_list_keeps_remote_image_comfyui_on_local_moss(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from opendirector.infrastructure import model_configs as model_configs_module
    from opendirector.local_h3.supervisor import Supervisor

    monkeypatch.setattr(model_configs_module, 'input_rules', lambda item: {
        'profile': 'comfyui-moss-image', 'allowedKinds': ['text'], 'maxImages': 0,
        'maxVideos': 0, 'maxAudios': 0, 'videoModes': []})
    configs = model_configs_module.ModelConfigs(tmp_path / 'data')
    config_id = '11111111-1111-4111-8111-111111111111'
    configs.path.write_text(json.dumps({'version': 1, 'models': [{
        'id': config_id, 'kind': 'image', 'url': 'https://comfy.remote.example:18288',
        'modelId': 'OpenMOSS-Team/MOSS-Image-SFT', 'apiKey': '', 'connectionType': 'self_hosted',
        'protocol': 'comfyui', 'authMode': 'none', 'proxyMode': 'system', 'videoAdapter': 'auto',
        'localCapabilities': ['t2i']}], 'services': {}}), encoding='utf-8')
    probed = []
    monkeypatch.setattr(Supervisor, 'healthy',
                        lambda self, port, timeout=2: probed.append(port) or False)
    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        response = client.get('/api/model-configs')
        assert response.status_code == 200, response.text
        row = next(item for item in response.json() if item['id'] == config_id)
        assert row['localRuntimeRunning'] is False
        assert probed == [18288]
