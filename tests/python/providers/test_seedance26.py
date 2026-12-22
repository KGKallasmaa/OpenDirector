"""Project and provider integration with simulated Ark HTTP and real media."""
import asyncio
from io import BytesIO
import json
import subprocess
from uuid import uuid4

import httpx
from PIL import Image
import pytest

from generation_helpers import command, new_project, settled
from opendirector.agent.tools import AgentTools
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.domain.input_rules import input_rules
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.providers import GenerationProviders

pytestmark = pytest.mark.cpu
URL = 'https://ark.cn-beijing.volces.com/api/v3'
MODEL = 'doubao-seedance-2-6-261215'


def test_ark_profile_is_scoped():
    config = dict(kind='video', url=URL, modelId=MODEL, protocol='volcengine')
    rules = input_rules(config)
    assert rules['profile'] == 'seedance-2.6'
    assert (rules['maxImages'], rules['maxVideos'], rules['maxAudios']) == (30, 10, 10)
    assert rules['outputResolutions'] == ['720P', '1080P', '4K']
    assert all(item['durations'] == list(range(4, 31)) for item in rules['videoCapabilities']['outputs'])
    for change in [dict(url='https://example.com/api/v3'), dict(modelId=MODEL + '-flash')]:
        assert input_rules({**config, **change})['profile'] != 'seedance-2.6'


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.mark.requires_ffmpeg
@pytest.mark.anyio
@pytest.mark.parametrize('intent', ['edit', 'extend', 'missing', 'text', 'frames', 'reference'])
async def test_ark_generation(tmp_path, intent):
    project = new_project(tmp_path)
    store, pid, session = project
    configs = ModelConfigs(tmp_path)
    config = configs.save('video', URL, MODEL, 'fixture-key', protocol='volcengine')
    runner = CreationGeneration(store, configs)
    path = tmp_path / 'clip.mov'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=blue:s=960x540:r=24',
                    '-t', '4', '-pix_fmt', 'yuv420p', str(path)], check=True)
    clip = path.read_bytes()
    frame = BytesIO()
    Image.new('RGB', (512, 512), 'red').save(frame, 'JPEG')
    requests = []

    def handle(request):
        if request.method == 'POST':
            assert str(request.url) == URL + '/contents/generations/tasks'
            requests.append(json.loads(request.content))
            return httpx.Response(200, json={'id': 'ark-id'})
        if request.url.host == '93.184.216.34':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=clip if request.url.path == '/video' else frame.getvalue())
        return httpx.Response(200, json={'status': 'succeeded', 'content': {
            'video_url': 'https://93.184.216.34/video', 'last_frame_url': 'https://93.184.216.34/frame'}})

    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), poll_interval=0)
    roles = {'text': [], 'frames': ['first_frame', 'last_frame'], 'missing': [],
             'reference': ['reference_audio']}.get(intent, ['reference_video'])
    task_type = {'missing': 'edit', 'text': 'auto', 'frames': 'auto'}.get(intent, intent)
    options = dict(taskType=task_type, webSearch=True, priority=3,
                   arkMedia=[dict(role=role, uri=f'asset://asset-{i}') for i, role in enumerate(roles)])
    params = dict(videoMode='first_frame' if intent in ('text', 'frames') else 'reference',
                  durationSeconds=4, aspectRatio='16:9', resolution='720P', generateAudio=False,
                  outputFormat='mov', returnLastFrame=True, seedance=options)
    request = command(project, config, parameters=params)
    args = request.model_dump(mode='json', include={'type', 'payload', 'expectedVersions'})
    try:
        if intent == 'text':
            receipt = await runner.execute(request, session=session)
            assert receipt.status == 'accepted', receipt
        else:
            tools = AgentTools(store, runner, configs)
            receipt = await tools.execute(pid, uuid4(), session, 'cli:' + str(uuid4()), 'execute_command', args, [], None)
            assert receipt['status'] == ('rejected' if intent == 'missing' else 'accepted'), receipt
        await settled(runner)
    finally:
        await runner.close()
    after = store.snapshot(pid)
    if intent == 'missing':
        assert not after.jobs and not requests
        return
    job, = after.jobs
    assert job.status == 'succeeded', job.errorDetails
    assert [(v.role, v.asset.kind) for v in after.results] == [('primary', 'video'), ('last_frame', 'image')]
    for version, expected in zip(after.results, [clip, frame.getvalue()]):
        stream, asset = runner.assets.open_media(pid, version.asset.assetId)
        with stream:
            assert stream.read() == expected
    payload, = requests
    assert payload['model'] == MODEL and payload['output_format'] == 'mov'
    assert payload['resolution'] == '720p' and not payload['generate_audio']
    assert payload['priority'] == 3 and payload['return_last_frame']
    assert payload['tools'] == [{'type': 'web_search'}]
    assert payload['duration'] == (-1 if intent == 'edit' else 4)
    assert payload['ratio'] == ('adaptive' if intent in ('edit', 'extend', 'frames') else '16:9')
    assert payload.get('omni_reference_task_type', 'auto') == task_type
    assert [part['role'] for part in payload['content'][1:]] == roles


