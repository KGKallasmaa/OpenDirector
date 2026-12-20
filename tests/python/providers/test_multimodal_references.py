from test_creation_canvas_service import make_project_case
import asyncio
import base64
import io
import json
import shutil
import subprocess
import wave
from copy import deepcopy
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from generation_helpers import new_project
from opendirector.application.creation.creation_canvas import resolved_inputs
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.generation import GenerationError
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.references import project_content
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.generation_errors import provider_failure
from opendirector.integrations.minimax_video import MinimaxVideoGeneration
from opendirector.integrations.providers import GenerationProviders
from opendirector.integrations.reference_inputs import generation_references, reference_content, request_size
from opendirector.integrations.volcengine import VolcengineGeneration
from opendirector_api.main import create_app
from PIL import Image
from test_creation_canvas_service import project, send, ver

pytestmark = pytest.mark.cpu


# Multimodal references

# Four configured adapters: real payloads, reference identity and recovery.


BASE = 'https://ark.cn-beijing.volces.com/api/plan/v3'


def config(kind='video'):
    return {'kind': kind, 'modelId': {'video': 'doubao-seedance-2.0', 'image': 'doubao-seedream-5.0-pro', 'agent': 'deepseek-flash'}[kind],
            'url': 'https://api.deepseek.com' if kind == 'agent' else BASE, 'apiKey': 'private'}


def make_media_case(tmp_path):
    projects, pid, session = new_project(tmp_path, '四类参考')
    store = CreationGeneration(projects, ModelConfigs(tmp_path)).store
    canvas = CreationToolAssets(projects); owner = str(pid)
    def add(name, data):
        return canvas.import_file(owner, str(uuid4()), name, data, session)
    buf = io.BytesIO(); Image.new('RGB', (640, 640), 'teal').save(buf, 'PNG')
    image = add('场景.png', buf.getvalue())
    buf = io.BytesIO()
    with wave.open(buf, 'wb') as wav:
        wav.setparams((1, 2, 24000, 0, 'NONE', 'not compressed')); wav.writeframes(b'\0\0' * 72000)
    audio = add('节奏.wav', buf.getvalue())
    text = add('说明.md', '保留几何构图'.encode())
    return store, owner, session, canvas, image, audio, text


@pytest.fixture
def media(tmp_path):
    return make_media_case(tmp_path)


def task(owner, refs=(), **changes):
    return {'kind': 'video', 'projectId': owner, 'prompt': '按参考创作', 'referenceIds': [a['id'] for a in refs],
            'videoMode': 'reference', 'parameters': {'duration': 5, 'ratio': '16:9', 'generate_audio': True}, **changes}


def test_profiles_bind_both_endpoint_and_exact_model():
    assert input_rules(config('image'))['maxImages'] == 10
    assert input_rules(config())['maxAudios'] == 3
    assert input_rules({**config(), 'url': 'https://other.test/api/plan/v3'})['videoModes'] == ['first_frame']
    assert input_rules({**config(), 'modelId': 'my-seedance-2.0-lookalike'})['videoModes'] == ['first_frame']


def test_reference_mapping_deduplicates_without_losing_inline_positions(media):
    store, owner, _, _, image, audio, text = media
    content = [{'type': 'text', 'text': '先按'}, {'type': 'reference', 'assetId': audio['id'], 'name': audio['name']},
        {'type': 'text', 'text': '的节奏，再用'}, {'type': 'reference', 'assetId': image['id'], 'name': image['name']},
        {'type': 'text', 'text': '\n以及'}, {'type': 'reference', 'assetId': audio['id'], 'name': audio['name']}]
    prompt, ids = project_content(content)
    prepared = generation_references(store, task(owner, prompt=prompt, promptContent=content, referenceIds=ids), config())
    assert prompt in prepared['prompt'] and prompt.count('参考1') == 2
    assert len(prepared['images']) == len(prepared['audios']) == 1
    assert [(entry['kind'], entry['role'], entry['number']) for entry in prepared['manifest']] == [('audio', 'reference_audio', 1), ('image', 'reference_image', 1)]
    assert base64.b64decode(prepared['audios'][0].split(',')[1]) == store.asset(owner, audio['id'])[0]


