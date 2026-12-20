import asyncio
import io
import json
import os
import signal
import socket
import subprocess
import sys
import threading
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from uuid import uuid4

import httpx
import pytest
import uvicorn
from fastapi.testclient import TestClient
from generation_helpers import cancel, new_project, prepared, settled, tasks
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.creation.generation_runtime import _execution_timeout
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.generation import GenerationError
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.local_models import local_error
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.generation_results import GenerationResults
from opendirector.infrastructure.local_inference import WORKER, LocalInferenceBackend
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.chat_completions import ChatCompletions
from opendirector.integrations.http_settings import trust_environment
from opendirector.integrations.providers import GenerationProviders
from opendirector.integrations.reference_inputs import generation_references
from opendirector_api.main import create_app
from PIL import Image
from starlette.applications import Starlette
from starlette.responses import StreamingResponse
from starlette.routing import Route
from test_tool_tasks import mp4

pytestmark = pytest.mark.cpu


# Self hosted

def test_self_hosted_models_support_optional_auth_all_four_kinds(tmp_path):
    store=LocalProjects(tmp_path)
    headers={'X-OpenDirector-Request':'1','X-OpenDirector-Session':str(uuid4())}
    with TestClient(create_app(store), headers=headers) as client:
        for kind in ('agent','image','video','audio'):
            value={'kind':kind,'url':'http://127.0.0.1:18091/v1','modelId':'local-model',
                   'connectionType':'self_hosted','authMode':'none'}
            response=client.post('/api/model-configs',json=value)
            assert response.status_code==200, response.text
            assert response.json()['authMode']=='none'
            assert response.json()['protocol']==('vllm_omni' if kind=='video' else 'openai')
            assert 'apiKey' not in response.json()
        key=client.post('/api/model-configs',json={**value,'authMode':'bearer','apiKey':'secret-token'}).json()
        assert key['authMode']=='bearer'
        client.patch('/api/model-configs/'+key['id'],json={**value,'authMode':'none'})
        assert ModelConfigs(store.repository).resolve(key['id'],'audio')['apiKey']==''


def test_legacy_settings_keep_provider_and_key_after_migration(tmp_path):
    configs=ModelConfigs(tmp_path)
    old={'id':str(uuid4()),'kind':'video','url':'https://ark.cn-beijing.volces.com/api/plan/v3',
         'modelId':'doubao-seedance-2.0','apiKey':'old-key'}
    configs.path.write_text(json.dumps({'version':1,'models':[old]}),encoding='utf-8')
    public=configs.list()[0]
    assert public['protocol']=='volcengine' and public['inputRules']['profile']=='seedance-2.0'
    configs.save('video',old['url'],old['modelId'],'',old['id'])
    assert configs.resolve(old['id'],'video')['apiKey']=='old-key'


