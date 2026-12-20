"""HappyWan native HTTP mapping and project persistence with a provider double."""
import asyncio
from io import BytesIO
import threading
import time
import hashlib
import json
import socket
import subprocess
from uuid import uuid4

import httpx
from PIL import Image
import pytest

from generation_helpers import cancel, new_project, prepared, settled
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.generation_results import GenerationResults
from opendirector.domain.creation.assets import MediaMetadata
from opendirector.domain.creation.generation import ResolvedReference, VideoGenerationSpec, validate_generation
from opendirector.domain.creation.models import ModelConfigPublic
from opendirector.domain.input_rules import input_rules
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.generation import GenerationError
from opendirector.domain.providers.happywan import parameters, validate_intent
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.happywan_video import HappyWanVideoGeneration
from opendirector.integrations.providers import GenerationProviders

pytestmark = [pytest.mark.cpu, pytest.mark.requires_ffmpeg]
WORKSPACE = 'https://ws-fixture.cn-beijing.maas.aliyuncs.com/api/v1'
CDN = 'https://happywan-output.example'
UPLOAD = 'https://fixture.oss-cn-beijing.aliyuncs.com'
KEY = 'fixture-not-a-real-key'
TASK_ID = 'happywan-fixture-task'


@pytest.fixture
def anyio_backend():
    return 'asyncio'


def make_files_case(tmp_path):
    png, jpeg = BytesIO(), BytesIO()
    image = Image.new('RGB', (320, 240), 'navy')
    image.save(png, 'PNG')
    image.save(jpeg, 'JPEG')
    video, audio = tmp_path / 'sample.mp4', tmp_path / 'sample.wav'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=s=320x240:r=24',
                    '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '2.1', '-c:v', 'libx264',
                    '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(video)], check=True)
    subprocess.run(['ffmpeg', '-v', 'error', '-i', str(video), '-vn', str(audio)], check=True)
    return {'image': png.getvalue(), 'video': video.read_bytes(), 'audio': audio.read_bytes(), 'tail': jpeg.getvalue()}


@pytest.fixture
def files(tmp_path):
    return make_files_case(tmp_path)


def make_config_case():
    return dict(kind='video', modelId='happywan-prime', protocol='happywan_video', url=WORKSPACE,
                authMode='bearer', connectionType='api', apiKey=KEY)


@pytest.fixture
def config():
    return make_config_case()


class FixtureStore:
    def __init__(self, assets):
        self.assets = assets

    def asset(self, project_id, asset_id):
        kind, data = self.assets[asset_id]
        return data, dict(id=asset_id, name=asset_id, kind=kind, type={'image': 'image/png', 'audio': 'audio/wav', 'video': 'video/mp4'}[kind], fingerprint='sha256:' + hashlib.sha256(data).hexdigest())


class FixtureTransport:
    def __init__(self, files):
        self.files = files
        self.submissions = []
        self.uploads = []
        self.status = 'SUCCEEDED'
        self.polls = 0
        self.cancels = 0

    def __call__(self, request):
        path = request.url.path
        if str(request.url).startswith(UPLOAD):
            assert 'authorization' not in request.headers
            self.uploads.append(request)
            return httpx.Response(200)
        if path in {'/video.mp4', '/tail.jpg'}:
            assert request.headers['host'] == 'happywan-output.example'
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=self.files['video' if path.endswith('mp4') else 'tail'])
        assert request.headers['authorization'] == f'Bearer {KEY}'
        if path == '/api/v1/uploads':
            assert request.url.params['action'] == 'getPolicy'
            return httpx.Response(200, json={'data': {
                'upload_host': UPLOAD, 'upload_dir': 'dashscope-instant/fixture',
                'oss_access_key_id': 'fixture', 'signature': 'fixture', 'policy': 'fixture',
                'x_oss_object_acl': 'private', 'x_oss_forbid_overwrite': 'true',
            }})
        if path == '/api/v1/services/aigc/video-generation/video-synthesis':
            assert request.headers['x-dashscope-async'] == 'enable'
            if self.uploads:
                assert request.headers['x-dashscope-ossresourceresolve'] == 'enable'
            self.submissions.append(json.loads(request.content))
            return httpx.Response(200, json={'request_id': 'submit-fixture', 'output': {'task_id': TASK_ID, 'task_status': 'PENDING'}})
        if path == f'/api/v1/tasks/{TASK_ID}/cancel':
            self.cancels += 1
            return httpx.Response(200, json={'request_id': 'cancel-fixture'})
        assert path == f'/api/v1/tasks/{TASK_ID}'
        self.polls += 1
        return httpx.Response(200, json={'request_id': 'poll-fixture', 'output': {
            'task_id': TASK_ID, 'task_status': self.status, 'video_url': CDN + '/video.mp4', 'last_frame_url': CDN + '/tail.jpg',
        }})