def test_chat_audio_and_video_only_send_metadata_and_never_encode_bytes(media, monkeypatch):
    store, owner, _, _, image, audio, text = media
    original = store.asset
    video = {'id': str(uuid4()), 'name': '未知内容.mp4', 'type': 'video/mp4', 'kind': 'video', 'fingerprint': 'fixture', 'durationMs': 5000}
    monkeypatch.setattr(store, 'asset', lambda o, i: (b'private-video-bytes', video) if i == video['id'] else original(o, i))
    manifest = []
    blocks = reference_content(store, owner, {'text': '使用素材制作', 'assets': [audio, video, text, image]}, manifest=manifest)
    serialized = json.dumps(blocks, ensure_ascii=False)
    assert 'private-video-bytes' not in serialized and 'data:audio' not in serialized and 'video_url' not in serialized
    assert '未提供音画内容' in serialized and video['id'] in serialized and '5000' in serialized
    assert [entry['transmission'] for entry in manifest] == ['metadata', 'metadata', 'content', 'content']
    assert sum(block['type'] == 'image_url' for block in blocks) == 1


def test_generation_limits_modes_and_audio_combinations_preserve_inputs(media):
    store, owner, _, _, image, audio, text = media
    nine = [image] * 9
    # Different asset IDs are counted; repeated mentions are not.
    assert len(generation_references(store, task(owner, nine), config())['images']) == 1
    with pytest.raises(ProjectError, match='搭配'):
        generation_references(store, task(owner, [audio]), config())
    with pytest.raises(ProjectError, match='暂不支持'):
        generation_references(store, task(owner, [image, audio], videoMode='first_frame'), config())
    with pytest.raises(ProjectError, match='暂不支持'):
        generation_references(store, task(owner, [audio], kind='image'), config('image'))
    original = task(owner, [image, audio])
    saved = deepcopy(original)
    with pytest.raises(ProjectError, match='尚未接通素材参考模式'):
        generation_references(store, original, {**config(), 'url': 'https://other.test'})
    assert original == saved