def test_fasth3_multipart_carries_video_and_image_and_resumes_without_reupload(tmp_path):
    store=LocalProjects(tmp_path)
    owner=str(uuid4())
    configs=ModelConfigs(store.repository)
    public=configs.save('video','http://localhost:18091/v1','FastH3-Omni','',connection_type='self_hosted')
    config=configs.resolve(public['id'],'video')
    image=io.BytesIO(); Image.new('RGB',(320,320),'red').save(image,'PNG')
    video={'id':str(uuid4()),'name':'原视频.mp4','kind':'video','type':'video/mp4','fingerprint':'fixture','durationMs':3000}
    photo={'id':str(uuid4()),'name':'角色.png','kind':'image','type':'image/png','fingerprint':'fixture','width':320,'height':320}
    assets={video['id']:(b'actual-video-payload',video),photo['id']:(image.getvalue(),photo)}
    store.asset=lambda project, asset: assets[asset]
    task={'kind':'video','projectId':owner,'prompt':'将 <Video 1> 人物替换为 <Picture 1>',
          'referenceIds':[video['id'],photo['id']],'videoMode':'reference',
          'parameters':{'seconds':'5','size':'832x480'}}
    prepared=generation_references(store,task,config)
    assert prepared['manifest'][0]['role']=='reference_video'
    requests=[]
    def handle(request):
        requests.append(request)
        assert 'authorization' not in request.headers
        if request.method=='POST':
            assert request.url.path=='/v1/videos'
            assert request.content.count(b'name="input_references"')==2
            assert b'actual-video-payload' in request.content and image.getvalue() in request.content
            assert b'ref2va' in request.content
            return httpx.Response(200,json={'id':'video-known'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200,content=b'generated-video')
        return httpx.Response(200,json={'id':'video-known','status':'completed'})
    provider=GenerationProviders(store,httpx.MockTransport(handle),poll_interval=0)
    async def run():
        accepted=[]
        async def submitted(value): accepted.append(value)
        assert await provider.generate(config,task,submitted)==('mp4',b'generated-video')
        assert accepted==['video-known']
        before=len(requests)
        store.asset=lambda *args: (_ for _ in ()).throw(AssertionError('must not reread references'))
        assert await provider.generate(config,{**task,'externalTaskId':'video-known'},submitted)==('mp4',b'generated-video')
        assert all(request.method=='GET' for request in requests[before:])
    asyncio.run(run())


def test_video_reference_acceptance_follows_model_rules(tmp_path):
    from test_tool_tasks import mp4
    project = new_project(tmp_path)
    store, owner, session = project
    configs = ModelConfigs(tmp_path)
    hosted = configs.save('video', 'http://localhost:18091/v1', 'FastH3-Omni', '', connection_type='self_hosted')
    assets = CreationToolAssets(store)
    asset = assets.import_file(owner, uuid4(), '输入.mp4', mp4(), session)
    runner = CreationGeneration(store, configs)
    task, _, _ = prepared(runner, project, hosted, parameters=dict(videoMode='reference'), references=[asset['id']])
    assert task['videoMode'] == 'reference' and task['referenceIds'] == [asset['id']]
    managed = configs.save('video', 'https://ark.cn-beijing.volces.com/api/plan/v3', 'doubao-seedance-2.0', 'key')
    with pytest.raises(ProjectError):
        prepared(runner, project, managed, parameters=dict(videoMode='reference'), references=[asset['id']])
    assert len(store.snapshot(owner).jobs) == 1
    configs.save_storage(managed['id'], dict(accessKey='fixture-ak', secretKey='fixture-sk',
                                           bucket='fixture-bucket', region='cn-beijing'))
    task, _, _ = prepared(runner, project, managed, parameters=dict(videoMode='reference'), references=[asset['id']])
    assert task['videoMode'] == 'reference' and task['referenceIds'] == [asset['id']]
    unsupported = configs.save('video', 'http://localhost:18091/v1', 'standard-video', '', connection_type='self_hosted')
    with pytest.raises(ProjectError):
        prepared(runner, project, unsupported, parameters=dict(videoMode='reference'), references=[asset['id']])
    assert len(store.snapshot(owner).jobs) == 2


def test_self_hosted_image_and_audio_use_compatible_routes_without_auth(tmp_path):
    store=LocalProjects(tmp_path)
    def handle(request):
        assert 'authorization' not in request.headers
        payload=json.loads(request.content)
        assert payload['model']=='model'
        if request.url.path.endswith('/audio/speech'):
            assert payload['input']=='你好' and payload['voice']=='alloy'
            return httpx.Response(200,content=b'audio')
        assert request.url.path.endswith('/images/generations')
        assert 'watermark' not in payload and payload['size']=='1024x1024'
        return httpx.Response(200,json={'data':[{'b64_json':'aW1hZ2U='}]})
    provider=GenerationProviders(store,httpx.MockTransport(handle))
    async def run():
        async def submitted(value): pass
        for kind,result in [('image',('png',b'image')),('audio',('mp3',b'audio'))]:
            config={'kind':kind,'protocol':'openai','modelId':'model','url':'http://localhost:9999/v1','apiKey':'','authMode':'none'}
            task={'kind':kind,'projectId':'owner','prompt':'你好','referenceIds':[],'parameters':{}}
            assert await provider.generate(config,task,submitted)==result
    asyncio.run(run())


def test_fasth3_480p_follows_reference_orientation(tmp_path_factory):
    for dimensions, expected in [((320,640),'480x832'),((640,320),'832x480')]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = new_project(tmp_path)
        store, owner, session = project
        configs = ModelConfigs(tmp_path)
        config = configs.save('video', 'http://localhost:18091/v1', 'FastH3-Omni', '', connection_type='self_hosted')
        data = io.BytesIO(); Image.new('RGB', dimensions, 'red').save(data, 'PNG')
        asset = CreationToolAssets(store).import_file(owner, uuid4(), '角色.png', data.getvalue(), session)
        task, _, _ = prepared(CreationGeneration(store, configs), project, config,
            parameters=dict(videoMode='reference'), references=[asset['id']])
        assert task['parameters']['size'] == expected
        assert task['parameters']['num_inference_steps'] == 8


@pytest.mark.parametrize('origin,expected_auth', [('http://localhost:9999','Bearer private-token'),('https://cdn.example',None)])
def test_self_hosted_image_result_auth_stays_on_configured_origin(tmp_path, origin, expected_auth, public_cdn):
    store=LocalProjects(tmp_path)
    def handle(request):
        if request.method=='POST':
            assert request.headers.get('authorization')=='Bearer private-token'
            return httpx.Response(200,json={'data':[{'url':origin+'/result.png'}]})
        assert request.headers.get('authorization')==expected_auth
        return httpx.Response(200,content=b'image')
    provider=GenerationProviders(store,httpx.MockTransport(handle))
    config={'kind':'image','protocol':'openai','modelId':'model','url':'http://localhost:9999/v1',
            'apiKey':'private-token','authMode':'bearer'}
    task={'kind':'image','projectId':'owner','prompt':'图片','referenceIds':[],'parameters':{}}
    async def submitted(value): pass
    assert asyncio.run(provider.generate(config,task,submitted))==('png',b'image')


def test_loopback_models_bypass_system_proxy_for_all_four_kinds(tmp_path, monkeypatch):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from opendirector.integrations.http_settings import trust_environment
    calls=[]
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def reply(self, body, content_type='application/json'):
            if not isinstance(body,bytes): body=json.dumps(body).encode()
            self.send_response(200);self.send_header('Content-Type',content_type)
            self.send_header('Content-Length',str(len(body)));self.end_headers();self.wfile.write(body)
        def do_POST(self):
            calls.append(self.path)
            self.rfile.read(int(self.headers.get('Content-Length','0')))
            assert self.headers.get('Authorization') is None
            if self.path.endswith('/chat/completions'):
                self.reply(b'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n','text/event-stream')
            elif self.path.endswith('/images/generations'):self.reply({'data':[{'b64_json':'aW1hZ2U='}]})
            elif self.path.endswith('/audio/speech'):self.reply(b'audio','audio/mpeg')
            else:self.reply({'id':'video-local'})
        def do_GET(self):
            calls.append(self.path)
            if self.path.endswith('/content'):self.reply(b'video','video/mp4')
            else:self.reply({'id':'video-local','status':'completed'})
    server=ThreadingHTTPServer(('127.0.0.1',0),Handler)
    thread=threading.Thread(target=server.serve_forever,daemon=True);thread.start()
    for key in ('HTTP_PROXY','HTTPS_PROXY','ALL_PROXY','http_proxy','https_proxy','all_proxy'):
        monkeypatch.setenv(key,'http://127.0.0.1:9')
    monkeypatch.setenv('NO_PROXY','');monkeypatch.setenv('no_proxy','')
    base=f'http://127.0.0.1:{server.server_port}/v1'
    config={'kind':'agent','protocol':'openai','modelId':'model','url':base,'apiKey':'','authMode':'none'}
    async def run():
        received=[part async for part in ChatCompletions().stream(config,{'model':'model','messages':[],'stream':True})]
        assert any(part.get('text')=='ok' for part in received)
        provider=GenerationProviders(LocalProjects(tmp_path),poll_interval=0)
        async def submitted(value): assert value=='video-local'
        for kind,result in [('image',('png',b'image')),('audio',('mp3',b'audio')),('video',('mp4',b'video'))]:
            task={'kind':kind,'projectId':'owner','prompt':'test','referenceIds':[],'videoMode':'reference','parameters':{}}
            assert await provider.generate({**config,'kind':kind,'protocol':'vllm_omni' if kind=='video' else 'openai',
                'videoAdapter':'fasth3' if kind=='video' else 'auto'},task,submitted)==result
    try:
        asyncio.run(run())
        assert trust_environment('https://api.example/v1') is True
        assert trust_environment('http://localhost:8000/v1') is False
        assert trust_environment('http://[::1]:8000/v1') is False
        assert len(calls)==6
    finally:
        server.shutdown();server.server_close();thread.join(timeout=5)


def test_self_hosted_speech_uses_the_server_default_or_chosen_voice(tmp_path):
    store=LocalProjects(tmp_path); voices=[]
    def handle(request):
        voices.append(json.loads(request.content)['voice'])
        return httpx.Response(200,content=b'audio')
    provider=GenerationProviders(store,httpx.MockTransport(handle))
    config={'kind':'audio','protocol':'openai','connectionType':'self_hosted','modelId':'Qwen/Qwen3-TTS-12Hz-1.7B-CustomVoice',
            'url':'http://localhost:9999/v1','apiKey':'','authMode':'none'}
    async def run():
        async def submitted(value): pass
        for parameters in ({},{'voice':'vivian'}):
            task={'kind':'audio','projectId':'owner','prompt':'你好','referenceIds':[],'parameters':parameters}
            assert await provider.generate(config,task,submitted)==('mp3',b'audio')
    asyncio.run(run())
    assert voices==['default','vivian']


# Self hosted proxy

def test_self_hosted_origin_is_direct_for_vpn_lan_and_public_services():
    for base, equivalent in [
        ('http://8.92.9.154:8094/v1', 'http://8.92.9.154:8094/videos/id/content'),
        ('http://192.168.1.20:8093/v1', 'http://192.168.1.20:8093/videos/id/content'),
        ('https://model.example/v1', 'https://MODEL.example:443/videos/id/content'),
        ('http://model.example:80/v1', 'http://model.example/videos/id/content'),
    ]:
        config = {'connectionType': 'self_hosted', 'url': base}
        assert trust_environment(base, config=config) is False
        assert trust_environment(equivalent, config=config) is False
        assert trust_environment('https://cdn.example/content', config=config) is True
        assert trust_environment(base, config={**config, 'connectionType': 'api'}) is True
        assert trust_environment('http://127.0.0.1:9000/v1') is False
        assert trust_environment('http://8.92.9.154:9000/v1', config={**config, 'url': 'http://8.92.9.154:8094/v1'}) is True


def test_self_hosted_system_proxy_overrides_origin_bypass_but_keeps_loopback_direct():
    base = 'https://api.openai.com/v1'
    config = {'connectionType': 'self_hosted', 'proxyMode': 'system',
              'proxyModeExplicit': True, 'url': base}
    assert trust_environment(base, config=config) is True
    assert trust_environment('https://api.openai.com/v1/models', config=config) is True
    assert trust_environment('https://cdn.example/content', config=config) is True
    for url in (
        'http://localhost:8000/v1',
        'http://127.0.0.1:9000/v1',
        'http://[::1]:9000/v1',
        'http://[::ffff:127.0.0.1]:9000/v1',
    ):
        assert trust_environment(url, config=config) is False


def test_self_hosted_saved_system_without_explicit_marker_keeps_legacy_routing():
    base = 'https://api.openai.com/v1'
    for marker in (None, False):
        config = {'connectionType': 'self_hosted', 'proxyMode': 'system', 'url': base}
        if marker is not None:
            config['proxyModeExplicit'] = marker
        assert trust_environment(base, config=config) is False
        assert trust_environment('https://api.openai.com/v1/models', config=config) is False
        assert trust_environment('https://cdn.example/content', config=config) is True
        assert trust_environment('http://127.0.0.1:9000/v1', config=config) is False
        assert trust_environment('https://api.openai.com/v1', config={**config, 'proxyModeExplicit': True}) is True


@pytest.mark.parametrize('proxy_mode,external', [('direct', False), (None, True)])
def test_self_hosted_origin_defaults_to_direct_without_explicit_system(proxy_mode, external):
    base = 'https://api.openai.com/v1'
    config = {'connectionType': 'self_hosted', 'url': base}
    if proxy_mode is not None:
        config['proxyMode'] = proxy_mode
    assert trust_environment(base, config=config) is False
    assert trust_environment('https://api.openai.com/v1/models', config=config) is False
    assert trust_environment('https://cdn.example/content', config=config) is external


@pytest.mark.parametrize('connection_type,proxy_mode', [('self_hosted', 'direct'), ('self_hosted', None), ('api', 'direct')])
def test_non_loopback_service_works_with_broken_system_proxy(monkeypatch, connection_type, proxy_mode):
    """Use a local DNS alias to exercise real HTTPX proxy selection, without VPN."""
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *args): pass
        def do_GET(self):
            self.send_response(200)
            self.send_header('Content-Length', '2')
            self.end_headers()
            self.wfile.write(b'ok')

    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    lookup = socket.getaddrinfo
    def resolve(host, *args, **kwargs):
        return lookup('127.0.0.1' if host in {'model.test', b'model.test'} else host, *args, **kwargs)
    monkeypatch.setattr(socket, 'getaddrinfo', resolve)
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'):
        monkeypatch.setenv(name, 'http://127.0.0.1:1')
    monkeypatch.setenv('NO_PROXY', '')
    monkeypatch.setenv('no_proxy', '')
    config = {'connectionType': connection_type, 'url': f'http://model.test:{server.server_port}/v1'}
    if proxy_mode is not None:
        config['proxyMode'] = proxy_mode
    async def run():
        async with httpx.AsyncClient(trust_env=trust_environment(config['url'], config=config)) as client:
            assert (await client.get(config['url'])).text == 'ok'
        for proxied in (
            {**config, 'connectionType': 'self_hosted', 'proxyMode': 'system', 'proxyModeExplicit': True},
            {**config, 'connectionType': 'api', 'proxyMode': 'system'},
        ):
            async with httpx.AsyncClient(trust_env=trust_environment(proxied['url'], config=proxied), timeout=2) as client:
                with pytest.raises((httpx.ConnectError, httpx.ConnectTimeout)):
                    await client.get(proxied['url'])
    try:
        asyncio.run(run())
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