@pytest.fixture(autouse=True)
def public_download_dns(monkeypatch):
    resolve = socket.getaddrinfo

    def getaddrinfo(host, port, *args, **kwargs):
        if host == 'happywan-output.example':
            return [(socket.AF_INET, socket.SOCK_STREAM, 6, '', ('93.184.216.34', port))]
        return resolve(host, port, *args, **kwargs)

    monkeypatch.setattr(socket, 'getaddrinfo', getaddrinfo)





class SequenceTransport(FixtureTransport):
    def __init__(self, files, states):
        super().__init__(files)
        self.states = list(states)
        self.downloads = 0

    def __call__(self, request):
        path = request.url.path
        if path == f'/api/v1/tasks/{TASK_ID}':
            assert request.headers['authorization'] == f'Bearer {KEY}'
            self.polls += 1
            state = self.states.pop(0) if self.states else 'SUCCEEDED'
            return httpx.Response(200, json={'request_id': 'poll-fixture', 'output': {
                'task_id': TASK_ID, 'task_status': state, 'video_url': CDN + '/video.mp4'}})
        if path == '/video.mp4':
            self.downloads += 1
        return super().__call__(request)


@pytest.mark.anyio
async def test_seventy_ordered_references_submit_and_recovery_does_not_resubmit(config, files):
    kinds = ['image', 'video', 'audio'] * 10 + ['image'] * 40
    assets = {str(index): (kind, files[kind]) for index, kind in enumerate(kinds)}
    provider_transport = FixtureTransport(files)
    provider = HappyWanVideoGeneration(FixtureStore(assets), httpx.MockTransport(provider_transport))
    task = dict(kind='video', projectId='fixture', referenceIds=list(assets), prompt='Animate the references',
                videoMode='reference', parameters=parameters(config, {'videoMode': 'reference', 'durationSeconds': 45}, watermark=False))
    seen = []

    async def submitted(identity, *, request_id=None):
        assert request_id == "submit-fixture"
        seen.append(identity)

    assert await provider.generate(config, task, submitted) == ('mp4', files['video'])
    submission, = provider_transport.submissions
    media = submission['input']['media']
    assert [item['type'] for item in media] == [f'reference_{kind}' for kind in kinds]
    assert len({item['url'] for item in media}) == len(provider_transport.uploads) == 70
    assert submission['parameters']['duration'] == 45
    assert seen == [TASK_ID]
    assert await provider.generate(config, {**task, 'externalTaskId': TASK_ID, 'referenceIds': ['missing']}, submitted) == ('mp4', files['video'])
    assert len(provider_transport.submissions) == 1
    assert seen == [TASK_ID]
    assets['71'] = ('audio', files['audio'])
    with pytest.raises(ProjectError, match='数量'):
        provider.prepare_inputs('fixture', {**task, 'referenceIds': list(assets)}, config)