def test_real_adapter_encodes_reference_roles_and_resume_never_reads_sources(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    media = make_media_case(tmp_path)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_real_adapter_encodes_reference_roles_and_resume_never_reads_sources(media, monkeypatch)
    tmp_path = tmp_path_factory.mktemp('case')
    media = make_media_case(tmp_path)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_ark_reference_video_and_authorized_image_reach_wire(media, monkeypatch)


def check_real_adapter_encodes_reference_roles_and_resume_never_reads_sources(media, monkeypatch):
    store, owner, _, _, image, audio, _ = media
    calls = []
    def handler(request):
        if request.method == 'POST':
            calls.append(json.loads(request.content)); return httpx.Response(200, json={'id': 'remote-existing'})
        if request.url.host == 'download.test':
            assert 'authorization' not in request.headers; return httpx.Response(200, content=b'output')
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://download.test/result'}})
    provider = VolcengineGeneration(store, httpx.MockTransport(handler), poll_interval=0)
    value = task(owner, [image, audio]); ids = []
    async def submitted(external): ids.append(external)
    assert asyncio.run(provider.generate(config(), value, submitted)) == ('mp4', b'output')
    assert ids == ['remote-existing']
    assert [(block['type'], block.get('role')) for block in calls[0]['content']] == [('text', None), ('image_url', 'reference_image'), ('audio_url', 'reference_audio')]
    assert 'video_url' not in json.dumps(calls[0])
    monkeypatch.setattr(store, 'asset', lambda *_: pytest.fail('Remote recovery must not reread references'))
    assert asyncio.run(provider.generate(config(), {**value, 'externalTaskId': ids[0]}, submitted)) == ('mp4', b'output')
    assert len(calls) == 1


def check_ark_reference_video_and_authorized_image_reach_wire(media, monkeypatch):
    store, owner, _, _, image, _, _ = media
    video_id = str(uuid4())
    video = {'id': video_id, 'name': 'reference.mp4', 'type': 'video/mp4',
             'kind': 'video', 'fingerprint': 'fixture', 'durationMs': 5000}
    local_asset = store.asset
    monkeypatch.setattr(store, 'asset', lambda project, key:
        (b'local-video', video) if str(key) == video_id else local_asset(project, key))
    captured = []

    def submit(request):
        captured.append(json.loads(request.content))
        return httpx.Response(400, json={'error': {'code': 'InputImageSensitiveContentDetected.PolicyViolation'}})

    provider = VolcengineGeneration(store, httpx.MockTransport(submit))
    payload = task(owner, [{'id': video_id}, image])
    payload['arkReferenceAssetIds'] = {str(image['id']): 'asset-image-authorized'}
    with pytest.raises(ProjectError) as missing:
        provider.prepare_inputs(owner, payload, config())
    assert missing.value.code == 'ark_video_reference_asset_required'
    assert not captured

    payload['arkReferenceAssetIds'] = {video_id: 'asset-video-authorized', str(image['id']): 'asset-image-authorized'}
    provider.prepare_inputs(owner, payload, config())
    with pytest.raises(ProjectError):
        asyncio.run(provider.generate(config(), payload, None))
    assert len(captured) == 1
    assert captured[0]['content'][1:] == [
        {'type': 'image_url', 'image_url': {'url': 'asset://asset-image-authorized'}, 'role': 'reference_image'},
        {'type': 'video_url', 'video_url': {'url': 'asset://asset-video-authorized'}, 'role': 'reference_video'},
    ]


def test_reference_error_classification_is_specific_and_redacted():
    error = provider_failure({'error': {'code': 'InvalidParameter', 'message': 'reference_audio cannot be the only reference input https://private.test/?token=secret'}}, stage='submit', http_status=400, secrets=('secret',))
    assert error.details.category == 'reference' and '图片' in error.details.message
    assert 'private.test' not in str(error) and 'secret' not in str(error)
    ordinary = provider_failure({'error': {'code': 'InvalidParameter', 'message': 'invalid duration'}}, stage='submit', http_status=400)
    assert ordinary.details.category == 'input'
    with pytest.raises(ProjectError, match='请求过大'):
        request_size({'image': 'x' * 50}, 10)


@pytest.fixture(scope='module')
def small_video(tmp_path_factory):
    if not shutil.which('ffmpeg'):
        pytest.skip('FFmpeg is required for media history')
    path = tmp_path_factory.mktemp('reference-output') / 'output.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=32x24:d=0.2', '-pix_fmt', 'yuv420p', str(path)], check=True)
    return path.read_bytes()


def test_audio_count_and_total_duration_are_checked_together(tmp_path_factory):
    for count, seconds in [(4, 3), (2, 8)]:
        tmp_path = tmp_path_factory.mktemp('case')
        media = make_media_case(tmp_path)
        store, owner, session, canvas, image, _, _ = media
        buf = io.BytesIO()
        with wave.open(buf, 'wb') as wav:
            wav.setparams((1, 2, 24000, 0, 'NONE', 'not compressed')); wav.writeframes(b'\0\0' * 24000 * seconds)
        audios = [canvas.import_file(owner, str(uuid4()), f'音频{i}.wav', buf.getvalue(), session) for i in range(count)]
        with pytest.raises(ProjectError, match='最多 3 段，总时长不超过 15 秒'):
            generation_references(store, task(owner, [image, *audios]), config())


# Minimax video

# Official H3 inputs, durable acceptance and protocol recovery.


@pytest.fixture
def anyio_backend():
    return 'asyncio'


def minimax_config():
    return dict(kind='video', modelId='MiniMax-H3', protocol='minimax_video_v2',
        url='https://api.minimax.cn/v2', apiKey='private', authMode='bearer', connectionType='api')