def test_all_model_kinds_submit_resume_and_cancel_use_direct_connection(monkeypatch):
    async_client = httpx.AsyncClient
    flags, calls = [], []
    def client(**kwargs):
        flags.append(kwargs['trust_env'])
        return async_client(**kwargs)
    monkeypatch.setattr(httpx, 'AsyncClient', client)
    prepared = {'prompt': 'test', 'images': [], 'audios': [], 'uploads': [], 'continueSize': None}
    monkeypatch.setattr('opendirector.integrations.providers.generation_references', lambda *args: prepared)
    monkeypatch.setattr('opendirector.integrations.providers.references', lambda *args: [])
    monkeypatch.setattr('opendirector.integrations.vllm_omni.generation_references', lambda *args: prepared)
    def handle(request):
        calls.append((request.method, request.url.path))
        assert request.headers['authorization'] == 'Bearer test-token'
        if request.url.path.endswith('/chat/completions'):
            return httpx.Response(200, text='data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
        if request.url.path.endswith('/audio/speech'):
            assert json.loads(request.content)['voice'] == 'default'
            return httpx.Response(200, content=b'audio')
        if request.url.path.endswith('/images/generations'):
            return httpx.Response(200, json={'data': [{'b64_json': 'aW1hZ2U='}]})
        if request.method == 'POST': return httpx.Response(200, json={'id': 'video-test'})
        if request.method == 'DELETE': return httpx.Response(200, json={'status': 'cancelled'})
        if request.url.path.endswith('/content'): return httpx.Response(200, content=b'mp4')
        return httpx.Response(200, json={'id': 'video-test', 'status': 'completed'})
    transport = httpx.MockTransport(handle)
    provider = GenerationProviders(None, transport, poll_interval=0)
    config = {'protocol': 'openai', 'connectionType': 'self_hosted', 'url': 'https://model.example/v1',
              'modelId': 'generic', 'apiKey': 'test-token', 'authMode': 'bearer'}
    async def run():
        parts = [part async for part in ChatCompletions(transport).stream(config, {'messages': [], 'stream': True})]
        assert any(part.get('text') == 'ok' for part in parts)
        accepted = []
        async def submitted(value): accepted.append(value)
        for kind, result in [('image', ('png', b'image')), ('audio', ('mp3', b'audio'))]:
            assert await provider.generate({**config, 'kind': kind},
                {'kind': kind, 'prompt': 'test', 'parameters': {}}, submitted) == result
        for model in ('FastH3-Omni-3090', 'MiniMaxAI/MiniMax-H3'):
            video_config = {**config, 'kind': 'video', 'protocol': 'vllm_omni', 'modelId': model}
            task = {'kind': 'video', 'prompt': 'test', 'projectId': 'owner', 'referenceIds': [], 'parameters': {}}
            assert await provider.generate(video_config, task, submitted) == ('mp4', b'mp4')
            before = len(calls)
            assert await provider.generate(video_config, {**task, 'externalTaskId': 'video-test'}, submitted) == ('mp4', b'mp4')
            assert all(method == 'GET' for method, _ in calls[before:])
            await provider.cancel(video_config, 'video-test')
        assert accepted == ['video-test', 'video-test']
    asyncio.run(run())
    assert flags and all(flag is False for flag in flags)


def test_external_result_cdn_keeps_proxy_and_never_receives_service_token(monkeypatch, public_cdn):
    async_client = httpx.AsyncClient
    flags = []
    def client(**kwargs):
        flags.append(kwargs['trust_env'])
        return async_client(**kwargs)
    monkeypatch.setattr(httpx, 'AsyncClient', client)
    def handle(request):
        assert 'authorization' not in request.headers
        return httpx.Response(200, content=b'image')
    provider = GenerationProviders(None, httpx.MockTransport(handle))
    config = {'kind': 'image', 'protocol': 'openai', 'connectionType': 'self_hosted',
              'url': 'https://model.example/v1', 'modelId': 'generic', 'apiKey': 'test-token'}
    assert asyncio.run(provider.resume_result(config, 'png', 'https://cdn.example/result.png')) == ('png', b'image')
    assert flags == [True]


# Self hosted queue

def make_context_case(tmp_path):
    store, pid, session = new_project(tmp_path, '自部署排队')
    configs = ModelConfigs(tmp_path)
    config = configs.save('video', 'http://127.0.0.1:18092/v1', 'FastH3-Omni', '', connection_type='self_hosted')
    return store, session, {'id': str(pid)}, configs, config


@pytest.fixture
def context(tmp_path):
    return make_context_case(tmp_path)


def prepare(manager, context):
    store, session, project, _, config = context
    return prepared(manager, (store, project['id'], session), config, parameters={'videoMode': 'reference'})


def test_peer_cancellation_while_waiting_for_video_capacity_survives_release(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_peer_cancellation_while_waiting_for_video_capacity_survives_release(context)
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_same_video_service_remains_queued_until_previous_task_finishes(context)
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_timeout_keeps_remote_id_and_explains_cloud_execution_continues(context, monkeypatch)
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_failed_video_download_keeps_remote_task_for_recovery_without_resubmission(context)


def check_peer_cancellation_while_waiting_for_video_capacity_survives_release(context):
    store, session, project, configs, config = context
    calls = []

    class Provider:
        def validate(self, *args):
            pass

        async def generate(self, config, task, submitted):
            calls.append(task['id'])
            raise ProjectError('Unexpected submission', 502)

    async def run():
        owner = CreationGeneration(store, configs, Provider())
        peer = CreationGeneration(CreationProjects(store.local), configs, Provider())
        task, pinned, private = prepare(owner, context)
        key = config['url'].rstrip('/')
        try:
            async with peer.projects.execution.gpu_slot(key):
                owner._launch(task, pinned, private)
                async with asyncio.timeout(5):
                    while key not in store.execution.local or not store.execution.local[key].locked():
                        await asyncio.sleep(.01)
                await cancel(peer, project['id'], task['id'], session)
                stopped = peer.get_job(project['id'], task['id'])
                assert stopped.cancelRequested and stopped.status == 'cancelled'
            await asyncio.wait_for(settled(owner), 5)
            assert not calls
            assert CreationProjects(store.local).snapshot(project['id']).jobs == (stopped,)
        finally:
            await owner.close()
            await peer.close()

    asyncio.run(run())


def check_same_video_service_remains_queued_until_previous_task_finishes(context):
    store, _, project, configs, _ = context

    async def run():
        gates = [asyncio.Event(), asyncio.Event()]
        started = [asyncio.Event(), asyncio.Event()]

        class Provider:
            calls = []
            def validate(self, *args): pass
            async def generate(self, config, task, submitted):
                index = len(self.calls)
                self.calls.append(task['id'])
                await submitted(f'remote-{index}')
                started[index].set()
                await gates[index].wait()
                return 'mp4', mp4()

        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        first, second = prepare(manager, context), prepare(manager, context)
        try:
            manager._launch(*first)
            await asyncio.wait_for(started[0].wait(), 5)
            manager._launch(*second)
            await asyncio.sleep(.05)
            receipt = next(t for t in tasks(manager, project['id']) if t['id'] == second[0]['id'])
            assert receipt['status'] == 'queued' and receipt['phase'] == 'queued'
            assert receipt['externalTaskId'] is None and provider.calls == [first[0]['id']]
            gates[0].set()
            await asyncio.wait_for(started[1].wait(), 5)
            gates[1].set()
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            assert all(t['status'] == 'succeeded' for t in tasks(manager, project['id']))
            assert provider.calls == [first[0]['id'], second[0]['id']]
        finally:
            gates[0].set(); gates[1].set()
            await manager.close()
    asyncio.run(run())


def check_timeout_keeps_remote_id_and_explains_cloud_execution_continues(context, monkeypatch):
    store, _, project, configs, _ = context
    assert _execution_timeout({'kind': 'video', 'protocol': 'vllm_omni'}) == 14400
    assert _execution_timeout({'kind': 'video', 'protocol': 'happywan_video'}) == 1800
    assert _execution_timeout({'kind': 'audio', 'referenceInputs': {'profile': 'seed-audio'}}) == 3600
    assert _execution_timeout({'kind': 'image'}) == 1800
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout', lambda task: 1)

    class Provider:
        calls = 0
        def validate(self, *args): pass
        async def generate(self, config, task, submitted):
            self.calls += 1
            await submitted('existing-remote-job')
            await asyncio.Event().wait()

    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        try:
            manager._launch(*prepare(manager, context))
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            task = tasks(manager, project['id'])[0]
            assert task['status'] == 'interrupted' and task['recovery'] == 'remote'
            assert task['externalTaskId'] == 'existing-remote-job' and provider.calls == 1
            assert '云端任务未自动取消' in task['errorDetails']['message'] and '磁盘' not in task['errorDetails']['message']
        finally:
            await manager.close()
    asyncio.run(run())


def check_failed_video_download_keeps_remote_task_for_recovery_without_resubmission(context):
    store, _, project, configs, _ = context

    class Provider:
        calls = 0
        def validate(self, *args): pass
        async def generate(self, config, task, submitted):
            self.calls += 1
            await submitted('paid-remote-job')
            raise ProjectError('Download failed', 502)

    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        try:
            manager._launch(*prepare(manager, context))
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            task = tasks(manager, project['id'])[0]
            assert task['status'] == 'failed' and task['recovery'] == 'remote' and task['resumeAllowed'] is True
            assert task['externalTaskId'] == 'paid-remote-job' and provider.calls == 1
        finally:
            await manager.close()
    asyncio.run(run())


def test_video_download_preserves_original_bytes_and_recovers_without_resubmission(tmp_path_factory):
    for model in ['FastH3-Omni', 'MiniMaxAI/MiniMax-H3']:
        for fail_first in [False, True]:
            tmp_path = tmp_path_factory.mktemp('case')
            context = make_context_case(tmp_path)
            check_video_download_preserves_original_bytes_and_recovers_without_resubmission(context, fail_first, model)


def check_video_download_preserves_original_bytes_and_recovers_without_resubmission(context, fail_first, model):
    store, session, project, configs, saved = context
    config = configs.save('video', saved['url'], model, '', saved['id'], connection_type='self_hosted', protocol='vllm_omni')
    requests = []
    original = mp4(seconds=107 / 24)

    def respond(request):
        requests.append((request.method, request.url.path))
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 'paid-remote-job', 'status': 'queued'})
        if request.url.path.endswith('/content'):
            if fail_first and sum(path.endswith('/content') for _, path in requests) == 1:
                return httpx.Response(500, text='Download failed')
            return httpx.Response(200, content=original, headers={'content-type': 'video/mp4'})
        return httpx.Response(200, json={'status': 'completed'})

    async def run():
        manager = CreationGeneration(store, configs)
        manager.provider = GenerationProviders(manager.store, httpx.MockTransport(respond), .001)
        try:
            manager._launch(*prepared(manager, (store, project['id'], session), config,
                parameters={'videoMode': 'reference', 'durationSeconds': 4.33}))
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            initial = tasks(manager, project['id'])[0]
            frozen = store.snapshot(project['id']).jobs[0].inputSnapshot
            if fail_first:
                assert initial['status'] == 'failed' and initial['recovery'] == 'remote' and initial['resumeAllowed'] is True
                await manager.recover(project['id'], initial['id'])
                await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            task = tasks(manager, project['id'])[0]
            assert task['status'] == 'succeeded' and task['id'] == initial['id']
            assert task['externalTaskId'] == 'paid-remote-job' and task['assetId']
            assert task['parameters'] == initial['parameters']
            assert store.snapshot(project['id']).jobs[0].inputSnapshot == frozen
            stream, asset = manager.assets.open_media(project['id'], task['assetId'])
            with stream:
                assert stream.read() == original
            assert asset.metadata.durationSeconds > 4.4
        finally:
            await manager.close()
    asyncio.run(run())
    assert [path for method, path in requests if method == 'POST'] == ['/v1/videos']
    assert sum(path.endswith('/content') for _, path in requests) == (2 if fail_first else 1)