@pytest.mark.parametrize('state', ['queued', 'running', 'succeeded', 'cancelled'])
def test_cancel_only_queued_tasks(state):
    from opendirector.integrations.volcengine import VolcengineGeneration
    from opendirector.domain.projects import ProjectError
    methods = []

    def handle(request):
        methods.append(request.method)
        if request.method == 'DELETE':
            return httpx.Response(204)
        return httpx.Response(200, json={'status': state if len(methods) == 1 else 'cancelled'})

    config = dict(kind='video', url=URL, modelId=MODEL, protocol='volcengine', apiKey='test')
    adapter = VolcengineGeneration(None, httpx.MockTransport(handle))
    if state in ('running', 'succeeded'):
        with pytest.raises(ProjectError):
            asyncio.run(adapter.cancel(config, 'source'))
    else:
        assert asyncio.run(adapter.cancel(config, 'source')) == 'confirmed'
    assert methods == (['GET', 'DELETE', 'GET'] if state == 'queued' else ['GET'])


@pytest.mark.anyio
@pytest.mark.parametrize('accepted', [False, True])
async def test_local_video_staged_once_and_removed_after_request(accepted):
    import hashlib
    from opendirector.integrations.volcengine import VolcengineGeneration
    from opendirector.domain.generation import GenerationError

    class Media:
        def asset(self, project_id, asset_id):
            return b'fixture', dict(id=asset_id, name='clip.mp4', kind='video', type='video/mp4',
                durationMs=4000, width=1280, height=720, frameRate=24,
                fingerprint='sha256:' + hashlib.sha256(b'fixture').hexdigest())

    objects, submitted = [], []
    config = dict(kind='video', modelId=MODEL, url=URL, protocol='volcengine', apiKey='fixture-key',
                  storage=dict(accessKey='fixture', secretKey='fixture', bucket='unit-test', region='cn-beijing'))
    task = dict(id=str(uuid4()), projectId=str(uuid4()), kind='video', videoMode='reference',
                prompt='Follow the motion', referenceIds=[str(uuid4())], parameters={'duration': 4})

    def handle(request):
        if request.url.host == 'unit-test.tos-cn-beijing.volces.com':
            objects.append((request.method, request.url.path))
            assert 'fixture-key' not in str(request.headers)
            return httpx.Response(200)
        if request.method == 'POST':
            ref = json.loads(request.content)['content'][1]
            assert ref['role'] == 'reference_video'
            url = httpx.URL(ref['video_url']['url'])
            assert url.path == objects[0][1] and url.params['X-Tos-Signature']
            return httpx.Response(200, json={'id': 'mock'}) if accepted else httpx.Response(400, json={})
        if request.url.host == '93.184.216.34':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=b'video')
        return httpx.Response(200, json={'status': 'succeeded', 'content': {'video_url': 'https://93.184.216.34/out'}})

    async def record(value):
        submitted.append(value)

    adapter = VolcengineGeneration(Media(), httpx.MockTransport(handle), poll_interval=0)
    if accepted:
        assert await adapter.generate(config, task, record) == ('mp4', b'video')
        assert submitted == ['mock']
    else:
        with pytest.raises(GenerationError):
            await adapter.generate(config, task, record)
        assert not submitted
    assert objects == [('PUT', objects[0][1]), ('DELETE', objects[0][1])]


@pytest.mark.anyio
async def test_cancellation_waits_for_upload_before_cleanup():
    from contextlib import AsyncExitStack
    import threading
    from opendirector.integrations.volcengine import VolcengineGeneration

    started, release = threading.Event(), threading.Event()
    events = []

    def handle(request):
        if request.method == 'PUT':
            started.set()
            assert release.wait(5)
        events.append(request.method)
        return httpx.Response(200)

    adapter = VolcengineGeneration(None, httpx.MockTransport(handle))
    config = dict(storage=dict(accessKey='fixture', secretKey='fixture', bucket='unit-test', region='cn-beijing'))

    async def stage():
        async with AsyncExitStack() as cleanup:
            await adapter._publish_media(config, 'mock', b'fixture', 'mp4', 'video/mp4', cleanup=cleanup)

    worker = asyncio.create_task(stage())
    try:
        assert await asyncio.to_thread(started.wait, 5)
        worker.cancel()
        await asyncio.sleep(0)
        assert not events and not worker.done()
    finally:
        release.set()
    with pytest.raises(asyncio.CancelledError):
        await worker
    assert events == ['PUT', 'DELETE']