def test_official_profile_and_shared_connection_are_distinct_from_self_hosted(tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('video', minimax_config()['url'], 'MiniMax-H3', 'private', protocol='minimax_video_v2')
    assert saved['inputRules']['profile'] == 'minimax-h3-official'
    assert saved['inputRules']['frameRoles'] == ['first_frame', 'last_frame']
    assert saved['inputRules']['outputResolutions'] == ['768P', '2K']
    assert ModelConfigs(tmp_path).resolve(saved['id'], 'video')['protocol'] == 'minimax_video_v2'
    assert input_rules({**minimax_config(), 'protocol': 'vllm_omni'})['profile'] == 'vllm-omni-h3'
    assert isinstance(GenerationProviders(None)._profile_adapter(minimax_config()), MinimaxVideoGeneration)
    narrowed = configs.save('video', minimax_config()['url'], 'MiniMax-H3', 'private', protocol='minimax_video_v2',
        video_capabilities={'outputs': [{'resolution': '2K', 'durations': [5]}], 'defaultResolution': '2K', 'defaultDuration': 5})
    assert narrowed['inputRules']['outputResolutions'] == ['2K']
    with pytest.raises(ProjectError, match='输出规格无效'):
        configs.save('video', minimax_config()['url'], 'MiniMax-H3', 'private', protocol='minimax_video_v2', video_capabilities={})


def test_explicit_frame_slots_preserve_asset_bytes_and_allow_one_asset_in_both_slots(tmp_path_factory):
    for roles in [['first_frame'], ['last_frame'], ['first_frame', 'last_frame']]:
        tmp_path = tmp_path_factory.mktemp('case')
        media = make_media_case(tmp_path)
        store, owner, _, _, image, _, _ = media
        adapter = MinimaxVideoGeneration(store)
        value = task(owner, [image], videoMode='first_frame',
            referenceRoles=[dict(assetId=image['id'], role=role) for role in roles])
        prepared = adapter.prepare_inputs(owner, value, minimax_config())
        payload = adapter.payload(minimax_config(), value, prepared)
        assert [item['role'] for item in payload['content'][1:]] == roles
        assert payload['ratio'] == 'adaptive'
        assert all(item['image_url']['url'].startswith('data:image/png;base64,') for item in payload['content'][1:])


def test_reference_audio_alone_and_pre_submission_rejections(media):
    store, owner, _, _, image, audio, _ = media
    adapter = MinimaxVideoGeneration(store)
    prepared = adapter.prepare_inputs(owner, task(owner, [audio]), minimax_config())
    assert prepared['content'][1]['role'] == 'reference_audio'
    with pytest.raises(ProjectError, match='混用'):
        adapter.prepare_inputs(owner, task(owner, [image], referenceRoles=[dict(assetId=image['id'], role='last_frame')]), minimax_config())
    with pytest.raises(ProjectError, match='模式'):
        adapter.prepare_inputs(owner, task(owner, videoMode='continuation'), minimax_config())
    with pytest.raises(ProjectError, match='提示词'):
        adapter.prepare_inputs(owner, task(owner, prompt=' '), minimax_config())
    with pytest.raises(ProjectError, match='画幅'):
        adapter.payload(minimax_config(), task(owner, parameters={'ratio': 'adaptive'}), {'content': [{'type': 'text', 'text': 'test'}]})


@pytest.mark.anyio
async def test_protocol_poll_resume_and_cdn_download_never_forward_key():
    for resume in [False, True]:
        await check_protocol_poll_resume_and_cdn_download_never_forward_key(resume)


async def check_protocol_poll_resume_and_cdn_download_never_forward_key(resume):
    requests, accepted, ready = [], [], []
    async def submitted(identity):
        accepted.append(identity)
    async def result_ready(suffix, url):
        ready.append((suffix, url))
    def handle(request):
        requests.append(request)
        if request.method == 'POST':
            assert json.loads(request.content) == dict(model='MiniMax-H3', duration=5, resolution='768P', ratio='16:9', content=[dict(type='text', text='test')])
            return httpx.Response(200, json={'task_id': 'remote-1'})
        if request.url.host == 'cdn.example.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'video-bytes')
        return httpx.Response(200, json={'task': {'id': 'remote-1', 'status': 'succeeded', 'content': {'url': 'https://cdn.example.test/output.mp4'}}})
    adapter = MinimaxVideoGeneration(None, httpx.MockTransport(handle), poll_interval=0)
    value = task('project', prompt='test', externalTaskId='remote-1' if resume else None)
    assert await adapter.generate(minimax_config(), value, submitted, result_ready=result_ready) == ('mp4', b'video-bytes')
    assert accepted == ([] if resume else ['remote-1'])
    assert sum(request.method == 'POST' for request in requests) == (0 if resume else 1)
    assert ready == [('mp4', 'https://cdn.example.test/output.mp4')]
    assert all(request.headers.get('authorization') == 'Bearer private' for request in requests if request.url.host == 'api.minimax.cn')
    assert await adapter.resume_result(minimax_config(), 'mp4', ready[0][1]) == ('mp4', b'video-bytes')


@pytest.mark.anyio
async def test_submit_timeout_does_not_retry_and_terminal_status_is_retained():
    requests = []
    def timeout(request):
        requests.append(request)
        raise httpx.ReadTimeout('unknown acceptance', request=request)
    adapter = MinimaxVideoGeneration(None, httpx.MockTransport(timeout))
    async def submitted(identity):
        pytest.fail('no remote identity was received')
    with pytest.raises(GenerationError) as failure:
        await adapter.generate(minimax_config(), task('project'), submitted)
    assert failure.value.details.stage == 'submit'
    assert len(requests) == 1
    adapter.transport = httpx.MockTransport(lambda request: httpx.Response(200, json={'task': {'id': 'remote-1', 'status': 'cancelled'}}))
    with pytest.raises(GenerationError) as failure:
        await adapter.generate(minimax_config(), task('project', externalTaskId='remote-1'), submitted)
    assert failure.value.details.providerStatus == 'cancelled'
    with pytest.raises(ProjectError, match='可能继续'):
        await adapter.cancel(minimax_config(), 'remote-1')


@pytest.mark.anyio
async def test_poll_retries_transient_500_and_429_without_resubmitting():
    requests, accepted = [], []
    async def submitted(identity):
        accepted.append(identity)
    def handle(request):
        requests.append(request)
        if request.method == 'POST':
            return httpx.Response(200, json={'task_id': 'remote-449'})
        if request.url.host == 'cdn.example.test':
            return httpx.Response(200, content=b'video-bytes')
        polls = [r for r in requests if r.method == 'GET' and r.url.host == 'api.minimax.cn']
        if len(polls) == 1:
            return httpx.Response(500, json={'base_resp': {'status_code': 500, 'status_msg': 'transient'}})
        if len(polls) == 2:
            return httpx.Response(429, json={'base_resp': {'status_code': 1002, 'status_msg': 'rate limited'}})
        return httpx.Response(200, json={'task': {'id': 'remote-449', 'status': 'succeeded',
            'content': {'url': 'https://cdn.example.test/output.mp4'}}})
    adapter = MinimaxVideoGeneration(None, httpx.MockTransport(handle), poll_interval=0, retry_delays=(0, 0))
    assert await adapter.generate(minimax_config(), task('project', prompt='test'), submitted) == ('mp4', b'video-bytes')
    assert accepted == ['remote-449']
    assert sum(r.method == 'POST' for r in requests) == 1
    assert sum(r.method == 'GET' and r.url.host == 'api.minimax.cn' for r in requests) == 3


@pytest.mark.anyio
async def test_real_generation_acceptance_freezes_frame_roles_and_output_parameters(tmp_path_factory):
    for subject_role in [None, 'main']:
        for slot in ['first_frame', 'last_frame']:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            await check_real_generation_acceptance_freezes_frame_roles_and_output_parameters(project, slot, subject_role, tmp_path)


async def check_real_generation_acceptance_freezes_frame_roles_and_output_parameters(project, slot, subject_role, tmp_path):
    store, pid, session = project
    configs = ModelConfigs(store.local.repository)
    model = configs.save('video', minimax_config()['url'], 'MiniMax-H3', 'private', protocol='minimax_video_v2')
    runner = CreationGeneration(store, configs)
    # Import real bytes through the same asset service used by the UI and Agent.
    from io import BytesIO

    from PIL import Image
    image = BytesIO(); Image.new('RGB', (256, 256), 'blue').save(image, 'PNG')
    handle = uuid4()
    writer = runner.assets.uploads.begin(pid, handle, session, 'frame.png', expected_kind='image')
    writer.write(image.getvalue()); writer.finish()
    assert send(store, pid, 'asset.import', session=session, uploadHandle=handle, name='frame.png', expectedKind='image').status == 'applied'
    asset = store.snapshot(pid).assets[-1]
    spec_id, item_id = uuid4(), uuid4()
    receipt = send(store, pid, 'canvas.createGeneration', session=session,
        spec=dict(id=spec_id, projectId=pid, kind='video', purpose='generation', modelConfigId=model['id'], prompt='Animate',
            parameters=dict(videoMode='first_frame', durationSeconds=5, resolution='2K')),
        item=dict(id=item_id, projectId=pid, kind='video', binding=dict(role='generation', objectRef=dict(id=spec_id))),
        references=[dict(id=uuid4(), projectId=pid, targetSpecId=spec_id, binding='pinned', role=slot, subjectRole=subject_role,
            source=dict(assetId=asset.id, revision=asset.revision, fingerprint=asset.fingerprint, kind='image'))])
    assert receipt.status == 'applied', receipt
    snapshot = store.snapshot(pid)
    item, spec = snapshot.canvasItems[-1], snapshot.generationSpecs[-1]
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='generation.submit',
        expectedVersions=[ver('canvas_item', item), ver('generation_spec', spec)],
        payload=dict(specId=spec.id, expectedSpecRevision=spec.revision, originItemId=item.id)))
    receipt = runner.prepare(command, session=session)
    if subject_role is not None:
        assert receipt.status == 'rejected', receipt
        assert receipt.issues[0].code == 'reference_invalid'
        assert not store.snapshot(pid).jobs
        return
    assert receipt.status == 'accepted', receipt
    job = store.snapshot(pid).jobs[-1]
    assert job.inputSnapshot.references[0].role == slot
    assert job.inputSnapshot.references[0].transmission == 'content'
    assert job.execution.resolution == '2K'
    assert job.adapterParameters['duration'] == 5
    assert runner.task(job)['referenceRoles'] == [dict(assetId=str(asset.id), role=slot)]
    assert runner.prepare(command, session=session) == receipt
    import subprocess
    output = tmp_path / 'output.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=256x256:r=24',
        '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=24000', '-t', '5',
        '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(output)], check=True)
    video = output.read_bytes()
    requests = []
    def handle(request):
        requests.append(request)
        if request.method == 'POST':
            payload = json.loads(request.content)
            assert payload['content'][1]['role'] == slot
            assert payload['resolution'] == '2K' and payload['ratio'] == 'adaptive'
            return httpx.Response(200, json={'task_id': 'accepted-1'})
        if request.url.host == 'cdn.example.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=video)
        return httpx.Response(200, json={'task': {'id': 'accepted-1', 'status': 'succeeded',
            'content': {'url': 'https://cdn.example.test/output.mp4'}}})
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), poll_interval=0)
    try:
        assert await runner.execute(command, session=session) == receipt
        await asyncio.gather(*(worker.future for worker in list(runner.jobs.values())))
        current = store.snapshot(pid)
        assert current.jobs[-1].status == 'succeeded', current.jobs[-1]
        assert current.jobs[-1].externalTaskId == 'accepted-1'
        assert len(current.results) == 1 and current.results[0].jobId == job.id
        assert current.assets[-1].metadata.hasAudio
        assert sum(request.method == 'POST' for request in requests) == 1
    finally:
        await runner.close()