def test_interrupted_remote_video_can_be_cancelled_without_resubmission(tmp_path_factory):
    for state in ['interrupted', 'failed']:
        tmp_path = tmp_path_factory.mktemp('case')
        context = make_context_case(tmp_path)
        check_interrupted_remote_video_can_be_cancelled_without_resubmission(context, state)


def check_interrupted_remote_video_can_be_cancelled_without_resubmission(context, state):
    store, session, project, configs, _ = context

    class Provider:
        cancelled = []
        def validate(self, *args): pass
        async def cancel(self, config, remote_id): self.cancelled.append(remote_id)

    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        task, pinned, _ = prepare(manager, context)
        task.update(status=state, externalTaskId='timed-out-remote', recovery='remote', resumeAllowed=True)
        manager.checkpoint(project['id'], task, pinned)
        try:
            await cancel(manager, project['id'], task['id'], session)
            receipt = tasks(manager, project['id'])[0]
            assert provider.cancelled == ['timed-out-remote']
            assert receipt['status'] == 'cancelled' and receipt['recovery'] == 'remote'
            assert receipt['resumeAllowed'] and not manager.jobs
        finally:
            await manager.close()
    asyncio.run(run())


def test_waiting_for_one_service_does_not_block_other_services_and_can_be_cancelled(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_waiting_for_one_service_does_not_block_other_services_and_can_be_cancelled(context)
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_interrupted_task_resumes_same_id_with_no_new_submission(context)
    tmp_path = tmp_path_factory.mktemp('case')
    context = make_context_case(tmp_path)
    check_cancel_interrupted_task_rejects_changed_service(context)


def check_waiting_for_one_service_does_not_block_other_services_and_can_be_cancelled(context):
    store, session, project, configs, _ = context
    other_config = configs.save('video', 'http://127.0.0.1:18093/v1', 'FastH3-Omni', '', connection_type='self_hosted')

    async def run():
        started, release = asyncio.Queue(), asyncio.Event()
        class Provider:
            calls = []
            def validate(self, *args): pass
            async def generate(self, config, task, submitted):
                self.calls.append(task['id'])
                await submitted('remote-' + task['id'])
                await started.put(task['id'])
                await release.wait()
                return 'mp4', mp4()
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        first, queued = prepare(manager, context), prepare(manager, context)
        other = prepare(manager, (store, session, project, configs, other_config))
        try:
            manager._launch(*first)
            assert await asyncio.wait_for(started.get(), 5) == first[0]['id']
            manager._launch(*queued)
            manager._launch(*other)
            assert await asyncio.wait_for(started.get(), 5) == other[0]['id']
            assert queued[0]['id'] not in provider.calls
            await cancel(manager, project['id'], queued[0]['id'], session)
            release.set()
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            receipt = next(t for t in tasks(manager, project['id']) if t['id'] == queued[0]['id'])
            assert receipt['status'] == 'cancelled' and receipt['externalTaskId'] is None
            assert provider.calls == [first[0]['id'], other[0]['id']]
        finally:
            release.set()
            await manager.close()
    asyncio.run(run())


def test_queue_wait_is_not_part_of_execution_timeout(context, monkeypatch):
    store, _, project, configs, _ = context
    timed = []
    real_timeout = asyncio.timeout
    def execution_timeout(seconds):
        timed.append(seconds)
        return real_timeout(seconds)
    monkeypatch.setattr('opendirector.application.creation.generation_runtime.asyncio.timeout', execution_timeout)

    async def run():
        started, release = asyncio.Event(), asyncio.Event()
        class Provider:
            def validate(self, *args): pass
            async def generate(self, config, task, submitted):
                await submitted('known-' + task['id'])
                started.set()
                await release.wait()
                return 'mp4', mp4()
        manager = CreationGeneration(store, configs, Provider())
        try:
            manager._launch(*prepare(manager, context))
            await asyncio.wait_for(started.wait(), 5)
            manager._launch(*prepare(manager, context))
            await asyncio.sleep(.05)
            assert timed == [14400]
            release.set()
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            assert timed == [14400, 14400]
            assert all(t['status'] == 'succeeded' for t in tasks(manager, project['id']))
        finally:
            release.set()
            await manager.close()
    asyncio.run(run())


def check_interrupted_task_resumes_same_id_with_no_new_submission(context):
    store, session, project, configs, _ = context
    class Provider:
        recovered = []
        def validate(self, *args): pass
        async def generate(self, config, task, submitted):
            assert task['externalTaskId'] == 'original-remote'
            self.recovered.append((task['id'], task['externalTaskId']))
            return 'mp4', mp4()
    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        task, pinned, _ = prepare(manager, context)
        task.update(status='interrupted', phase='poll', externalTaskId='original-remote', recovery='remote', resumeAllowed=True)
        manager.checkpoint(project['id'], task, pinned)
        try:
            await asyncio.gather(*(manager.recover(project['id'], task['id']) for _ in range(2)))
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            assert provider.recovered == [(task['id'], 'original-remote')]
            assert tasks(manager, project['id'])[0]['status'] == 'succeeded'
        finally:
            await manager.close()
    asyncio.run(run())


def check_cancel_interrupted_task_rejects_changed_service(context):
    store, session, project, configs, config = context
    class Provider:
        def validate(self, *args): pass
        async def cancel(self, *args): raise AssertionError('Must not cancel on a different service')
    async def run():
        manager = CreationGeneration(store, configs, Provider())
        task, pinned, _ = prepare(manager, context)
        task.update(status='interrupted', phase='poll', externalTaskId='original-remote', recovery='remote', resumeAllowed=True)
        manager.checkpoint(project['id'], task, pinned)
        configs.save('video', 'http://127.0.0.1:19999/v1', 'FastH3-Omni', '', config['id'], connection_type='self_hosted')
        try:
            await cancel(manager, project['id'], task['id'], session)
            receipt = tasks(manager, project['id'])[0]
            assert receipt['status'] == 'cancelled' and receipt['externalTaskId'] == 'original-remote'
            assert receipt['errorDetails']['stage'] == 'cancel'
            assert store.snapshot(project['id']).jobs[0].remoteCancellation == 'unknown'
        finally:
            await manager.close()
    asyncio.run(run())


def test_terminal_video_failure_requires_evidence_for_the_same_task():
    for status, object_type, returned_id, terminal in [
        (200, 'video', 'original-remote', True),
        (400, 'video', 'original-remote', True),
        (400, 'video', 'another-job', False),
        (500, 'video', 'original-remote', True),
        (500, 'video', 'another-job', False),
        (500, 'error', 'original-remote', False),
        (503, 'video', 'original-remote', False),
    ]:
        check_terminal_video_failure_requires_evidence_for_the_same_task(status, object_type, returned_id, terminal)


def check_terminal_video_failure_requires_evidence_for_the_same_task(status, object_type, returned_id, terminal):
    calls = []
    def handle(request):
        calls.append(request.method)
        return httpx.Response(status, json={'id': returned_id, 'object': object_type,
            'status': 'failed', 'error': {'code': 500, 'message': 'private-diagnostic'}})
    provider = GenerationProviders(None, httpx.MockTransport(handle), retry_delays=())
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'connectionType': 'self_hosted',
        'modelId': 'FastH3-Omni', 'url': 'http://model.test/v1', 'authMode': 'none'}
    task = {'kind': 'video', 'externalTaskId': 'original-remote'}
    async def run():
        with pytest.raises(GenerationError) as caught:
            await provider.generate(config, task, None)
        assert (caught.value.details.providerStatus == 'failed') is terminal
        assert 'private-diagnostic' not in str(caught.value)
    asyncio.run(run())
    assert calls == ['GET']


