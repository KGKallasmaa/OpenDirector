from io import BytesIO
import asyncio
import base64
import json
from pathlib import Path
import shutil
import subprocess
from types import SimpleNamespace
from uuid import uuid4
import wave

from fastapi.testclient import TestClient
from PIL import Image
import httpx
import pytest

from opendirector.application.prompt_optimization import SKILLS
from opendirector.agent import prompt_rewrite


@pytest.mark.anyio
@pytest.mark.parametrize('runtime', ['codex', 'claude'])
async def test_harness_mounts_the_original_clip_with_a_local_file_reference(runtime, monkeypatch, tmp_path):
    clip_bytes = b'fixture bytes handed to the video reader'
    monkeypatch.setenv('OPENDIRECTOR_TEMP_DIR', str(tmp_path))
    monkeypatch.setattr(prompt_rewrite, 'cli_args', lambda _: ['fixture-cli'])
    monkeypatch.setattr(prompt_rewrite.native, 'codex_isolation_flags', lambda _: ())

    async def spawn(*args, cwd, **_):
        clip = cwd / 'source.mp4'
        assert clip.read_bytes() == clip_bytes
        if runtime == 'codex':
            assert 'mcp_servers.workshop_video.enabled_tools=["inspect_clip"]' in args
            assert 'mcp_servers.workshop_video.tools.inspect_clip.approval_mode="approve"' in args
            tool_args = next(arg for arg in args if arg.startswith('mcp_servers.workshop_video.args='))
            assert json.loads(tool_args.split('=', 1)[1])[-1] == str(clip)
            result = b'{"type":"item.completed","item":{"type":"agent_message","text":"ok"}}\n{"type":"turn.completed"}'
        else:
            config = json.loads(args[args.index('--mcp-config') + 1])
            assert config['mcpServers']['workshop_video']['args'][-1] == str(clip)
            assert 'mcp__workshop_video__inspect_clip' in args
            result = b'{"type":"result","subtype":"success","result":"ok"}'

        async def communicate(data):
            text = data.decode()
            if runtime == 'claude':
                text = json.loads(text)['message']['content'][0]['text']
            assert str(clip) in text and 'inspect_clip' in text
            (cwd / 'clip-inspected').touch()
            return result, b''

        return SimpleNamespace(communicate=communicate, returncode=0)

    async def terminate(*_, **__):
        pass

    monkeypatch.setattr(prompt_rewrite.asyncio, 'create_subprocess_exec', spawn)
    monkeypatch.setattr(prompt_rewrite, 'terminate', terminate)
    parts = [{'type': 'video_url', 'video_url': {'url': 'data:video/mp4;base64,' + base64.b64encode(clip_bytes).decode()}}]
    assert await prompt_rewrite.rewrite(runtime, 'fixture-model', 'auto',
        [{'role': 'system', 'content': 'Analyze this clip.'}, {'role': 'user', 'content': parts}]) == 'ok'
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.chat_completions import ChatCompletions
from opendirector.installation import H3_IMAGE_PROMPT_SKILL, builtin_skills, h3_image_prompt_guidance
from opendirector_api.main import create_app


@pytest.mark.anyio
@pytest.mark.parametrize('events,expected', [
    ([{'type': 'thinking'}, {'type': 'delta', 'text': 'Hello'}], 'Hello'),
    ([{'type': 'delta', 'text': 'Hello'}, {'type': 'thinking'}], 'Hello'),
])
async def test_configured_reply_ignores_non_delta_stream_events(events, expected):
    from opendirector.application.prompt_optimization import PromptOptimization

    class Chat:
        async def stream(self, config, payload):
            for event in events:
                yield event

    optimization = PromptOptimization(None, None, Chat())
    assert await optimization._configured_reply(
        {'url': 'http://127.0.0.1:12345/v1', 'modelId': 'fixture'}, [], 'auto') == expected