@pytest.mark.parametrize(('codec', 'seconds', 'error'), [('libx264', '2', None), ('mpeg4', '2', 'H.264/H.265'), ('libx264', '1', '2—15 秒')])
def test_real_video_reference_codec_validation(media, tmp_path, codec, seconds, error):
    import shutil
    import subprocess
    store, owner, session, assets, _, _, _ = media
    if not shutil.which('ffmpeg'):
        pytest.skip('requires ffmpeg')
    path = tmp_path / 'reference.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=256x256:r=24',
        '-t', seconds, '-c:v', codec, '-pix_fmt', 'yuv420p', str(path)], check=True)
    video = assets.import_file(owner, str(uuid4()), path.name, path.read_bytes(), session)
    adapter = MinimaxVideoGeneration(store)
    if error:
        with pytest.raises(ProjectError, match=error):
            adapter.prepare_inputs(owner, task(owner, [video]), minimax_config())
        return
    prepared = adapter.prepare_inputs(owner, task(owner, [video]), minimax_config())
    assert prepared['content'][1]['role'] == 'reference_video'
    assert prepared['content'][1]['video_url']['url'].startswith('data:video/mp4;base64,')


@pytest.mark.anyio
async def test_official_http_errors_keep_safe_type_and_request_identity():
    adapter = MinimaxVideoGeneration(None, httpx.MockTransport(lambda request: httpx.Response(402, json={
        'type': 'error', 'error': {'type': 'insufficient_balance_error', 'message': 'private provider diagnostic'}, 'request_id': 'req-123'})))
    async def submitted(identity):
        pytest.fail('rejected submission cannot have an accepted identity')
    with pytest.raises(GenerationError) as failure:
        await adapter.generate(minimax_config(), task('project'), submitted)
    assert failure.value.details.category == 'quota'
    assert failure.value.details.providerCode == 'insufficient_balance_error'
    assert failure.value.details.requestId == 'req-123'
    assert 'private provider diagnostic' not in str(failure.value)