def test_confirmed_failed_video_does_not_recover_or_generate_again(context):
    store, session, project, configs, _ = context
    calls = []
    def handle(request):
        calls.append(request.method)
        return httpx.Response(500, json={'id': 'original-remote', 'object': 'video',
            'status': 'failed', 'error': {'code': 500, 'message': 'private-diagnostic'}})
    provider = GenerationProviders(store, httpx.MockTransport(handle), retry_delays=())
    async def run():
        manager = CreationGeneration(store, configs, provider)
        task, pinned, config = prepare(manager, context)
        task.update(phase='poll', externalTaskId='original-remote')
        manager.checkpoint(project['id'], task, pinned)
        try:
            manager._launch(task, pinned, config, 'remote')
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            receipt = tasks(manager, project['id'])[0]
            assert receipt['status'] == 'failed' and receipt['recovery'] == 'retry'
            assert not receipt['resumeAllowed'] and receipt['errorDetails']['providerStatus'] == 'failed'
            for _ in range(2):
                await manager.recover(project['id'], task['id'])
            assert calls == ['GET']
        finally:
            await manager.close()
    asyncio.run(run())


def test_both_video_adapters_recognize_terminal_status_without_new_submission():
    for state in ['failed', 'cancelled', 'expired']:
        for model in ['FastH3-Omni', 'MiniMaxAI/MiniMax-H3']:
            check_both_video_adapters_recognize_terminal_status_without_new_submission(model, state)