@pytest.mark.anyio
async def test_codex_reports_account_model_rejection(monkeypatch):
    monkeypatch.setattr(prompt_rewrite, 'cli_args', lambda _: ['fixture-cli'])
    monkeypatch.setattr(prompt_rewrite.native, 'codex_isolation_flags', lambda _: ())

    async def communicate(_):
        return (b'{"type":"error","message":"The fixture model is not supported when using Codex with a ChatGPT account."}', b'')

    async def spawn(*args, **kwargs):
        return SimpleNamespace(returncode=1, communicate=communicate)

    async def terminate(*args, **kwargs):
        pass

    monkeypatch.setattr(prompt_rewrite.asyncio, 'create_subprocess_exec', spawn)
    monkeypatch.setattr(prompt_rewrite, 'terminate', terminate)
    with pytest.raises(ProjectError) as failure:
        await prompt_rewrite.rewrite('codex', 'fixture-model', 'auto',
            [{'role': 'system', 'content': 'Edit text.'}, {'role': 'user', 'content': 'Text'}])
    assert failure.value.code == 'prompt_optimization_cli_model'


@pytest.mark.merge
def test_rewrite_uses_actual_project_assets_and_h3_skill_without_generating(tmp_path, monkeypatch):
    received = []
    outputs = iter(['Keep the shot [[OD_REF_1]] and the spoken line.', 'Lost the inline reference.', 'Improved image.'])

    def model(request):
        received.append(json.loads(request.content))
        answer = next(outputs)
        delta = {'choices': [{'delta': {'content': answer}, 'finish_reason': 'stop'}]}
        return httpx.Response(200, text=f'data: {json.dumps(delta)}\n\ndata: [DONE]\n\n')

    local = LocalProjects(tmp_path)
    configs = ModelConfigs(tmp_path)
    text = configs.save('agent', 'http://127.0.0.1:12345/v1', 'text-only', '', auth_mode='none')
    vision = configs.save('agent', 'http://127.0.0.1:12345/v1', 'vision-text', '', auth_mode='none',
                          input_modalities=['text', 'image'])
    video = configs.save('video', 'http://127.0.0.1:12345/v1', 'FastH3-Omni-INT8', '',
                         protocol='vllm_omni', connection_type='self_hosted', auth_mode='none',
                         video_adapter='fasth3')
    project, node_id, spec_id, reference_id, image_id, upload = map(str, (uuid4() for _ in range(6)))
    root = f'/api/creation/projects/{project}'
    app = create_app(local, chat_provider=ChatCompletions(httpx.MockTransport(model)))
    with TestClient(app, headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as c:
        def command(kind, payload):
            response = c.post(root + '/commands', json=dict(type=kind, projectId=project, commandId=str(uuid4()), payload=payload))
            assert response.status_code == 200 and response.json()['status'] == 'applied', response.text
            return response.json()

        command('project.create', {'name': 'Prompt optimization'})
        assert c.post(root + '/open').status_code == 200
        with BytesIO() as buf:
            Image.new('RGB', (64, 64), 'purple').save(buf, format='PNG')
            assert c.put(root + '/uploads/' + upload, content=buf.getvalue(),
                         headers={'X-Asset-Name': 'reference.png'}).status_code == 200
        command('asset.import', {'uploadHandle': upload, 'name': 'reference.png', 'expectedKind': 'image'})
        command('asset.writeText', {'name': 'notes.md', 'text': 'Keep the exact spoken line.'})
        before = c.get(root).json()
        assets = {a['kind']: {**{k: a[k] for k in ('kind', 'revision', 'fingerprint')}, 'assetId': a['id']}
                  for a in before['assets']}
        operations = [
            {'type': 'generationSpec.create', 'payload': {'spec': {'id': spec_id, 'projectId': project,
             'kind': 'video', 'modelConfigId': video['id'], 'parameters': {'videoMode': 'reference', 'durationSeconds': 5}}}},
            {'type': 'canvas.show', 'payload': {'item': {'id': node_id, 'projectId': project, 'kind': 'video',
             'position': {'x': 100, 'y': 50}, 'binding': {'role': 'generation',
             'objectRef': {'objectType': 'generation_spec', 'id': spec_id}}}}},
            {'type': 'canvas.show', 'payload': {'item': {'id': image_id, 'projectId': project, 'kind': 'image',
             'position': {'x': 0, 'y': 50}, 'binding': {'role': 'empty'}}}},
            *({'type': 'reference.add', 'payload': {'reference': {'id': rid, 'projectId': project,
                 'targetSpecId': spec_id, 'binding': 'pinned', 'source': assets[kind], 'order': order}}}
              for order, (kind, rid) in enumerate((('image', reference_id), ('text', str(uuid4()))))),
        ]
        command('creation.batch', {'operations': operations})
        before = c.get(root).json()
        # The original browser still holds the editing lease. A separate
        # caller can rewrite from the saved snapshot without opening it.
        response = c.post(root + f'/items/{node_id}/optimize-prompt',
                          headers={'X-OpenDirector-Session': str(uuid4())},
                          json={'prompt': 'Continue with [[OD_REF_1]]', 'inlineReferences': [reference_id]})
        assert response.status_code == 200, response.text
        assert response.json() == {'prompt': 'Keep the shot [[OD_REF_1]] and the spoken line.',
                                   'skill': SKILLS['fasth3-omni'], 'audioOmitted': False}
        first = received[0]
        assert first['model'] == vision['modelId']
        rules = (builtin_skills() / SKILLS['fasth3-omni'] / 'SKILL.md').read_text(encoding='utf-8')
        assert rules in first['messages'][0]['content']
        parts = first['messages'][1]['content']
        assert 'Continue with [[OD_REF_1]]' in parts[0]['text']
        assert any(p.get('text') == 'Keep the exact spoken line.' for p in parts)
        data_url = next(p['image_url']['url'] for p in parts if p['type'] == 'image_url')
        with Image.open(BytesIO(base64.b64decode(data_url.split(',')[1]))) as input_image:
            assert input_image.size == (64, 64)
        response = c.post(root + f'/items/{node_id}/optimize-prompt',
                          json={'prompt': 'Continue with [[OD_REF_1]]', 'inlineReferences': [reference_id]})
        assert response.status_code == 502 and response.json()['code'] == 'prompt_optimization_result'
        response = c.post(root + f'/items/{image_id}/optimize-prompt', json={'prompt': 'An image at dusk.'})
        assert response.status_code == 200 and response.json()['skill'] is None
        assert received[-1]['model'] == text['modelId']
        rewrite_url = root + f'/items/{node_id}/optimize-prompt'
        draft = {'prompt': 'Continue with [[OD_REF_1]]', 'inlineReferences': [reference_id]}
        response = c.post(rewrite_url, json={**draft, 'assistantModel': {'runtime': 'default', 'modelId': text['id']}})
        assert response.status_code == 409 and response.json()['code'] == 'prompt_optimization_vision'
        response = c.post(rewrite_url, json={**draft, 'assistantModel': {'runtime': 'deepseek'}})
        assert response.status_code == 409 and response.json()['code'] == 'prompt_optimization_cli_unsupported'

        async def rewrite(runtime, model_id, thinking, messages):
            assert (runtime, model_id, thinking) == ('codex', None, 'high')
            assert rules in messages[0]['content']
            assert any(part['type'] == 'image_url' for part in messages[1]['content'])
            return 'Native model prompt with [[OD_REF_1]].'

        monkeypatch.setattr('opendirector.agent.prompt_rewrite.rewrite', rewrite)
        response = c.post(rewrite_url, json={**draft,
            'assistantModel': {'runtime': 'codex', 'runtimeModel': None, 'thinking': 'high'}})
        assert response.status_code == 200, response.text
        assert response.json()['prompt'] == 'Native model prompt with [[OD_REF_1]].'
        assert len(received) == 3
        assert c.get(root).json() == before


@pytest.mark.merge
@pytest.mark.parametrize(('url', 'model', 'connection_type'), [
    ('https://api.minimax.cn/v1', 'MiniMax-H3-Image-Highspeed', 'api'),
    ('http://127.0.0.1:12345/v1', 'MiniMaxAI/MiniMax-H3-Image', 'self_hosted'),
])
def test_h3_image_draft_selects_the_mode_guide_and_keeps_picture_order(tmp_path, url, model, connection_type):
    received = []

    def chat(request):
        payload = json.loads(request.content)
        received.append(payload)
        answer = 'Keep the scene in [[OD_REF_1]] and use the material of <Picture 2>.' if len(received) == 2 else 'A quiet room.'
        delta = {'choices': [{'delta': {'content': answer}, 'finish_reason': 'stop'}]}
        return httpx.Response(200, text=f'data: {json.dumps(delta)}\n\ndata: [DONE]\n\n')

    local = LocalProjects(tmp_path)
    configs = ModelConfigs(tmp_path)
    configs.save('agent', 'http://127.0.0.1:12345/v1', 'vision', '', auth_mode='none',
                 input_modalities=['text', 'image'])
    image = configs.save('image', url, model, 'test-key', connection_type=connection_type, protocol='openai')
    project, node, spec = map(str, (uuid4() for _ in range(3)))
    root = f'/api/creation/projects/{project}'
    app = create_app(local, chat_provider=ChatCompletions(httpx.MockTransport(chat)))
    with TestClient(app, headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as client:
        def command(kind, payload):
            response = client.post(root + '/commands', json=dict(type=kind, projectId=project,
                                   commandId=str(uuid4()), payload=payload))
            assert response.status_code == 200 and response.json()['status'] == 'applied', response.text

        command('project.create', {'name': 'H3 Image prompt optimization'})
        assert client.post(root + '/open').status_code == 200
        command('creation.batch', {'operations': [
            {'type': 'generationSpec.create', 'payload': {'spec': {'id': spec, 'projectId': project,
             'kind': 'image', 'purpose': 'generation', 'modelConfigId': image['id'],
             'parameters': {'aspectRatio': '3:2'}}}},
            {'type': 'canvas.show', 'payload': {'item': {'id': node, 'projectId': project, 'kind': 'image',
             'position': {'x': 0, 'y': 0}, 'binding': {'role': 'generation',
             'objectRef': {'objectType': 'generation_spec', 'id': spec}}}}},
        ]})
        endpoint = root + f'/items/{node}/optimize-prompt'
        response = client.post(endpoint, json={'prompt': 'A quiet room'})
        assert response.status_code == 200 and response.json()['skill'] == H3_IMAGE_PROMPT_SKILL
        assert h3_image_prompt_guidance(editing=False) in received[0]['messages'][0]['content']
        assert '# Reference-image editing' not in received[0]['messages'][0]['content']
        assert '"aspectRatio": "3:2"' in received[0]['messages'][1]['content']

        for name, color in (('material.png', 'red'), ('base.png', 'blue')):
            with BytesIO() as buf:
                Image.new('RGB', (192, 128), color).save(buf, format='PNG')
                upload = str(uuid4())
                assert client.put(root + f'/uploads/{upload}', content=buf.getvalue(),
                                  headers={'X-Asset-Name': name}).status_code == 200
            command('asset.import', {'uploadHandle': upload, 'name': name, 'expectedKind': 'image'})
        assets = {asset['name']: asset for asset in client.get(root).json()['assets']}
        ids = {}
        operations = []
        for index, name in enumerate(('material.png', 'base.png')):
            asset = assets[name]
            ids[name] = str(uuid4())
            operations.append({'type': 'reference.add', 'payload': {'reference': {
                'id': ids[name], 'projectId': project, 'targetSpecId': spec, 'binding': 'pinned', 'order': index,
                'source': {k: asset[k] for k in ('kind', 'revision', 'fingerprint')} | {'assetId': asset['id']}}}})
        command('creation.batch', {'operations': operations})
        before = client.get(root).json()
        response = client.post(endpoint, json={'prompt': 'Edit [[OD_REF_1]]', 'inlineReferences': [ids['base.png']]})
        assert response.status_code == 200, response.text
        assert response.json()['skill'] == H3_IMAGE_PROMPT_SKILL
        assert response.json()['prompt'].count('[[OD_REF_1]]') == 1
        messages = received[-1]['messages']
        assert h3_image_prompt_guidance(editing=True) in messages[0]['content']
        assert '# Text-to-image\n' not in messages[0]['content']
        parts = messages[1]['content']
        assert [(json.loads(parts[i]['text'])['reference'], json.loads(parts[i]['text'])['picture'])
                for i in (1, 3)] == [('base.png', '<Picture 1>'), ('material.png', '<Picture 2>')]
        assert json.loads(parts[1]['text'])['inlineMarkers'] == '[[OD_REF_1]]'
        assert all(parts[i]['type'] == 'image_url' for i in (2, 4))
        assert client.get(root).json() == before


@pytest.mark.merge
def test_prompt_preview_disconnect_closes_model_stream(tmp_path, monkeypatch):
    from opendirector.application.prompt_optimization import PromptOptimization

    async def run():
        entered, closed = asyncio.Event(), asyncio.Event()

        async def prepare_reply(self, *_):
            entered.set()
            try:
                await asyncio.Event().wait()
            finally:
                closed.set()

        monkeypatch.setattr(PromptOptimization, 'rewrite', prepare_reply)
        app = create_app(LocalProjects(tmp_path))
        path = f'/api/creation/projects/{uuid4()}/items/{uuid4()}/optimize-prompt'
        body = {'type': 'http.request', 'body': b'{"prompt":"A shot"}', 'more_body': False}

        async def receive():
            if body:
                request = dict(body)
                body.clear()
                return request
            await entered.wait()
            return {'type': 'http.disconnect'}

        async def send(_):
            pass

        scope = dict(type='http', asgi={'version': '3.0'}, http_version='1.1', method='POST',
                     scheme='http', path=path, raw_path=path.encode(), query_string=b'',
                     server=('testserver', 80), client=('127.0.0.1', 12345),
                     headers=[(b'host', b'testserver'), (b'content-type', b'application/json'),
                              (b'x-opendirector-request', b'1'),
                              (b'x-opendirector-session', str(uuid4()).encode())])
        async with app.router.lifespan_context(app):
            await asyncio.wait_for(app(scope, receive, send), 2)
        assert entered.is_set() and closed.is_set()

    asyncio.run(run())


@pytest.mark.merge
@pytest.mark.parametrize(('runtime', 'package_entry'), [
    ('codex', 'node_modules/@openai/codex/bin/codex.js'),
    ('claude', 'node_modules/@anthropic-ai/claude-code/bin/claude.exe'),
])
def test_windows_prompt_cli_uses_existing_package_entry(tmp_path, monkeypatch, runtime, package_entry):
    monkeypatch.setattr(prompt_rewrite, 'os', SimpleNamespace(name='nt'))
    launcher = tmp_path / f'{runtime}.cmd'
    launcher.touch()
    entry = tmp_path / package_entry
    node = tmp_path / 'node.exe'
    node.touch()
    monkeypatch.setattr(prompt_rewrite.shutil, 'which', lambda _: str(node))
    monkeypatch.setattr(prompt_rewrite.native, 'executable', {runtime: str(launcher)}.__getitem__)

    with pytest.raises(ProjectError):
        prompt_rewrite.cli_args(runtime)
    entry.parent.mkdir(parents=True)
    entry.touch()
    expected = [str(node), str(entry)] if runtime == 'codex' else [str(entry)]
    assert prompt_rewrite.cli_args(runtime) == expected
    monkeypatch.setattr(prompt_rewrite.native, 'executable', {runtime: launcher.name}.__getitem__)
    with pytest.raises(ProjectError):
        prompt_rewrite.cli_args(runtime)


@pytest.mark.merge
def test_seedance_video_draft_uses_the_seedance_skill(tmp_path):
    received = []

    def model(request):
        received.append(json.loads(request.content))
        delta = {'choices': [{'delta': {'content': 'A five second product shot.'}, 'finish_reason': 'stop'}]}
        return httpx.Response(200, text=f'data: {json.dumps(delta)}\n\ndata: [DONE]\n\n')

    local = LocalProjects(tmp_path)
    configs = ModelConfigs(tmp_path)
    configs.save('agent', 'http://127.0.0.1:12345/v1', 'text-only', '', auth_mode='none')
    video = configs.save('video', 'https://ark.cn-beijing.volces.com/api/plan/v3',
                         'doubao-seedance-2.0', 'key')
    project, node_id, spec_id = map(str, (uuid4() for _ in range(3)))
    root = f'/api/creation/projects/{project}'
    app = create_app(local, chat_provider=ChatCompletions(httpx.MockTransport(model)))
    with TestClient(app, headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as c:
        def command(kind, payload):
            response = c.post(root + '/commands', json=dict(type=kind, projectId=project,
                              commandId=str(uuid4()), payload=payload))
            assert response.status_code == 200 and response.json()['status'] == 'applied', response.text

        command('project.create', {'name': 'Seedance prompt optimization'})
        assert c.post(root + '/open').status_code == 200
        command('creation.batch', {'operations': [
            {'type': 'generationSpec.create', 'payload': {'spec': {'id': spec_id, 'projectId': project,
             'kind': 'video', 'modelConfigId': video['id'], 'purpose': 'generation',
             'parameters': {'videoMode': 'reference', 'durationSeconds': 5,
                            'aspectRatio': '16:9', 'resolution': '720P'}}}},
            {'type': 'canvas.show', 'payload': {'item': {'id': node_id, 'projectId': project, 'kind': 'video',
             'position': {'x': 0, 'y': 0}, 'binding': {'role': 'generation',
             'objectRef': {'objectType': 'generation_spec', 'id': spec_id}}}}},
        ]})
        response = c.post(root + f'/items/{node_id}/optimize-prompt', json={'prompt': '一只猫在公园里玩球'})
        assert response.status_code == 200, response.text
        assert response.json()['skill'] == 'seedance-prompt-optimization'
        system = received[0]['messages'][0]['content']
        seedance = (builtin_skills() / 'seedance-prompt-optimization' / 'SKILL.md').read_text(encoding='utf-8')
        assert seedance in system
        h3 = (builtin_skills() / SKILLS['vllm-omni-h3'] / 'SKILL.md').read_text(encoding='utf-8')
        assert h3 not in system


@pytest.mark.merge
@pytest.mark.skipif(not shutil.which('ffmpeg') or not shutil.which('ffprobe'), reason='Requires FFmpeg')
def test_video_and_audio_delivery_follows_selected_chat_model_inputs(tmp_path):
    received = []

    def model(request):
        received.append(json.loads(request.content))
        delta = {'choices': [{'delta': {'content': 'Keep this framing.'}, 'finish_reason': 'stop'}]}
        return httpx.Response(200, text=f'data: {json.dumps(delta)}\n\ndata: [DONE]\n\n')

    wav = tmp_path / 'audio-reference.wav'
    with wave.open(str(wav), 'wb') as audio:
        audio.setparams((1, 2, 16000, 0, 'NONE', 'not compressed'))
        audio.writeframes(b'\x00\x00' * 16000)
    fixture = Path(__file__).resolve().parents[2] / 'fixtures' / 'timeline-text' / 'visual-a.mp4'
    clip = tmp_path / 'video-reference.mp4'
    clip.write_bytes(subprocess.check_output([
        'ffmpeg', '-v', 'error', '-i', str(fixture), '-i', str(wav), '-map', '0:v:0',
        '-map', '1:a:0', '-c:v', 'copy', '-c:a', 'aac',
        '-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4', 'pipe:1',
    ]))

    local = LocalProjects(tmp_path)
    configs = ModelConfigs(tmp_path)
    models = {name: configs.save('agent', 'http://127.0.0.1:12345/v1', name, '', auth_mode='none',
                                 input_modalities=['text', *inputs])
              for name, inputs in [('frames-only', ['image']), ('video-only', ['video']),
                                   ('full-media', ['video', 'audio'])]}
    project, node, spec = map(str, (uuid4() for _ in range(3)))
    endpoint = f'/api/creation/projects/{project}'
    app = create_app(local, chat_provider=ChatCompletions(httpx.MockTransport(model)))
    with TestClient(app, headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as c:
        def command(kind, payload):
            response = c.post(endpoint + '/commands', json={'type': kind, 'projectId': project,
                              'commandId': str(uuid4()), 'payload': payload})
            assert response.status_code == 200 and response.json()['status'] == 'applied', response.text

        command('project.create', {'name': 'Media input'})
        assert c.post(endpoint + '/open').status_code == 200
        for file, kind in [(clip, 'video'), (wav, 'audio')]:
            upload = str(uuid4())
            response = c.put(endpoint + '/uploads/' + upload, content=file.read_bytes(),
                             headers={'X-Asset-Name': file.name})
            assert response.status_code == 200, response.text
            command('asset.import', {'uploadHandle': upload, 'name': file.name, 'expectedKind': kind})
        assets = c.get(endpoint).json()['assets']
        command('creation.batch', {'operations': [
            {'type': 'generationSpec.create', 'payload': {'spec': {'id': spec, 'projectId': project,
             'kind': 'video', 'parameters': {}}}},
            {'type': 'canvas.show', 'payload': {'item': {'id': node, 'projectId': project, 'kind': 'video',
             'position': {'x': 0, 'y': 0}, 'binding': {'role': 'generation',
             'objectRef': {'objectType': 'generation_spec', 'id': spec}}}}},
            *({'type': 'reference.add', 'payload': {'reference': {'id': str(uuid4()), 'projectId': project,
               'targetSpecId': spec, 'binding': 'pinned', 'order': order,
               'source': {'assetId': asset['id'], **{k: asset[k] for k in ('kind', 'revision', 'fingerprint')}}}}}
              for order, asset in enumerate(assets)),
        ]})

        def optimize(preferred=None, *, audio_omitted):
            draft = {'prompt': 'Continue the shot.'}
            if preferred:
                draft['preferredModelId'] = models[preferred]['id']
            response = c.post(endpoint + f'/items/{node}/optimize-prompt', json=draft)
            assert response.status_code == 200, response.text
            assert response.json()['audioOmitted'] is audio_omitted
            return received[-1]['messages'][1]['content']

        parts = optimize(audio_omitted=False)
        assert received[-1]['model'] == 'full-media'
        assert sorted(p['type'] for p in parts if p['type'] != 'text') == ['input_audio', 'video_url']
        video_url = next(p['video_url']['url'] for p in parts if p['type'] == 'video_url')
        assert base64.b64decode(video_url.split(',', 1)[1]) == clip.read_bytes()
        audio = next(p['input_audio'] for p in parts if p['type'] == 'input_audio')
        assert audio['format'] == 'wav' and base64.b64decode(audio['data']) == wav.read_bytes()

        parts = optimize('video-only', audio_omitted=True)
        assert [p['type'] for p in parts if p['type'] != 'text'] == ['video_url']
        assert wav.name not in json.dumps(parts)
        muted = tmp_path / 'muted.mp4'
        muted.write_bytes(base64.b64decode(next(p['video_url']['url'] for p in parts if p['type'] == 'video_url').split(',', 1)[1]))

        def streams(file):
            value = subprocess.check_output(['ffprobe', '-v', 'error', '-of', 'json', '-count_frames',
                                             '-show_entries', 'stream=codec_type,duration,nb_read_frames', str(file)])
            return json.loads(value)['streams']

        assert [value['codec_type'] for value in streams(clip)] == ['video', 'audio']
        assert streams(muted) == streams(clip)[:1]

        parts = optimize('frames-only', audio_omitted=True)
        assert [p['type'] for p in parts if p['type'] != 'text'] == ['image_url'] * 3
        assert wav.name not in json.dumps(parts)

@pytest.mark.anyio
async def test_prompt_optimization_preserves_reasoning_effort_rejection(monkeypatch):
    from opendirector.application.prompt_optimization import PromptOptimization
    from opendirector.domain.generation import GenerationError, GenerationFailure
    from opendirector_api.localization import localized_error_for_language

    optimization = PromptOptimization(None, None, ChatCompletions())

    def prepare(*_args, **_kwargs):
        return ({'url': 'https://gateway.example.com/v1', 'modelId': 'fixture'},
                [{'role': 'user', 'content': 'Edit text.'}], None, False)

    async def reply(*_args, **_kwargs):
        raise GenerationError(GenerationFailure(
            category='input', stage='submit',
            message='模型网关不支持或拒绝了推理强度参数（reasoning_effort）。',
            suggestion='请在模型设置中把思考强度改为自动，或更换支持该参数的模型网关。',
            providerCode='chat_reasoning_effort_rejected', httpStatus=400,
        ))

    monkeypatch.setattr(optimization, '_prepare', prepare)
    monkeypatch.setattr(optimization, '_configured_reply', reply)
    with pytest.raises(ProjectError) as caught:
        await optimization.rewrite(uuid4(), uuid4(), 'Edit text.', [], model_id='fixture')
    assert caught.value.code == 'chat_reasoning_effort_rejected'
    chinese = str(caught.value)
    assert '推理强度' in chinese and '原提示词已保留' in chinese
    assert '文本模型优化失败' not in chinese
    english = localized_error_for_language(
        'en-US', chinese=chinese, status=caught.value.status, code=caught.value.code)
    assert 'reasoning effort' in english.lower()
    assert 'original prompt was kept' in english.lower()
    assert 'text model could not optimize' not in english.lower()