@pytest.mark.anyio
async def test_only_last_frame_mixed_reference_rejection_and_remote_status(config, files):
    store = FixtureStore({'frame': ('image', files['image']), 'audio': ('audio', files['audio'])})
    fake = FixtureTransport(files)
    provider = HappyWanVideoGeneration(store, httpx.MockTransport(fake))
    task = dict(kind='video', projectId='fixture', referenceIds=['frame'], prompt='',
                videoMode='first_frame', referenceRoles=[{'assetId': 'frame', 'role': 'last_frame'}],
                parameters=parameters(config, {'videoMode': 'first_frame', 'autoDuration': True}, watermark=True))

    async def submitted(identity, *, request_id=None):
        assert identity == TASK_ID

    await provider.generate(config, task, submitted)
    assert fake.submissions[0]['input']['media'][0]['type'] == 'last_frame'
    assert fake.submissions[0]['parameters']['duration'] == -1
    assert 'prompt' not in fake.submissions[0]['input']
    with pytest.raises(ProjectError, match='互斥'):
        provider.prepare_inputs('fixture', {**task, 'referenceIds': ['frame', 'audio'],
            'referenceRoles': [*task['referenceRoles'], {'assetId': 'audio', 'role': 'reference'}]}, config)
    fake.status = 'UNKNOWN'
    with pytest.raises(GenerationError) as error:
        await provider.generate(config, {**task, 'externalTaskId': TASK_ID}, submitted)
    assert error.value.details.providerStatus == 'expired'
    assert error.value.details.requestId == 'poll-fixture'
    await provider.cancel(config, TASK_ID)
    assert fake.cancels == 1


@pytest.mark.anyio
async def test_video_and_requested_tail_are_persisted_as_separate_assets(tmp_path, config, files):
    project = new_project(tmp_path)
    projects, project_id, session = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(FixtureTransport(files)))
    asset = CreationToolAssets(projects).import_file(str(project_id), str(uuid4()), 'reference.png', files['image'], session)
    task, directory, credentials = prepared(runner, project, model, references=[asset['id']],
        parameters={'videoMode': 'reference', 'durationSeconds': 2, 'returnLastFrame': True})
    await runner._run(task, directory, credentials)
    snapshot = projects.snapshot(project_id)
    job, = snapshot.jobs
    assert job.status == 'succeeded', job.errorDetails
    assert job.externalTaskId == TASK_ID
    assert job.providerRequestId == "submit-fixture"
    assert [(version.role, version.asset.kind) for version in snapshot.results] == [('primary', 'video'), ('last_frame', 'image')]
    for version in snapshot.results:
        stream, media = runner.assets.open_media(project_id, version.asset.assetId)
        with stream:
            assert stream.read() == files['video' if media.kind == 'video' else 'tail']


@pytest.mark.anyio
async def test_expired_tail_refreshes_original_task_without_partial_publication(tmp_path_factory):
    for restart, suffix in [(True, 'mp4'), (False, 'mov')]:
        config = make_config_case()
        tmp_path = tmp_path_factory.mktemp('case')
        files = make_files_case(tmp_path)
        await check_expired_tail_refreshes_original_task_without_partial_publication(tmp_path, config, files, restart, suffix)


async def check_expired_tail_refreshes_original_task_without_partial_publication(tmp_path, config, files, restart, suffix):
    project = new_project(tmp_path)
    projects, pid, session = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    if suffix == 'mov':
        files['video'] = subprocess.check_output(['ffmpeg', '-v', 'error', '-i', 'pipe:0', '-c', 'copy',
            '-movflags', 'frag_keyframe+empty_moov', '-f', 'mov', 'pipe:1'], input=files['video'])
    fake = FixtureTransport(files)
    tails = []

    def handle(request):
        path = request.url.path
        if path in {'/tail.jpg', '/fresh.jpg'}:
            tails.append(path)
            return httpx.Response(403) if path == '/tail.jpg' else httpx.Response(200, content=files['tail'])
        response = fake(request)
        if path == f'/api/v1/tasks/{TASK_ID}' and fake.polls > 1:
            body = response.json()
            body['output']['last_frame_url'] = CDN + '/fresh.jpg'
            return httpx.Response(200, json=body)
        return response

    def open_runner(store):
        service = CreationGeneration(store, configs)
        service.provider = GenerationProviders(service.store, httpx.MockTransport(handle), poll_interval=0, retry_delays=())
        return service

    runner = open_runner(projects)
    task, directory, credentials = prepared(runner, project, model,
        parameters={'durationSeconds': 2, 'returnLastFrame': True, 'outputFormat': suffix})
    await runner._run(task, directory, credentials)
    failed = projects.snapshot(pid)
    assert failed.jobs[0].recovery == 'remote' and failed.jobs[0].externalTaskId == TASK_ID
    assert not failed.results and not failed.assets
    if restart:
        await runner.close()
        runner = open_runner(CreationProjects(projects.local))
        await runner.start()
    else:
        await runner.recover(str(pid), task['id'], explicit=True)
    await settled(runner)
    await runner.close()
    saved = CreationProjects(projects.local).snapshot(pid)
    assert saved.jobs[0].status == 'succeeded'
    assert len(fake.submissions) == 1 and fake.polls == 2
    assert tails == ['/tail.jpg', '/fresh.jpg']
    assert [r.role for r in saved.results] == ['primary', 'last_frame']
    for result in saved.results:
        stream, asset = runner.assets.open_media(pid, result.asset.assetId)
        with stream:
            assert stream.read() == files['video' if asset.kind == 'video' else 'tail']