def test_encoded_budget_is_checked_before_acceptance(media, monkeypatch):
    import opendirector.integrations.minimax_video as module
    store, owner, _, _, image, _, _ = media
    raw = store.asset(owner, image['id'])[0]
    rules = input_rules(minimax_config()) | {'requestBytes': 4096 + len(raw)}
    monkeypatch.setattr(module, 'input_rules', lambda _: rules)
    with pytest.raises(ProjectError, match='编码后的请求过大'):
        MinimaxVideoGeneration(store).prepare_inputs(owner, task(owner, [image]), minimax_config())


def test_official_variants_enforce_native_outputs():
    for model, resolutions, minimum in [
        ('MiniMax-H3', ['768P', '2K'], 4),
        ('MiniMax-H3-Highspeed', ['480P', '768P'], 4),
        ('MiniMax-H3-Lite', ['480P', '768P'], 4),
        ('MiniMax-H3-Max', ['480P', '768P'], 5),
    ]:
        configured = {**minimax_config(), 'modelId': model}
        adapter = MinimaxVideoGeneration(None)
        adapter.validate('video', configured)
        rules = input_rules(configured)
        assert rules['outputResolutions'] == resolutions
        assert rules['videoCapabilities']['outputs'][0]['durations'] == list(range(minimum, 16))
        prepared = {'content': [{'type': 'text', 'text': 'test'}]}
        for resolution in resolutions:
            result = adapter.payload(configured, {'parameters': {'resolution': resolution, 'duration': minimum}}, prepared)
            assert result['model'] == model
        invalid = '480P' if model == 'MiniMax-H3' else '2K'
        with pytest.raises(ProjectError, match='输出规格无效'):
            adapter.payload(configured, {'parameters': {'resolution': invalid}}, prepared)
        with pytest.raises(ProjectError, match='输出规格无效'):
            adapter.payload(configured, {'parameters': {'duration': minimum - 1}}, prepared)