def check_both_video_adapters_recognize_terminal_status_without_new_submission(model, state):
    calls = []
    def handle(request):
        calls.append(request.method)
        return httpx.Response(200, json={'id': 'original-remote', 'object': 'video', 'status': state})
    provider = GenerationProviders(None, httpx.MockTransport(handle), retry_delays=())
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'connectionType': 'self_hosted',
        'modelId': model, 'url': 'http://model.test/v1', 'authMode': 'none'}
    async def run():
        with pytest.raises(GenerationError) as caught:
            await provider.generate(config, {'kind': 'video', 'externalTaskId': 'original-remote'}, None)
        assert caught.value.details.providerStatus == state
    asyncio.run(run())
    assert calls == ['GET']


def test_vllm_poll_retries_transient_500_without_resubmitting_and_keeps_terminal_500_immediate():
    for model in ['FastH3-Omni', 'MiniMaxAI/MiniMax-H3']:
        check_vllm_poll_retries_transient_500_without_resubmitting_and_keeps_terminal_500_immediate(model)


def check_vllm_poll_retries_transient_500_without_resubmitting_and_keeps_terminal_500_immediate(model):
    calls, submitted = [], []
    def transient_then_done(request):
        calls.append((request.method, request.url.path))
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 'remote-449', 'status': 'queued'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'video-bytes')
        polls = [p for m, p in calls if m == 'GET' and p == '/v1/videos/remote-449']
        if len(polls) == 1:
            return httpx.Response(500, json={'error': {'message': 'temporary gateway hiccup'}})
        if len(polls) == 2:
            return httpx.Response(429, json={'error': {'message': 'busy'}})
        return httpx.Response(200, json={'id': 'remote-449', 'object': 'video', 'status': 'completed'})

    provider = GenerationProviders(None, httpx.MockTransport(transient_then_done), poll_interval=0, retry_delays=(0, 0))
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'connectionType': 'self_hosted',
        'modelId': model, 'url': 'http://model.test/v1', 'authMode': 'none'}
    async def on_submitted(external_id):
        submitted.append(external_id)
    mode = 'reference' if model == 'FastH3-Omni' else 'first_frame'
    result = asyncio.run(provider.generate(config, {'projectId': 'p', 'kind': 'video', 'videoMode': mode, 'prompt': 'test', 'referenceIds': [], 'parameters': {}}, on_submitted))
    assert result == ('mp4', b'video-bytes')
    assert submitted == ['remote-449']
    assert sum(method == 'POST' for method, _ in calls) == 1
    assert sum(method == 'GET' and path == '/v1/videos/remote-449' for method, path in calls) == 3

    terminal_calls = []
    def confirmed_terminal(request):
        terminal_calls.append(request.method)
        return httpx.Response(500, json={'id': 'remote-449', 'object': 'video', 'status': 'failed',
            'error': {'code': 500, 'message': 'model crashed'}})
    terminal_provider = GenerationProviders(None, httpx.MockTransport(confirmed_terminal), poll_interval=0, retry_delays=(0, 0))
    async def run_terminal():
        with pytest.raises(GenerationError) as caught:
            await terminal_provider.generate(config, {'kind': 'video', 'externalTaskId': 'remote-449'}, None)
        assert caught.value.details.providerStatus == 'failed'
        assert caught.value.details.category == 'provider'
    asyncio.run(run_terminal())
    assert terminal_calls == ['GET']