def test_project_validation_uses_happywan_duration_and_allows_silent_video(config):
    project_id = uuid4()
    public = ModelConfigPublic(id=uuid4(), inputRules=input_rules(config), **{key: value for key, value in config.items() if key != 'apiKey'})
    spec = VideoGenerationSpec(id=uuid4(), projectId=project_id, kind='video', purpose='generation',
        modelConfigId=public.id, prompt='Generate a silent video',
        parameters={'videoMode': 'reference', 'generateAudio': False, 'durationSeconds': 2})
    refs = tuple(ResolvedReference(referenceId=uuid4(), role='reference',
        asset={'assetId': uuid4(), 'revision': 1, 'fingerprint': 'sha256:' + '1' * 64, 'kind': 'audio'},
        metadata=MediaMetadata(mimeType='audio/wav', size=100, durationSeconds=23)) for _ in range(2))
    validate_generation(spec, public, refs[:1], submitting=True)
    assert parameters(config, spec.parameters.model_dump(), watermark=False)['audio'] is False
    with pytest.raises(ProjectError, match='45 秒') as error:
        validate_generation(spec, public, refs, submitting=True)
    assert error.value.code == 'happywan_duration'


@pytest.mark.anyio
async def test_automatic_edit_duration_is_preserved_in_request_not_seconds_contract(tmp_path_factory):
    for mixed in [False, True]:
        config = make_config_case()
        tmp_path = tmp_path_factory.mktemp('case')
        files = make_files_case(tmp_path)
        await check_automatic_edit_duration_is_preserved_in_request_not_seconds_contract(tmp_path, config, files, mixed)


async def check_automatic_edit_duration_is_preserved_in_request_not_seconds_contract(tmp_path, config, files, mixed):
    project = new_project(tmp_path)
    projects, project_id, session = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    runner = CreationGeneration(projects, configs)
    transport = FixtureTransport(files)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(transport))
    source = CreationToolAssets(projects).import_file(str(project_id), str(uuid4()), 'source.mp4', files['video'], session)
    refs = [source['id']]
    if mixed:
        for name, key in [('one.png', 'image'), ('two.jpg', 'tail'), ('sound.wav', 'audio')]:
            asset = CreationToolAssets(projects).import_file(str(project_id), str(uuid4()), name, files[key], session)
            refs.append(asset['id'])
    task, directory, credentials = prepared(runner, project, model, references=refs, prompt='Edit the blue source',
        parameters={'videoMode': 'edit', 'generateAudio': mixed})
    await runner._run(task, directory, credentials)
    job, = projects.snapshot(project_id).jobs
    assert job.status == 'succeeded', job.errorDetails
    assert job.execution.durationSeconds is None
    assert job.execution.generateAudio is mixed
    submission, = transport.submissions
    assert submission['parameters']['reference_task_type'] == 'edit'
    assert submission['parameters']['ratio'] == 'adaptive'
    expected = ['reference_video']
    if mixed:
        expected.extend(['reference_image', 'reference_image', 'reference_audio'])
    assert [entry['type'] for entry in submission['input']['media']] == expected
    if mixed:
        assert [entry['url'].split('.')[-1] for entry in submission['input']['media']] == ['mp4', 'png', 'jpg', 'wav']
    assert submission['parameters']['duration'] == -1
    assert submission['parameters']['audio'] is mixed