@pytest.mark.anyio
async def test_moderation_failures_say_the_content_was_rejected_instead_of_a_generic_provider_error():
    for code, message in [(1026, '输入内容涉及敏感信息'), (1027, '生成内容涉及敏感信息')]:
        await check_moderation_failures_say_the_content_was_rejected_instead_of_a_generic_provider_error(code, message)


async def check_moderation_failures_say_the_content_was_rejected_instead_of_a_generic_provider_error(code, message):
    def handle(request):
        if request.method == 'POST':
            return httpx.Response(200, json={'task_id': 'task-1'})
        return httpx.Response(200, json={'task': {'id': 'task-1', 'status': 'failed',
            'error': {'code': code, 'message': 'private moderation detail'}}})
    accepted = []
    async def submitted(identity):
        accepted.append(identity)
    adapter = MinimaxVideoGeneration(None, httpx.MockTransport(handle), poll_interval=0)
    adapter.prepare_inputs = lambda *args: {'content': [{'type': 'text', 'text': 'test'}]}
    with pytest.raises(GenerationError) as failure:
        await adapter.generate(minimax_config(), task('project'), submitted)
    details = failure.value.details
    assert accepted == ['task-1']
    assert details.category == 'input' and details.stage == 'poll' and details.providerStatus == 'failed'
    assert details.providerCode == str(code) and message in details.message
    # Moderation is deterministic: the suggestion must not invite an unchanged retry.
    assert '相同输入重试仍会被拒绝' in details.suggestion
    assert 'private moderation detail' not in str(failure.value)