def test_exhausted_vllm_poll_500_preserves_remote_id_for_recovery_without_resubmitting(context):
    store, session, project, configs, _ = context
    calls, healthy = [], False
    def handle(request):
        calls.append((request.method, request.url.path))
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=mp4())
        if not healthy:
            return httpx.Response(500, json={'error': {'message': 'backend restart'}})
        return httpx.Response(200, json={'id': 'original-remote', 'object': 'video', 'status': 'completed'})
    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0, retry_delays=(0,))
    async def run():
        nonlocal healthy
        manager = CreationGeneration(store, configs, provider)
        task, pinned, config = prepare(manager, context)
        task.update(phase='poll', externalTaskId='original-remote')
        manager.checkpoint(project['id'], task, pinned)
        try:
            manager._launch(task, pinned, config, 'remote')
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            failed = tasks(manager, project['id'])[0]
            assert failed['status'] == 'failed' and failed['resumeAllowed']
            assert failed['externalTaskId'] == 'original-remote'
            assert failed['errorDetails']['category'] == 'temporary'
            assert len(calls) == 2 and all(method == 'GET' for method, _ in calls)
            healthy = True
            await manager.recover(project['id'], task['id'])
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            recovered = tasks(manager, project['id'])[0]
            assert recovered['status'] == 'succeeded' and recovered['externalTaskId'] == 'original-remote'
            assert not any(method == 'POST' for method, _ in calls)
        finally:
            await manager.close()
    asyncio.run(run())

HAPPYWAN_URL = 'https://ws-fixture.cn-beijing.maas.aliyuncs.com/api/v1'


@pytest.mark.parametrize('kind', ['video', 'image'])
def test_submission_timeout_without_remote_id_stays_bounded(context, monkeypatch, kind):
    store, session, project, configs, _ = context
    if kind == 'video':
        config = configs.save('video', HAPPYWAN_URL, 'happywan-prime', 'fixture-key', protocol='happywan_video')
        options = {'parameters': {'videoMode': 'first_frame', 'durationSeconds': 2}}
    else:
        config = configs.save('image', 'https://image.test/v1', 'image-model', 'fixture-key')
        options = {}
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout', lambda task: .5)

    class Provider:
        calls = 0

        def validate(self, *args):
            pass

        async def generate(self, config, task, submitted):
            self.calls += 1
            await asyncio.Event().wait()

    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        try:
            task, pinned, private = prepared(manager, (store, project['id'], session), config, kind=kind, **options)
            await asyncio.wait_for(manager._run(task, pinned, private), 2)
            receipt = tasks(manager, project['id'])[0]
            assert receipt['status'] == 'interrupted' and receipt['phase'] == 'submit'
            assert receipt['externalTaskId'] is None
            assert receipt['recovery'] == 'review' and receipt['resumeAllowed'] is False
            assert provider.calls == 1
            await manager.recover(project['id'], task['id'])
            assert provider.calls == 1
            assert tasks(manager, project['id'])[0]['recovery'] == 'review'
        finally:
            await manager.close()
    asyncio.run(run())