@pytest.mark.anyio
async def test_prime_4k_hdr_request_and_rejections(tmp_path, config, files):
    project = new_project(tmp_path)
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    standard = configs.save('video', WORKSPACE, 'happywan', KEY, protocol='happywan_video')
    assert '4K' not in standard['inputRules']['outputResolutions']
    assert '4K' in model['inputRules']['outputResolutions']
    rules = model['inputRules']
    assert '17:9' not in rules['aspectRatios']
    assert '17:9' in rules['aspectRatiosByResolution']['4K']
    assert not {'16:9', '17:9'}.intersection(rules['frameAspectRatiosByResolution']['4K'])
    assert not standard['inputRules'].get('aspectRatiosByResolution')
    runner = CreationGeneration(project[0], configs)
    transport = FixtureTransport(files)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(transport))
    options = dict(videoMode='first_frame', resolution='4K', durationSeconds=5, dynamicRange='hdr', aspectRatio='17:9')
    for target, changes in [(standard, {}), (model, {'outputFormat': 'mov'}), (model, {'resolution': '720P'}),
                            (model, {'resolution': '1080P', 'dynamicRange': None})]:
        with pytest.raises(ProjectError):
            prepared(runner, project, target, parameters={**options, **changes})
    assert not project[0].snapshot(project[1]).jobs
    task, directory, credentials = prepared(runner, project, model, parameters=options)
    await runner._run(task, directory, credentials)
    job, = project[0].snapshot(project[1]).jobs
    assert job.status == 'succeeded', job.errorDetails
    sent, = transport.submissions
    assert sent['model'] == 'happywan-prime'
    assert sent['parameters'] == job.adapterParameters
    assert sent['parameters']['ratio'] == 'DCI'
    assert sent['parameters']['dynamic_range'] == 'hdr'
    assert sent['parameters']['resolution'] == '4K'
    assert sent['parameters']['output_format'] == 'mp4'


def test_edit_source_and_extension_limits():
    for mode, kinds in [
        ('edit', ['image', 'audio']), ('edit', ['video', 'video']),
        ('extend', ['video', 'image']), ('extend', ['video', 'audio']),
    ]:
        with pytest.raises(ProjectError) as error:
            validate_intent({'videoMode': mode}, kinds, submitting=True)
        assert error.value.code == 'happywan_source'