def test_remote_video_long_polls_keep_cloud_concurrency_and_release_on_cancel(context):
    store, session, project, configs, _ = context
    remote = configs.save('video', HAPPYWAN_URL, 'happywan-prime', 'fixture-key', protocol='happywan_video')

    async def run():
        started, release = asyncio.Queue(), asyncio.Event()

        class Provider:
            calls = []

            def validate(self, *args):
                pass

            async def generate(self, config, task, submitted):
                self.calls.append(task['id'])
                await submitted('remote-' + task['id'])
                await started.put(task['id'])
                await release.wait()
                return 'mp4', mp4()

        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        capacity = manager.projects.execution.ceiling
        try:
            active = []
            for _ in range(capacity):
                job = prepared(manager, (store, project['id'], session), remote,
                    parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
                manager._launch(*job)
                active.append(job)
            running = {await asyncio.wait_for(started.get(), 5) for _ in range(capacity)}
            assert running == {job[0]['id'] for job in active}
            queued = prepared(manager, (store, project['id'], session), remote,
                parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
            manager._launch(*queued)
            await asyncio.sleep(.05)
            assert queued[0]['id'] not in provider.calls
            assert next(t for t in tasks(manager, project['id']) if t['id'] == queued[0]['id'])['status'] == 'queued'
            cancelled = active[0][0]['id']
            await cancel(manager, project['id'], cancelled, session)
            assert await asyncio.wait_for(started.get(), 5) == queued[0]['id']
            assert cancelled not in provider.calls[capacity:]
            receipt = next(t for t in tasks(manager, project['id']) if t['id'] == cancelled)
            assert receipt['status'] == 'cancelled' and receipt['externalTaskId'] == 'remote-' + cancelled
            release.set()
            await asyncio.gather(*(job.future for job in list(manager.jobs.values())))
            receipts = {t['id']: t for t in tasks(manager, project['id'])}
            assert receipts[cancelled]['status'] == 'cancelled'
            assert receipts[queued[0]['id']]['status'] == 'succeeded'
            assert len(provider.calls) == capacity + 1
        finally:
            release.set()
            await manager.close()
    asyncio.run(run())


def test_self_hosted_poll_and_download_share_original_total_deadline(context, monkeypatch):
    store, _, project, configs, _ = context
    scaled_timeout, poll_delay = 2.0, 1.0
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout',
                        lambda task: scaled_timeout)
    downloads, download_started = [], []

    class Provider:
        def validate(self, *args):
            pass

        async def generate(self, config, task, submitted, result_ready=None):
            await submitted('self-hosted-remote')
            await asyncio.sleep(poll_delay)
            return 'mp4', await result_ready('mp4', 'https://download.test/result.mp4')

        async def resume_result(self, config, suffix, url):
            download_started.append(asyncio.get_running_loop().time())
            downloads.append(url)
            await asyncio.sleep(60)

    async def run():
        manager = CreationGeneration(store, configs, Provider())
        try:
            task, pinned, private = prepare(manager, context)
            await asyncio.wait_for(manager._run(task, pinned, private), 6)
            finished = asyncio.get_running_loop().time()
            receipt = tasks(manager, project['id'])[0]
            assert downloads == ['https://download.test/result.mp4'] and download_started
            assert receipt['status'] == 'interrupted' and receipt['externalTaskId'] == 'self-hosted-remote'
            assert receipt['recovery'] == 'remote' and receipt['resumeAllowed'] is True
            assert '等待超过允许时长' in receipt['errorDetails']['message']
            assert finished - download_started[0] < scaled_timeout * .85
            assert not store.snapshot(project['id']).assets
        finally:
            await manager.close()
    asyncio.run(run())


def test_remote_video_stalled_result_handoff_stays_bounded(context, monkeypatch):
    store, session, project, configs, _ = context
    remote = configs.save('video', HAPPYWAN_URL, 'happywan-prime', 'fixture-key', protocol='happywan_video')
    scaled_timeout = 1.0
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout',
                        lambda task: scaled_timeout)
    entered, release = threading.Event(), threading.Event()
    entered_at, stalled = [], []
    original_locator = GenerationResults.locator

    def stalled_locator(self, suffix, url):
        if not stalled:
            stalled.append(True)
            entered_at.append(time.monotonic())
            entered.set()
            release.wait(5)
            return None
        return original_locator(self, suffix, url)

    monkeypatch.setattr(GenerationResults, 'locator', stalled_locator)

    class Provider:
        submissions = 0

        def validate(self, *args):
            pass

        async def generate(self, config, task, submitted, result_ready=None):
            self.submissions += 1
            await submitted('remote-handoff')
            await result_ready('mp4', 'https://download.test/result.mp4')
            raise AssertionError('stalled handoff did not time out')

        async def resume_result(self, config, suffix, url):
            raise AssertionError('download must not start after a stalled handoff')

    async def run():
        provider = Provider()
        manager = CreationGeneration(store, configs, provider)
        try:
            task, pinned, private = prepared(manager, (store, project['id'], session), remote,
                parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
            await asyncio.wait_for(manager._run(task, pinned, private), 3)
            finished = time.monotonic()
            receipt = tasks(manager, project['id'])[0]
            assert entered.is_set() and entered_at
            assert receipt['status'] == 'interrupted' and receipt['externalTaskId'] == 'remote-handoff'
            assert receipt['recovery'] == 'remote' and receipt['resumeAllowed'] is True
            assert receipt['errorDetails'] is not None and receipt['errorDetails']['stage'] == 'save'
            assert provider.submissions == 1
            snapshot = store.snapshot(project['id'])
            assert not snapshot.assets and not snapshot.results
            assert finished - entered_at[0] < scaled_timeout * 2
        finally:
            release.set()
            await manager.close()
    asyncio.run(run())


# Local inference transport

def test_command_supervisor_preserves_output_and_exit_status_without_parent_eof():
    for exit_code in [0, 3]:
        process = subprocess.Popen([sys.executable, '-I', str(WORKER), 'run', sys.executable,
                                    '-c', f'print("command-output", flush=True); raise SystemExit({exit_code})'],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        try:
            assert 'childPid' in json.loads(process.stdout.readline())
            assert process.wait(timeout=5) == exit_code
            assert process.stdout.read() == b'command-output\n'
            assert process.stderr.read() == b''
        finally:
            process.stdin.close()
            if process.poll() is None:
                process.kill()
            process.wait()


def test_gateway_authenticates_streams_and_releases_requests_on_disconnect(tmp_path):
    async def run():
        calls = []
        active = []
        async def speech(request):
            calls.append((request.headers.get('authorization'), await request.body()))
            async def body():
                yield b'RIFF'
                await asyncio.sleep(.03)
                yield b'audio'
            return StreamingResponse(body(), media_type='audio/wav')
        upstream_app = Starlette(routes=[Route('/v1/audio/speech', speech, methods=['POST'])])
        listener = socket.socket()
        listener.bind(('127.0.0.1', 0))
        listener.listen(128)
        upstream = uvicorn.Server(uvicorn.Config(upstream_app, lifespan='off', access_log=False, log_level='warning'))
        serving = asyncio.create_task(upstream.serve(sockets=[listener]))
        while not upstream.started:
            await asyncio.sleep(.01)
        backend = LocalInferenceBackend(tmp_path)
        backend.open()
        handlers = {sig: signal.getsignal(sig) for sig in (signal.SIGINT, signal.SIGTERM)}
        def acquire(deployment, authorization):
            if authorization != 'Bearer gateway-key':
                raise local_error('local_model_auth', 403)
            assert deployment == 'model'
            active.append(deployment)
            def release():
                active.remove(deployment)
            return f'http://127.0.0.1:{listener.getsockname()[1]}', 'upstream-key', release
        try:
            urls = await asyncio.gather(*(backend.start_gateway(acquire) for _ in range(4)))
            assert len(set(urls)) == 1
            assert {sig: signal.getsignal(sig) for sig in handlers} == handlers
            url = urls[0]
            async with httpx.AsyncClient(trust_env=False) as client:
                target = url + '/model/v1/audio/speech'
                denied = await client.post(target, json={})
                assert denied.status_code == 403 and denied.json()['error']['code'] == 'local_model_auth'
                assert 'credentials' in denied.json()['error']['message']
                response = await client.post(target, headers={'Authorization': 'Bearer gateway-key'}, json={'input': 'hello'})
                assert response.status_code == 200 and response.content == b'RIFFaudio'
                assert response.headers['content-type'] == 'audio/wav'
                assert calls == [('Bearer upstream-key', b'{"input":"hello"}')]
                assert not active
                async with client.stream('POST', target, headers={'Authorization': 'Bearer gateway-key'}, json={}) as response:
                    async for part in response.aiter_bytes():
                        assert part
                        break
                for _ in range(100):
                    if not active:
                        break
                    await asyncio.sleep(.01)
                assert not active
        finally:
            await backend.close()
            upstream.should_exit = True
            await serving
            listener.close()
    asyncio.run(run())


@pytest.mark.skipif(os.name != 'posix', reason='The macOS supervisor owns POSIX process groups')
@pytest.mark.parametrize('ignore_term', [False, True])
def test_supervisor_cleans_api_and_workers_when_parent_control_pipe_closes(tmp_path, ignore_term):
    child = tmp_path / 'child.py'
    grandchild_file = tmp_path / 'grandchild.pid'
    child.write_text('import subprocess,sys,time,signal\nfrom pathlib import Path\n'
                     + ('signal.signal(signal.SIGTERM, signal.SIG_IGN)\n' if ignore_term else '') +
                     'p=subprocess.Popen([sys.executable,"-c","import time;time.sleep(120)"])\n'
                     'Path(sys.argv[1]).write_text(str(p.pid))\ntime.sleep(120)\n')
    with (tmp_path / 'model.log').open('wb') as log:
        process = subprocess.Popen([sys.executable, '-I', str(WORKER), 'serve', sys.executable,
                                    str(child), str(grandchild_file)], stdin=subprocess.PIPE,
                                   stdout=subprocess.PIPE, stderr=log)
        child_pid = json.loads(process.stdout.readline())['childPid']
        try:
            deadline = time.monotonic() + 5
            while not grandchild_file.exists() and time.monotonic() < deadline:
                time.sleep(.02)
            grandchild_pid = int(grandchild_file.read_text())
            process.stdin.close()
            assert process.wait(timeout=12) == 0
            for pid in (child_pid, grandchild_pid):
                deadline = time.monotonic() + 5
                while time.monotonic() < deadline:
                    observed = subprocess.run(['ps', '-o', 'stat=', '-p', str(pid)], capture_output=True, text=True).stdout.strip()
                    if not observed or observed.startswith('Z'):
                        break
                    time.sleep(.05)
                assert not observed or observed.startswith('Z'), (pid, observed)
        finally:
            if process.poll() is None:
                process.kill()
            try:
                os.killpg(child_pid, signal.SIGKILL)
            except ProcessLookupError:
                pass
            process.wait()