@pytest.mark.anyio
async def test_remote_video_polls_past_local_timeout_until_success(tmp_path, config, files, monkeypatch):
    project = new_project(tmp_path)
    projects, project_id, _ = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    scaled_timeout, poll_interval = 1.0, .05
    states = ['PENDING'] * 30 + ['RUNNING'] * 30
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout',
                        lambda task: scaled_timeout)
    transport = SequenceTransport(files, states)
    runner = CreationGeneration(projects, configs)
    runner.provider = HappyWanVideoGeneration(runner.store, httpx.MockTransport(transport),
                                              poll_interval=poll_interval, retry_delays=())
    task, directory, credentials = prepared(runner, project, model,
        parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
    try:
        started = asyncio.get_running_loop().time()
        await asyncio.wait_for(runner._run(task, directory, credentials), 10)
        elapsed = asyncio.get_running_loop().time() - started
    finally:
        await runner.close()
    snapshot = projects.snapshot(project_id)
    job, = snapshot.jobs
    assert job.status == 'succeeded', job.errorDetails
    assert job.externalTaskId == TASK_ID and job.recovery == 'done'
    assert len(transport.submissions) == 1
    assert transport.polls == len(states) + 1
    assert transport.downloads == 1
    # 60 polls * 50 ms = 3 * scaled timeout (90 minutes at the real 30-minute cap).
    assert elapsed > scaled_timeout * 2.5
    assert len(snapshot.assets) == 1 and len(snapshot.results) == 1
    stream, asset = runner.assets.open_media(project_id, job.asset.assetId)
    with stream:
        assert stream.read() == files['video']
    assert asset.kind == 'video'


@pytest.mark.anyio
async def test_persistent_poll_timeout_keeps_remote_identity_and_restart_does_not_resubmit(tmp_path, config, files):
    project = new_project(tmp_path)
    projects, project_id, _ = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    calls = []
    healthy = False

    async def handle(request):
        path = request.url.path
        if path == '/api/v1/services/aigc/video-generation/video-synthesis':
            calls.append('POST')
            return httpx.Response(200, json={'request_id': 'submit-fixture',
                'output': {'task_id': TASK_ID, 'task_status': 'PENDING'}})
        if path == f'/api/v1/tasks/{TASK_ID}':
            calls.append('poll')
            if not healthy:
                raise httpx.ReadTimeout('poll timeout', request=request)
            return httpx.Response(200, json={'request_id': 'poll-fixture', 'output': {
                'task_id': TASK_ID, 'task_status': 'SUCCEEDED', 'video_url': CDN + '/video.mp4'}})
        if path == '/video.mp4':
            calls.append('download')
            return httpx.Response(200, content=files['video'])
        raise AssertionError(path)

    runner = CreationGeneration(projects, configs)
    runner.provider = HappyWanVideoGeneration(runner.store, httpx.MockTransport(handle),
                                              poll_interval=0, retry_delays=(0, 0))
    task, directory, credentials = prepared(runner, project, model,
        parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
    try:
        await asyncio.wait_for(runner._run(task, directory, credentials), 5)
    finally:
        await runner.close()
    failed = projects.snapshot(project_id)
    job, = failed.jobs
    assert job.status == 'interrupted' and job.phase == 'poll'
    assert job.externalTaskId == TASK_ID and job.recovery == 'remote' and job.resumeAllowed is True
    assert job.errorDetails.stage == 'poll' and job.errorDetails.category == 'temporary'
    assert calls.count('POST') == 1 and calls.count('poll') == 3
    assert not failed.assets and not failed.results
    healthy = True
    restarted = CreationGeneration(CreationProjects(projects.local), configs)
    restarted.provider = HappyWanVideoGeneration(restarted.store, httpx.MockTransport(handle),
                                                 poll_interval=0, retry_delays=(0, 0))
    try:
        await restarted.start()
        await settled(restarted)
    finally:
        await restarted.close()
    saved = CreationProjects(projects.local).snapshot(project_id)
    recovered, = saved.jobs
    assert recovered.id == job.id and recovered.status == 'succeeded' and recovered.adopted
    assert recovered.externalTaskId == TASK_ID
    assert calls.count('POST') == 1 and calls.count('poll') == 4 and calls.count('download') == 1
    assert len(saved.assets) == 1 and len(saved.results) == 1


@pytest.mark.anyio
async def test_long_poll_cancel_stops_waiting_preserves_remote_id_and_releases_slot(tmp_path, config, files):
    project = new_project(tmp_path)
    projects, project_id, session = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    calls = []

    async def handle(request):
        path = request.url.path
        if path == '/api/v1/services/aigc/video-generation/video-synthesis':
            calls.append('POST')
            return httpx.Response(200, json={'request_id': 'submit-fixture',
                'output': {'task_id': TASK_ID, 'task_status': 'PENDING'}})
        if path == f'/api/v1/tasks/{TASK_ID}':
            calls.append('poll')
            return httpx.Response(200, json={'request_id': 'poll-fixture', 'output': {
                'task_id': TASK_ID, 'task_status': 'PENDING', 'video_url': CDN + '/video.mp4'}})
        if path == f'/api/v1/tasks/{TASK_ID}/cancel':
            calls.append('cancel')
            return httpx.Response(200, json={'request_id': 'cancel-fixture'})
        raise AssertionError(path)

    runner = CreationGeneration(projects, configs)
    runner.provider = HappyWanVideoGeneration(runner.store, httpx.MockTransport(handle),
                                              poll_interval=.01, retry_delays=())
    task, directory, credentials = prepared(runner, project, model,
        parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
    try:
        runner._launch(task, directory, credentials)
        async with asyncio.timeout(5):
            while 'poll' not in calls:
                await asyncio.sleep(.01)
        await cancel(runner, project_id, task['id'], session)
        snapshot = projects.snapshot(project_id)
        job, = snapshot.jobs
        assert job.status == 'cancelled' and job.cancelRequested is True
        assert job.externalTaskId == TASK_ID and job.recovery == 'remote'
        assert job.remoteCancellation == 'requested'
        assert calls.count('POST') == 1 and calls.count('cancel') == 1
        assert not snapshot.assets and not snapshot.results and not runner.jobs
        async with asyncio.timeout(1):
            async with runner.projects.execution.cloud_slot(config['url'].rstrip('/')):
                pass
    finally:
        await runner.close()


@pytest.mark.anyio
async def test_download_remains_timeout_bounded_after_unbounded_poll(tmp_path, config, files, monkeypatch):
    project = new_project(tmp_path)
    projects, project_id, _ = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    scaled_timeout, poll_interval = 1.0, .08
    calls = {'POST': 0, 'poll': 0, 'download': 0}

    async def handle(request):
        path = request.url.path
        if path == '/api/v1/services/aigc/video-generation/video-synthesis':
            calls['POST'] += 1
            return httpx.Response(200, json={'request_id': 'submit-fixture',
                'output': {'task_id': TASK_ID, 'task_status': 'PENDING'}})
        if path == f'/api/v1/tasks/{TASK_ID}':
            calls['poll'] += 1
            state = 'PENDING' if calls['poll'] <= 20 else 'SUCCEEDED'
            return httpx.Response(200, json={'request_id': 'poll-fixture', 'output': {
                'task_id': TASK_ID, 'task_status': state, 'video_url': CDN + '/video.mp4'}})
        if path == '/video.mp4':
            calls['download'] += 1
            await asyncio.sleep(60)
        raise AssertionError(path)

    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout',
                        lambda task: scaled_timeout)
    runner = CreationGeneration(projects, configs)
    runner.provider = HappyWanVideoGeneration(runner.store, httpx.MockTransport(handle),
                                              poll_interval=poll_interval, retry_delays=())
    task, directory, credentials = prepared(runner, project, model,
        parameters={'videoMode': 'first_frame', 'durationSeconds': 2})
    try:
        await asyncio.wait_for(runner._run(task, directory, credentials), 8)
    finally:
        await runner.close()
    snapshot = projects.snapshot(project_id)
    job, = snapshot.jobs
    assert calls == {'POST': 1, 'poll': 21, 'download': 1}
    assert job.status == 'interrupted' and job.externalTaskId == TASK_ID
    assert job.recovery == 'remote' and job.resumeAllowed is True
    assert '等待超过允许时长' in job.errorDetails.message
    assert not snapshot.assets and not snapshot.results


@pytest.mark.anyio
async def test_return_last_frame_stalled_handoff_stays_bounded(tmp_path, config, files, monkeypatch):
    project = new_project(tmp_path)
    projects, project_id, _ = project
    configs = ModelConfigs(tmp_path)
    model = configs.save('video', WORKSPACE, config['modelId'], KEY, protocol='happywan_video')
    scaled_timeout = 1.0
    monkeypatch.setattr('opendirector.application.creation.generation_runtime._execution_timeout',
                        lambda task: scaled_timeout)
    entered, release = threading.Event(), threading.Event()
    entered_at, stalled = [], []
    original_locators = GenerationResults.save_artifact_locators

    def stalled_locators(self, records):
        if not stalled:
            stalled.append(True)
            entered_at.append(time.monotonic())
            entered.set()
            release.wait(5)
            return None
        return original_locators(self, records)

    monkeypatch.setattr(GenerationResults, 'save_artifact_locators', stalled_locators)
    transport = FixtureTransport(files)
    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(transport),
                                          poll_interval=0, retry_delays=())
    task, directory, credentials = prepared(runner, project, model,
        parameters={'videoMode': 'first_frame', 'durationSeconds': 2, 'returnLastFrame': True})
    try:
        await asyncio.wait_for(runner._run(task, directory, credentials), 3)
        finished = time.monotonic()
    finally:
        release.set()
        await runner.close()
    snapshot = projects.snapshot(project_id)
    job, = snapshot.jobs
    assert entered.is_set() and entered_at
    assert job.status == 'interrupted' and job.externalTaskId == TASK_ID
    assert job.recovery == 'remote' and job.resumeAllowed is True
    assert job.errorDetails is not None and '等待超过允许时长' in job.errorDetails.message
    assert len(transport.submissions) == 1
    assert not snapshot.assets and not snapshot.results
    assert finished - entered_at[0] < scaled_timeout * 2
