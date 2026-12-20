import base64
from io import BytesIO
import json
import logging
import subprocess
from uuid import uuid4

import httpx
from PIL import Image
import pytest

from opendirector.agent.tools import AgentTools
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.library.creation_assets import CreationAssets
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.generation import GenerationError
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.openrouter import (
    BASE,
    IMAGE_RATIOS,
    MUSE_IMAGE_MODEL,
    MUSE_VIDEO_MODEL,
    capabilities_from_catalog,
    image_parameters,
    video_parameters,
    wire_resolution,
)
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.generation_capability_parameters import generation_capability_parameters
from opendirector.integrations.model_capabilities import read_service_models, read_video_capabilities
from opendirector.integrations.openrouter import OpenRouterGeneration
from opendirector.integrations.providers import GenerationProviders
from opendirector_api.localization import ENGLISH_BY_CODE, localized_error_for_language
from generation_helpers import command, new_project, prepared, settled
from test_creation_canvas_service import send, ver


pytestmark = pytest.mark.cpu

SECRET = 'sk-or-v1-synthetic-openrouter-secret'
SIGNED_CDN_URL = 'https://cdn.test/openrouter/result.mp4?signature=private-sig'
IMAGE_CONFIG = dict(
    kind='image',
    modelId=MUSE_IMAGE_MODEL,
    protocol='openrouter',
    url=BASE,
    apiKey=SECRET,
    authMode='bearer',
    connectionType='api',
)
VIDEO_CONFIG = dict(
    kind='video',
    modelId=MUSE_VIDEO_MODEL,
    protocol='openrouter',
    url=BASE,
    apiKey=SECRET,
    authMode='bearer',
    connectionType='api',
)
VEO_CONFIG = {**VIDEO_CONFIG, 'modelId': 'google/veo-3.1'}


@pytest.fixture
def anyio_backend():
    return 'asyncio'


@pytest.fixture(autouse=True)
def cdn(public_cdn):
    pass


def task(**changes):
    return {
        **dict(
            id=str(uuid4()),
            kind='video',
            projectId=str(uuid4()),
            prompt='A cinematic wide shot of a glass lantern in rain',
            referenceIds=[],
            videoMode='first_frame',
            parameters={},
        ),
        **changes,
    }


def make_image_bytes(color='red', fmt='PNG', size=(640, 360)):
    output = BytesIO()
    Image.new('RGB', size, color).save(output, fmt)
    return output.getvalue()


@pytest.fixture(scope='module')
def video_bytes(tmp_path_factory):
    path = tmp_path_factory.mktemp('openrouter') / 'output.mp4'
    subprocess.run(
        [
            'ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=navy:s=640x360:r=24',
            '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
            '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(path),
        ],
        check=True,
    )
    return path.read_bytes()


@pytest.fixture(scope='module')
def audio_bytes(tmp_path_factory):
    path = tmp_path_factory.mktemp('openrouter_audio') / 'ref.wav'
    subprocess.run(
        ['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=520:duration=3', '-t', '3', str(path)],
        check=True,
    )
    return path.read_bytes()


def make_media_project_case(tmp_path, video_bytes, audio_bytes):
    project = new_project(tmp_path)
    projects, pid, session = project
    tools = CreationToolAssets(projects)
    img1 = tools.import_file(str(pid), str(uuid4()), 'first.png', make_image_bytes('red', 'PNG'), session)
    img2 = tools.import_file(str(pid), str(uuid4()), 'last.jpg', make_image_bytes('blue', 'JPEG'), session)
    vid = tools.import_file(str(pid), str(uuid4()), 'clip.mp4', video_bytes, session)
    aud = tools.import_file(str(pid), str(uuid4()), 'voice.wav', audio_bytes, session)
    return project, CreationGeneration(projects, ModelConfigs(tmp_path)).store, dict(img1=img1, img2=img2, vid=vid, aud=aud)


@pytest.fixture
def media_project(tmp_path, video_bytes, audio_bytes):
    return make_media_project_case(tmp_path, video_bytes, audio_bytes)


def save_image(configs, model_id=MUSE_IMAGE_MODEL):
    return configs.save('image', BASE, model_id, SECRET, protocol='openrouter')


def save_video(configs, model_id=MUSE_VIDEO_MODEL, **extra):
    return configs.save('video', BASE, model_id, SECRET, protocol='openrouter', **extra)


def test_model_configuration_rules_and_auth_boundaries(tmp_path):
    configs = ModelConfigs(tmp_path)
    img = save_image(configs)
    vid = save_video(configs)
    veo = save_video(configs, 'google/veo-3.1')
    assert 'apiKey' not in img and 'apiKey' not in vid
    assert img['inputRules']['profile'] == 'openrouter-image'
    assert img['inputRules']['maxImages'] == 10
    assert img['inputRules']['allowedKinds'] == ['text', 'image']
    assert img['inputRules']['imageOutputs'] == [{'aspectRatio': ratio, 'size': 'auto'} for ratio in IMAGE_RATIOS]
    assert vid['inputRules']['profile'] == 'openrouter-video'
    assert vid['inputRules']['frameRoles'] == []
    assert vid['inputRules']['outputResolutions'] == ['720P']
    assert vid['inputRules']['videoCapabilities']['outputs'] == [{'resolution': '720P', 'durations': list(range(4, 31))}]
    assert vid['inputRules']['generateAudioOptions'] == [True, False]
    assert veo['inputRules']['frameRoles'] == ['first_frame', 'last_frame']
    assert veo['inputRules']['outputResolutions'] == ['720P', '1080P']
    with pytest.raises(ProjectError) as no_auth:
        configs.save('video', BASE, MUSE_VIDEO_MODEL, '', protocol='openrouter', auth_mode='none')
    assert no_auth.value.code == 'openrouter_model'
    with pytest.raises(ProjectError):
        configs.save('audio', BASE, MUSE_VIDEO_MODEL, SECRET, protocol='openrouter')
    with pytest.raises(ProjectError) as bad_caps:
        configs.save(
            'video',
            BASE,
            MUSE_VIDEO_MODEL,
            SECRET,
            protocol='openrouter',
            video_capabilities={
                'outputs': [{'resolution': '720P', 'durations': [5], 'width': 1280, 'height': 720}],
                'defaultResolution': '720P',
                'defaultDuration': 5,
            },
        )
    assert bad_caps.value.code == 'openrouter_output'


def test_parameter_resolution_and_wire_casing():
    assert wire_resolution('720P') == '720p'
    assert wire_resolution('1080P') == '1080p'
    assert wire_resolution('4K') == '4K'
    assert wire_resolution('2K') == '2K'
    auto_img = image_parameters(IMAGE_CONFIG, {})
    assert auto_img == {'size': 'auto', 'output_format': 'png', 'response_format': 'url'}
    wide_img = image_parameters(IMAGE_CONFIG, {'aspectRatio': '16:9'})
    assert wide_img == {'size': 'auto', 'aspect_ratio': '16:9', 'output_format': 'png', 'response_format': 'url'}
    for invalid_intent in (
        {'aspectRatio': '16:9', 'size': '1344x768'},
        {'aspectRatio': '16:9', 'size': '1024x1024'},
        {'size': '1024x1024'},
        {'size': '2K'},
        {'aspectRatio': '7:3'},
    ):
        with pytest.raises(ProjectError) as bad_img:
            image_parameters(IMAGE_CONFIG, invalid_intent)
        assert bad_img.value.code == 'openrouter_output'
    vid = video_parameters(VIDEO_CONFIG, {'durationSeconds': 12, 'aspectRatio': '21:9', 'generateAudio': False})
    assert vid == {'duration': 12, 'resolution': '720P', 'ratio': '21:9', 'generate_audio': False}
    with pytest.raises(ProjectError) as bad_ratio:
        video_parameters(VIDEO_CONFIG, {'durationSeconds': 5, 'aspectRatio': '3:2'})
    assert bad_ratio.value.code == 'openrouter_parameters'


def test_catalog_capability_parsing_filters_sentinel_durations():
    caps = capabilities_from_catalog({
        'id': 'bytedance/seedance-2.5',
        'supported_resolutions': ['480p', '720p', '1080p', '4K'],
        'supported_durations': [-1, 4, 5, 10, 15, 99],
    })
    assert [o['resolution'] for o in caps['outputs']] == ['480P', '720P', '1080P', '4K']
    assert caps['outputs'][0]['durations'] == [4, 5, 10, 15]
    assert caps['defaultResolution'] == 'auto' and caps['defaultDuration'] == 5


@pytest.mark.anyio
async def test_catalog_discovery_reads_image_and_video_endpoints():
    seen = []

    def handle(request):
        seen.append((request.method, str(request.url)))
        if request.url.path.endswith('/images/models'):
            return httpx.Response(200, json={'data': [{'id': MUSE_IMAGE_MODEL}, {'id': 'google/gemini-3-pro-image-preview'}]})
        if request.url.path.endswith('/videos/models'):
            return httpx.Response(
                200,
                json={
                    'data': [
                        {
                            'id': MUSE_VIDEO_MODEL,
                            'supported_resolutions': ['720p'],
                            'supported_durations': [4, 5, 8, 12],
                        },
                        {
                            'id': 'google/veo-3.1',
                            'supported_resolutions': ['720p', '1080p', '4K'],
                            'supported_durations': [4, 6, 8],
                        },
                    ]
                },
            )
        return httpx.Response(404)

    transport = httpx.MockTransport(handle)
    images = await read_service_models(IMAGE_CONFIG, transport)
    assert [m['id'] for m in images] == [MUSE_IMAGE_MODEL, 'google/gemini-3-pro-image-preview']
    caps = await read_video_capabilities(VEO_CONFIG, transport)
    assert [o['resolution'] for o in caps['outputs']] == ['720P', '1080P', '4K']
    assert caps['outputs'][0]['durations'] == [4, 6, 8]
    assert caps['defaultDuration'] == 4
    assert seen == [
        ('GET', f'{BASE}/images/models'),
        ('GET', f'{BASE}/videos/models'),
    ]


@pytest.mark.anyio
async def test_image_generation_and_reference_edit(audio_bytes, tmp_path_factory, video_bytes):
    for response_mode in ['b64', 'data_uri', 'signed_url']:
        tmp_path = tmp_path_factory.mktemp('case')
        media_project = make_media_project_case(tmp_path, video_bytes, audio_bytes)
        await check_image_generation_and_reference_edit(media_project, response_mode)


async def check_image_generation_and_reference_edit(media_project, response_mode):
    project, store, assets = media_project
    png_out = make_image_bytes('green', 'PNG', (512, 512))
    jpeg_out = make_image_bytes('yellow', 'JPEG', (512, 512))
    calls = []

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            assert request.url.path == '/api/v1/images'
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            body = json.loads(request.content)
            assert body['model'] == MUSE_IMAGE_MODEL
            assert body['aspect_ratio'] == '16:9'
            assert 'size' not in body and 'resolution' not in body
            assert len(body['input_references']) == 1
            assert body['input_references'][0]['type'] == 'image_url'
            if response_mode == 'b64':
                return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png_out).decode()}]})
            if response_mode == 'data_uri':
                uri = 'data:image/jpeg;base64,' + base64.b64encode(jpeg_out).decode()
                return httpx.Response(200, json={'data': [{'url': uri}]})
            return httpx.Response(200, json={'data': [{'url': 'https://cdn.test/out.jpg', 'media_type': 'image/jpeg'}]})
        assert request.headers['host'] == 'cdn.test'
        assert 'authorization' not in request.headers
        return httpx.Response(200, content=jpeg_out)

    adapter = OpenRouterGeneration(store, httpx.MockTransport(handle), 0, ())
    job = task(
        kind='image',
        projectId=str(project[1]),
        prompt='Turn the background into warm dusk light',
        referenceIds=[assets['img1']['id']],
        referenceRoles=[{'assetId': assets['img1']['id'], 'role': 'reference'}],
        parameters={'size': 'auto', 'aspect_ratio': '16:9', 'output_format': 'png', 'response_format': 'url'},
    )
    suffix, data = await adapter.generate(IMAGE_CONFIG, job, lambda _: None)
    if response_mode == 'b64':
        assert (suffix, data) == ('png', png_out)
    else:
        assert (suffix, data) == ('jpg', jpeg_out)

    for bad_payload_params in (
        {'size': '1344x768', 'aspect_ratio': '16:9', 'output_format': 'png', 'response_format': 'url'},
        {'size': 'auto', 'aspect_ratio': '7:3', 'output_format': 'png', 'response_format': 'url'},
        {'size': 'auto', 'aspect_ratio': 'auto', 'output_format': 'png', 'response_format': 'url'},
        {'size': 'auto', 'aspect_ratio': '', 'output_format': 'png', 'response_format': 'url'},
    ):
        with pytest.raises(ProjectError) as invalid_payload_err:
            adapter.image_payload(IMAGE_CONFIG, {**job, 'parameters': bad_payload_params}, {'prompt': job['prompt'], 'images': []})
        assert invalid_payload_err.value.code == 'openrouter_output'


@pytest.mark.anyio
async def test_openrouter_image_request_body_matches_advertised_auto_sizing(tmp_path_factory):
    for aspect_ratio in ['16:9', None]:
        tmp_path = tmp_path_factory.mktemp('case')
        await check_openrouter_image_request_body_matches_advertised_auto_sizing(tmp_path, aspect_ratio)


async def check_openrouter_image_request_body_matches_advertised_auto_sizing(tmp_path, aspect_ratio):
    project = new_project(tmp_path)
    projects, pid, session = project
    configs = ModelConfigs(tmp_path)
    model = save_image(configs)
    png_out = make_image_bytes('teal', 'PNG', (2048, 1152))
    posts = []

    def handle(request):
        if request.method == 'POST' and str(request.url) == f'{BASE}/images':
            posts.append(json.loads(request.content))
            return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png_out).decode()}]})
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())

    async def execute(kind, payload, versions=()):
        request = parse_command(dict(commandId=uuid4(), projectId=pid, type=kind, expectedVersions=list(versions), payload=payload))
        result = await runner.execute(request, session=session) if kind == 'generation.submit' else projects.execute(request, session=session)
        return result.model_dump(mode='json')

    try:
        invalid_submissions = [
            {'size': bad_size, **({'aspectRatio': aspect_ratio} if aspect_ratio else {})}
            for bad_size in ('1344x768', '1024x1024', '2K')
        ] + [{'size': 'auto', 'aspectRatio': '7:3'}]
        for bad_params in invalid_submissions:
            bad_spec_id, bad_item_id = uuid4(), uuid4()
            created_bad = await execute(
                'canvas.createGeneration',
                dict(
                    item=dict(
                        id=str(bad_item_id),
                        projectId=str(pid),
                        kind='image',
                        title='Invalid Output Spec',
                        position=dict(x=0, y=0),
                        width=320,
                        height=180,
                        binding=dict(role='generation', objectRef=dict(objectType='generation_spec', id=str(bad_spec_id))),
                    ),
                    spec=dict(
                        id=str(bad_spec_id),
                        projectId=str(pid),
                        kind='image',
                        purpose='generation',
                        modelConfigId=model['id'],
                        prompt='A misty cedar forest',
                        parameters=bad_params,
                    ),
                    references=[],
                ),
            )
            assert created_bad['status'] == 'applied', created_bad
            snap_bad = projects.snapshot(pid)
            sp_bad = next(s for s in snap_bad.generationSpecs if s.id == bad_spec_id)
            it_bad = next(i for i in snap_bad.canvasItems if i.id == bad_item_id)
            rejected = await execute(
                'generation.submit',
                dict(specId=str(sp_bad.id), expectedSpecRevision=sp_bad.revision, originItemId=str(it_bad.id)),
                [ver('generation_spec', sp_bad), ver('canvas_item', it_bad)],
            )
            assert rejected['status'] == 'rejected' and rejected['issues'][0]['code'] == 'openrouter_output', (bad_params, rejected)
            english = localized_error_for_language('en-US', chinese=rejected['issues'][0]['message'], status=422, code=rejected['issues'][0]['code'])
            assert 'automatic sizing with aspect ratio only' in english and 'output size' not in english
        assert not projects.snapshot(pid).jobs and not posts

        spec_id, item_id = uuid4(), uuid4()
        params_in = {'size': 'auto', **({'aspectRatio': aspect_ratio} if aspect_ratio else {})}
        created = await execute(
            'canvas.createGeneration',
            dict(
                item=dict(
                    id=str(item_id),
                    projectId=str(pid),
                    kind='image',
                    title='Auto Sized Image',
                    position=dict(x=40, y=40),
                    width=320,
                    height=180,
                    binding=dict(role='generation', objectRef=dict(objectType='generation_spec', id=str(spec_id))),
                ),
                spec=dict(
                    id=str(spec_id),
                    projectId=str(pid),
                    kind='image',
                    purpose='generation',
                    modelConfigId=model['id'],
                    prompt='A lantern glowing in autumn rain',
                    parameters=params_in,
                ),
                references=[],
            ),
        )
        assert created['status'] == 'applied', created
        snap = projects.snapshot(pid)
        sp = next(s for s in snap.generationSpecs if s.id == spec_id)
        it = next(i for i in snap.canvasItems if i.id == item_id)
        accepted = await execute(
            'generation.submit',
            dict(specId=str(sp.id), expectedSpecRevision=sp.revision, originItemId=str(it.id)),
            [ver('generation_spec', sp), ver('canvas_item', it)],
        )
        assert accepted['status'] == 'accepted', accepted
        await settled(runner)

        snap = projects.snapshot(pid)
        job = snap.jobs[-1]
        assert job.status == 'succeeded', job.errorDetails
        assert job.execution.size == 'auto'
        assert job.adapterParameters['size'] == 'auto'
        assert len(posts) == 1
        wire = posts[0]
        assert wire['model'] == MUSE_IMAGE_MODEL
        assert wire['prompt'] == 'A lantern glowing in autumn rain'
        assert wire['n'] == 1
        assert wire['output_format'] == 'png'
        assert wire['response_format'] == 'url'
        assert 'size' not in wire and 'resolution' not in wire
        if aspect_ratio is not None:
            assert job.adapterParameters['aspect_ratio'] == aspect_ratio
            assert wire['aspect_ratio'] == aspect_ratio
        else:
            assert 'aspect_ratio' not in job.adapterParameters
            assert 'aspect_ratio' not in wire
        expected_wire = {key: wire[key] for key in wire if key not in {'model', 'prompt'}}
        for has_images in (False, True):
            checked = generation_capability_parameters(model, 'image', job.adapterParameters, has_images=has_images)
            assert checked == expected_wire
            assert 'size' not in checked and 'width' not in checked and 'height' not in checked
    finally:
        await runner.close()


def test_video_input_references_and_frame_image_rules(media_project):
    project, store, assets = media_project
    adapter = OpenRouterGeneration(store)
    muse_ref_task = task(
        projectId=str(project[1]),
        videoMode='reference',
        referenceIds=[assets['img1']['id'], assets['vid']['id'], assets['aud']['id']],
        referenceRoles=[
            {'assetId': assets['img1']['id'], 'role': 'reference'},
            {'assetId': assets['vid']['id'], 'role': 'reference'},
            {'assetId': assets['aud']['id'], 'role': 'reference'},
        ],
        parameters={'duration': 6, 'resolution': '720P', 'ratio': '16:9', 'generate_audio': True},
    )
    prepared_ref = adapter.prepare_inputs(str(project[1]), muse_ref_task, VIDEO_CONFIG)
    payload_ref = adapter.video_payload(VIDEO_CONFIG, muse_ref_task, prepared_ref)
    assert payload_ref['resolution'] == '720p'
    assert payload_ref['aspect_ratio'] == '16:9'
    assert [item['type'] for item in payload_ref['input_references']] == ['image_url', 'video_url', 'audio_url']
    assert 'frame_images' not in payload_ref

    muse_frame_task = task(
        projectId=str(project[1]),
        videoMode='first_frame',
        referenceIds=[assets['img1']['id']],
        referenceRoles=[{'assetId': assets['img1']['id'], 'role': 'first_frame'}],
        parameters={'duration': 5, 'resolution': '720P', 'ratio': '16:9', 'generate_audio': True},
    )
    with pytest.raises(ProjectError) as no_frames:
        adapter.prepare_inputs(str(project[1]), muse_frame_task, VIDEO_CONFIG)
    assert no_frames.value.code == 'openrouter_frames'

    veo_frame_task = task(
        projectId=str(project[1]),
        videoMode='first_frame',
        referenceIds=[assets['img2']['id'], assets['img1']['id']],
        referenceRoles=[
            {'assetId': assets['img2']['id'], 'role': 'last_frame'},
            {'assetId': assets['img1']['id'], 'role': 'first_frame'},
        ],
        parameters={'duration': 8, 'resolution': '1080P', 'ratio': '16:9', 'generate_audio': False},
    )
    prepared_frames = adapter.prepare_inputs(str(project[1]), veo_frame_task, VEO_CONFIG)
    payload_frames = adapter.video_payload(VEO_CONFIG, veo_frame_task, prepared_frames)
    assert payload_frames['resolution'] == '1080p'
    assert payload_frames['generate_audio'] is False
    assert [item['frame_type'] for item in payload_frames['frame_images']] == ['first_frame', 'last_frame']


@pytest.mark.anyio
async def test_video_polling_regional_host_and_untrusted_poll_rejection(tmp_path_factory, video_bytes):
    await check_video_polling_regional_host_and_untrusted_poll_rejection()
    tmp_path = tmp_path_factory.mktemp('case')
    await check_untrusted_polling_url_preserves_task_id_and_recovers_via_configured_endpoint(tmp_path, video_bytes)


async def check_video_polling_regional_host_and_untrusted_poll_rejection():
    calls, submitted_ids = [], []
    regional_poll = 'https://us.openrouter.ai/api/v1/videos/gen-123'
    unsigned_download = 'https://us.openrouter.ai/api/v1/videos/gen-123/content'

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            return httpx.Response(202, json={'id': 'gen-123', 'polling_url': regional_poll, 'status': 'pending'})
        if str(request.url) == regional_poll:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            if sum(str(r.url) == regional_poll for r in calls) == 1:
                return httpx.Response(200, json={'id': 'gen-123', 'status': 'in_progress'})
            return httpx.Response(
                200,
                json={'id': 'gen-123', 'status': 'completed', 'unsigned_urls': [unsigned_download]},
            )
        if str(request.url) == unsigned_download:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            return httpx.Response(200, content=b'mp4-bytes')
        raise AssertionError(f'Unexpected request: {request.url}')

    async def on_submitted(value):
        submitted_ids.append(value)

    adapter = OpenRouterGeneration(None, httpx.MockTransport(handle), 0, ())
    suffix, data = await adapter.generate(
        VIDEO_CONFIG,
        task(parameters={'duration': 5, 'resolution': '720P', 'ratio': '16:9', 'generate_audio': True}),
        on_submitted,
    )
    assert (suffix, data) == ('mp4', b'mp4-bytes')
    assert submitted_ids == ['gen-123']

    leaked = []

    def evil_handle(request):
        leaked.append(request)
        return httpx.Response(
            202,
            json={'id': 'gen-bad', 'polling_url': 'https://evil.example/api/v1/videos/gen-bad', 'status': 'pending'},
        )

    with pytest.raises(GenerationError) as bad_poll:
        await OpenRouterGeneration(None, httpx.MockTransport(evil_handle), 0, ()).generate(
            VIDEO_CONFIG,
            task(parameters={'duration': 5, 'resolution': '720P', 'ratio': '16:9', 'generate_audio': True}),
            on_submitted,
        )
    assert bad_poll.value.details.stage == 'poll'
    assert submitted_ids == ['gen-123', 'gen-bad']
    assert len(leaked) == 1


async def check_untrusted_polling_url_preserves_task_id_and_recovers_via_configured_endpoint(tmp_path, video_bytes):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_video(configs)
    calls = []
    expected_poll = f'{BASE}/videos/or-bad-poll'

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            return httpx.Response(
                202,
                json={
                    'id': 'or-bad-poll',
                    'polling_url': 'https://evil.example/api/v1/videos/or-bad-poll',
                    'status': 'pending',
                },
            )
        if str(request.url) == expected_poll:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            return httpx.Response(
                200,
                json={'id': 'or-bad-poll', 'status': 'completed', 'urls': [SIGNED_CDN_URL]},
            )
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=video_bytes)
        raise AssertionError(f'Unexpected request: {request.url}')

    first = CreationGeneration(projects, configs)
    first.provider = GenerationProviders(first.store, httpx.MockTransport(handle), 0, ())
    value, pinned, private = prepared(
        first,
        project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    first._launch(value, pinned, private)
    await settled(first)
    job = projects.snapshot(pid).jobs[-1]
    assert job.status == 'failed'
    assert job.externalTaskId == 'or-bad-poll'
    assert job.recovery == 'remote' and job.resumeAllowed
    assert len(calls) == 1
    await first.close()

    reopened = CreationProjects(LocalProjects(tmp_path))
    restarted = CreationGeneration(reopened, ModelConfigs(tmp_path))
    restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(handle), 0, ())
    try:
        await restarted.start()
        await restarted.recover(pid, value['id'])
        await settled(restarted)
        current = reopened.snapshot(pid)
        assert sum(r.method == 'POST' for r in calls) == 1
        assert any(str(r.url) == expected_poll for r in calls)
        assert not any('evil.example' in str(r.url) for r in calls)
        assert current.jobs[-1].status == 'succeeded' and current.jobs[-1].adopted
        assert len(current.results) == len(current.assets) == 1
    finally:
        await restarted.close()


@pytest.mark.anyio
async def test_video_restart_recovery_preserves_polling_url_without_resubmitting(tmp_path_factory, video_bytes):
    for failure_stage in ['submit', 'poll', 'download']:
        tmp_path = tmp_path_factory.mktemp('case')
        await check_video_restart_recovery_preserves_polling_url_without_resubmitting(tmp_path, video_bytes, failure_stage)


async def check_video_restart_recovery_preserves_polling_url_without_resubmitting(tmp_path, video_bytes, failure_stage):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_video(configs)
    regional_poll = 'https://eu.openrouter.ai/api/v1/videos/or-task-99'
    calls, healthy = [], False

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            if failure_stage == 'submit' and not healthy:
                raise httpx.ReadTimeout('unknown', request=request)
            return httpx.Response(202, json={'id': 'or-task-99', 'polling_url': regional_poll, 'status': 'pending'})
        if str(request.url) == regional_poll:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            if failure_stage == 'poll' and not healthy:
                raise httpx.ReadTimeout('poll interrupted', request=request)
            return httpx.Response(200, json={'id': 'or-task-99', 'status': 'completed', 'urls': [SIGNED_CDN_URL]})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            if failure_stage == 'download' and not healthy:
                raise httpx.ReadTimeout('download interrupted', request=request)
            return httpx.Response(200, content=video_bytes)
        raise AssertionError(f'Unexpected request: {request.url}')

    first = CreationGeneration(projects, configs)
    first.provider = GenerationProviders(first.store, httpx.MockTransport(handle), 0, ())
    value, pinned, private = prepared(
        first,
        project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    first._launch(value, pinned, private)
    await settled(first)
    job = projects.snapshot(pid).jobs[-1]
    assert job.recovery == ('review' if failure_stage == 'submit' else 'remote')
    assert job.externalTaskId == (None if failure_stage == 'submit' else 'or-task-99')
    await first.close()

    healthy = True
    reopened = CreationProjects(LocalProjects(tmp_path))
    restarted = CreationGeneration(reopened, ModelConfigs(tmp_path))
    restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(handle), 0, ())
    try:
        await restarted.start()
        await restarted.recover(pid, value['id'])
        await settled(restarted)
        current = reopened.snapshot(pid)
        assert sum(r.method == 'POST' for r in calls) == 1
        assert SECRET not in current.model_dump_json()
        assert 'private-sig' not in current.model_dump_json()
        if failure_stage == 'submit':
            assert not current.assets and not current.jobs[-1].resumeAllowed
        else:
            assert current.jobs[-1].status == 'succeeded' and current.jobs[-1].adopted
            assert len(current.results) == len(current.assets) == 1
            assert any(str(r.url) == regional_poll for r in calls)
    finally:
        await restarted.close()


@pytest.mark.anyio
async def test_ui_and_agent_submit_adopt_and_reopen_video_candidate(audio_bytes, tmp_path_factory, video_bytes):
    for source in ['ui', 'agent']:
        tmp_path = tmp_path_factory.mktemp('case')
        media_project = make_media_project_case(tmp_path, video_bytes, audio_bytes)
        await check_ui_and_agent_submit_adopt_and_reopen_video_candidate(media_project, video_bytes, source)


async def check_ui_and_agent_submit_adopt_and_reopen_video_candidate(media_project, video_bytes, source):
    project, _, assets = media_project
    projects, pid, session = project
    configs = ModelConfigs(projects.local.repository)
    model = save_video(configs)
    spec_id, item_id = uuid4(), uuid4()
    receipt = send(
        projects,
        pid,
        'canvas.createGeneration',
        session=session,
        spec=dict(
            id=spec_id,
            projectId=pid,
            kind='video',
            purpose='generation',
            modelConfigId=model['id'],
            prompt='Raindrops falling across a glowing glass lantern',
            parameters=dict(videoMode='reference', resolution='720P', durationSeconds=6, aspectRatio='16:9', generateAudio=True),
        ),
        item=dict(id=item_id, projectId=pid, kind='video', binding=dict(role='generation', objectRef=dict(id=spec_id))),
        references=[
            dict(
                id=uuid4(),
                projectId=pid,
                targetSpecId=spec_id,
                binding='pinned',
                role='reference',
                order=0,
                source=dict(
                    assetId=assets['img1']['id'],
                    revision=1,
                    fingerprint=assets['img1']['fingerprint'],
                    kind='image',
                ),
            )
        ],
    )
    assert receipt.status == 'applied', receipt
    runner = CreationGeneration(projects, configs)
    calls = []

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            body = json.loads(request.content)
            assert body['model'] == MUSE_VIDEO_MODEL
            assert body['duration'] == 6 and body['resolution'] == '720p' and body['aspect_ratio'] == '16:9'
            assert len(body['input_references']) == 1
            return httpx.Response(202, json={'id': 'or-candidate-1', 'polling_url': f'{BASE}/videos/or-candidate-1', 'status': 'pending'})
        if request.headers['host'] == 'cdn.test':
            return httpx.Response(200, content=video_bytes)
        return httpx.Response(200, json={'id': 'or-candidate-1', 'status': 'completed', 'urls': [SIGNED_CDN_URL]})

    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())
    business = AgentTools(projects, runner, configs)

    async def execute(kind, payload, versions):
        if source == 'agent':
            return await business.execute(
                pid,
                uuid4(),
                session,
                str(uuid4()),
                'execute_command',
                dict(type=kind, payload=payload, expectedVersions=versions),
                [],
                None,
            )
        request = parse_command(dict(commandId=uuid4(), projectId=pid, type=kind, expectedVersions=versions, payload=payload))
        result = await runner.execute(request, session=session) if kind == 'generation.submit' else projects.execute(request, session=session)
        return result.model_dump(mode='json')

    try:
        snapshot = projects.snapshot(pid)
        spec, item = snapshot.generationSpecs[-1], snapshot.canvasItems[-1]
        accepted = await execute(
            'generation.submit',
            dict(specId=str(spec.id), expectedSpecRevision=spec.revision, originItemId=str(item.id), adoptionPolicy='candidate_only'),
            [ver('generation_spec', spec), ver('canvas_item', item)],
        )
        assert accepted['status'] == 'accepted', accepted
        await settled(runner)
        snapshot = projects.snapshot(pid)
        job = snapshot.jobs[-1]
        assert job.status == 'succeeded' and not job.adopted
        assert job.execution.durationSeconds == 6 and job.execution.resolution == '720P'
        adopted = await execute(
            'result.select',
            dict(specId=str(spec.id), resultId=str(snapshot.results[-1].id)),
            [ver('generation_spec', snapshot.generationSpecs[-1]), ver('canvas_item', snapshot.canvasItems[-1])],
        )
        assert adopted['status'] == 'applied', adopted
        snapshot = projects.snapshot(pid)
        assert snapshot.generationSpecs[-1].currentResultId == snapshot.results[-1].id
        with CreationAssets(projects).open_media(pid, job.asset.assetId)[0] as stream:
            assert stream.read() == video_bytes
        assert CreationProjects(LocalProjects(projects.local.repository)).snapshot(pid) == snapshot
        assert sum(r.method == 'POST' for r in calls) == 1
    finally:
        await runner.close()


@pytest.mark.anyio
async def test_failed_status_cancel_and_credential_safety(caplog):
    caplog.set_level(logging.DEBUG, logger='opendirector.integrations.http_settings')
    adapter = OpenRouterGeneration(
        None,
        httpx.MockTransport(lambda _: httpx.Response(200, json={'id': 'or-fail', 'status': 'failed', 'error': 'upstream error'})),
        retry_delays=(),
    )
    with pytest.raises(GenerationError) as failure:
        await adapter.generate(VIDEO_CONFIG, task(externalTaskId='or-fail'), lambda _: None)
    assert failure.value.details.providerStatus == 'failed'

    with pytest.raises(ProjectError) as cancel_error:
        await adapter.cancel(VIDEO_CONFIG, 'or-fail')
    assert cancel_error.value.status == 409 and cancel_error.value.code == 'openrouter_video_cancel'

    def redirect_handle(request):
        assert 'authorization' not in request.headers
        return httpx.Response(302, headers={'location': 'http://127.0.0.1/private', 'x-request-id': SECRET})

    with pytest.raises(GenerationError):
        await OpenRouterGeneration(None, httpx.MockTransport(redirect_handle), retry_delays=()).resume_result(
            VIDEO_CONFIG, 'mp4', SIGNED_CDN_URL
        )
    assert SECRET not in caplog.text


def test_openrouter_error_codes_have_english_localization():
    for code in (
        'openrouter_model',
        'openrouter_output',
        'openrouter_parameters',
        'openrouter_image',
        'openrouter_frames',
        'openrouter_media',
        'openrouter_prompt',
        'openrouter_video_cancel',
    ):
        assert code in ENGLISH_BY_CODE and ENGLISH_BY_CODE[code].strip()
    assert (
        localized_error_for_language('en-US', chinese='模型声明超过 2 MB，未修改配置。', status=422)
        == 'The model declaration exceeds 2 MB. Nothing was changed.'
    )
    assert '/videos/models' in localized_error_for_language(
        'en-US',
        chinese=f'读取模型列表失败（HTTP 404，GET {BASE}/videos/models）：服务地址没有 /videos/models 接口；未修改配置。',
        status=422,
        code='model_list_http_error',
    )


@pytest.mark.anyio
async def test_image_download_recovery_sniffs_actual_format_and_trusted_download_retries(tmp_path_factory, video_bytes):
    await check_image_download_recovery_sniffs_actual_format_and_trusted_download_retries()
    tmp_path = tmp_path_factory.mktemp('case')
    await check_signed_url_preferred_for_credential_free_recovery_and_crash_before_submitted(tmp_path, video_bytes)


async def check_image_download_recovery_sniffs_actual_format_and_trusted_download_retries():
    jpeg_out = make_image_bytes('orange', 'JPEG', (320, 240))
    trusted_url = f'{BASE}/videos/or-retry/content'
    attempts = 0

    def handle(request):
        nonlocal attempts
        attempts += 1
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=jpeg_out)
        assert str(request.url) == trusted_url
        assert request.headers['authorization'] == f'Bearer {SECRET}'
        if attempts == 2:
            return httpx.Response(503, json={'error': {'message': 'temporary'}})
        return httpx.Response(200, content=b'video-bytes')

    adapter = OpenRouterGeneration(None, httpx.MockTransport(handle), 0, (0,))
    suffix, data = await adapter.resume_result(IMAGE_CONFIG, 'png', 'https://cdn.test/recovered')
    assert (suffix, data) == ('jpg', jpeg_out)

    vid_suffix, vid_data = await adapter.resume_result(VIDEO_CONFIG, 'mp4', trusted_url)
    assert (vid_suffix, vid_data) == ('mp4', b'video-bytes')
    assert attempts == 3


async def check_signed_url_preferred_for_credential_free_recovery_and_crash_before_submitted(tmp_path, video_bytes):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_video(configs)
    regional_poll = 'https://us.openrouter.ai/api/v1/videos/or-crash-1'
    calls = []

    def handle(request):
        calls.append(request)
        if str(request.url) == regional_poll:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            return httpx.Response(
                200,
                json={
                    'id': 'or-crash-1',
                    'status': 'completed',
                    'urls': [SIGNED_CDN_URL],
                    'unsigned_urls': ['https://us.openrouter.ai/api/v1/videos/or-crash-1/content'],
                },
            )
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=video_bytes)
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())
    value, pinned, _ = prepared(
        runner,
        project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    value.update(status='running', phase='submit', resumeAllowed=False)
    runner.checkpoint(pid, value, pinned)
    spec = projects.snapshot(pid).generationSpecs[-1]
    assert send(
        projects,
        pid,
        'generationSpec.setPrompt',
        session=project[2],
        versions=[ver('generation_spec', spec)],
        specId=spec.id,
        prompt='Edited prompt after submission',
    ).status == 'applied'
    from opendirector.ports.gateway import gateway
    gateway().write_json(runner._dispatch_path(pid, value['id'], 'dispatch-pending'), {'version': 1})
    cache = gateway().results(pinned, value['id'])
    cache.save_submission({'external_id': 'or-crash-1', 'polling_url': regional_poll})
    assert runner.recovery(value, pinned) == 'remote'

    restarted = CreationGeneration(projects, configs)
    restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(handle), 0, ())
    try:
        await restarted.start()
        await settled(restarted)
        snapshot = projects.snapshot(pid)
        assert snapshot.jobs[-1].status == 'succeeded'
        assert snapshot.jobs[-1].externalTaskId == 'or-crash-1'
        assert sum(r.method == 'POST' for r in calls) == 0
        assert any(str(r.url) == regional_poll for r in calls)
        assert any(r.headers['host'] == 'cdn.test' for r in calls)
    finally:
        await restarted.close()

    cancelled_project = new_project(tmp_path, 'Generation cancel test')
    cancelled_projects, cancelled_pid, _ = cancelled_project
    cancelled_runner = CreationGeneration(cancelled_projects, configs)
    cancelled_value, cancelled_pinned, _ = prepared(
        cancelled_runner,
        cancelled_project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    cancelled_value.update(status='running', phase='submit', resumeAllowed=False)
    cancelled_runner.checkpoint(cancelled_pid, cancelled_value, cancelled_pinned)
    gateway().results(cancelled_pinned, cancelled_value['id']).save_submission(
        {'external_id': 'or-crash-cancel', 'polling_url': regional_poll}
    )
    try:
        await cancelled_runner.cancel(cancelled_pid, cancelled_value['id'], None)
        cancelled_job = cancelled_projects.snapshot(cancelled_pid).jobs[-1]
        assert cancelled_job.status == 'cancelled'
        assert cancelled_job.recovery == 'submit'
    finally:
        await cancelled_runner.close()

    stripped = {**VIDEO_CONFIG, 'apiKey': '', 'authMode': 'none'}
    resumed = await OpenRouterGeneration(None, httpx.MockTransport(handle), 0, ()).resume_result(
        stripped, 'mp4', SIGNED_CDN_URL
    )
    assert resumed == ('mp4', video_bytes)


@pytest.mark.anyio
async def test_url_image_missing_media_type_saves_and_recovers_actual_jpeg_format(tmp_path_factory):
    for fail_first_download in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        await check_url_image_missing_media_type_saves_and_recovers_actual_jpeg_format(tmp_path, fail_first_download)


async def check_url_image_missing_media_type_saves_and_recovers_actual_jpeg_format(tmp_path, fail_first_download):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_image(configs)
    jpeg_out = make_image_bytes('gold', 'JPEG', (320, 240))
    cdn_url = 'https://cdn.test/openrouter/generated-image?sig=img-sig'
    cdn_calls = 0
    post_calls = 0

    def handle(request):
        nonlocal cdn_calls, post_calls
        if request.method == 'POST' and str(request.url) == f'{BASE}/images':
            post_calls += 1
            return httpx.Response(200, json={'data': [{'url': cdn_url}]})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            cdn_calls += 1
            if fail_first_download and cdn_calls == 1:
                return httpx.Response(503, text='temporary')
            return httpx.Response(200, content=jpeg_out)
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())
    value, _, _ = prepared(runner, project, model, kind='image', parameters=dict(size='auto', aspectRatio='16:9'))
    try:
        await runner.start()
        await runner.recover(pid, value['id'])
        await settled(runner)
        snapshot = projects.snapshot(pid)
        if fail_first_download:
            assert snapshot.jobs[-1].status == 'failed'
            assert snapshot.jobs[-1].recovery == 'download'
            assert snapshot.jobs[-1].resumeAllowed
            await runner.recover(pid, value['id'], explicit=True)
            await settled(runner)
            snapshot = projects.snapshot(pid)
        assert snapshot.jobs[-1].status == 'succeeded'
        assert snapshot.jobs[-1].adopted
        assert post_calls == 1
        assert len(snapshot.assets) == 1
        assert snapshot.assets[0].metadata.mimeType == 'image/jpeg'
    finally:
        await runner.close()


@pytest.mark.anyio
async def test_completed_video_signed_url_recovers_after_connection_removed_or_edited(tmp_path_factory, video_bytes):
    for mutation in ['delete', 'edit_url']:
        tmp_path = tmp_path_factory.mktemp('case')
        await check_completed_video_signed_url_recovers_after_connection_removed_or_edited(tmp_path, video_bytes, mutation)


async def check_completed_video_signed_url_recovers_after_connection_removed_or_edited(tmp_path, video_bytes, mutation):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_video(configs)
    post_calls = 0
    poll_calls = 0
    cdn_calls = 0

    def handle(request):
        nonlocal post_calls, poll_calls, cdn_calls
        if request.method == 'POST' and str(request.url) == f'{BASE}/videos':
            post_calls += 1
            return httpx.Response(202, json={'id': 'or-signed-1', 'polling_url': f'{BASE}/videos/or-signed-1', 'status': 'pending'})
        if request.method == 'GET' and str(request.url) == f'{BASE}/videos/or-signed-1':
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            poll_calls += 1
            return httpx.Response(200, json={'id': 'or-signed-1', 'status': 'completed', 'urls': [SIGNED_CDN_URL]})
        if request.headers['host'] == 'cdn.test':
            assert 'authorization' not in request.headers
            cdn_calls += 1
            if cdn_calls == 1:
                return httpx.Response(503, text='temporary')
            return httpx.Response(200, content=video_bytes)
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())
    value, pinned, private = prepared(
        runner,
        project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    try:
        runner._launch(value, pinned, private)
        await settled(runner)
        failed = projects.snapshot(pid).jobs[-1]
        assert failed.status == 'failed'
        assert failed.externalTaskId == 'or-signed-1'
        assert failed.resumeAllowed
        assert post_calls == 1
        assert poll_calls == 1
        assert cdn_calls == 1
    finally:
        await runner.close()

    if mutation == 'delete':
        configs.delete(model['id'])
    else:
        configs.save(
            'video',
            'https://eu.openrouter.ai/api/v1',
            MUSE_VIDEO_MODEL,
            SECRET,
            model['id'],
            connection_type='api',
            protocol='openrouter',
            auth_mode='bearer',
            proxy_mode='direct',
        )

    restarted = CreationGeneration(projects, configs)
    restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(handle), 0, ())
    try:
        await restarted.start()
        await settled(restarted)
        snapshot = projects.snapshot(pid)
        assert snapshot.jobs[-1].status == 'succeeded'
        assert snapshot.jobs[-1].asset is not None
        assert not snapshot.jobs[-1].adopted
        assert snapshot.jobs[-1].externalTaskId == 'or-signed-1'
        assert post_calls == 1
        assert poll_calls == 1
        assert cdn_calls == 2
        assert len(snapshot.results) == 1 and len(snapshot.assets) == 1
    finally:
        await restarted.close()


@pytest.mark.anyio
async def test_completed_video_trusted_content_url_does_not_bypass_removed_connection(tmp_path):
    project = new_project(tmp_path)
    projects, pid, _ = project
    configs = ModelConfigs(tmp_path)
    model = save_video(configs)
    content_url = f'{BASE}/videos/or-trusted-1/content'
    calls = []

    def handle(request):
        calls.append(request)
        if request.method == 'POST' and str(request.url) == f'{BASE}/videos':
            return httpx.Response(202, json={'id': 'or-trusted-1', 'polling_url': f'{BASE}/videos/or-trusted-1', 'status': 'pending'})
        if request.method == 'GET' and str(request.url) == f'{BASE}/videos/or-trusted-1':
            return httpx.Response(200, json={'id': 'or-trusted-1', 'status': 'completed', 'unsigned_urls': [content_url]})
        if str(request.url) == content_url:
            return httpx.Response(503, text='temporary')
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    runner = CreationGeneration(projects, configs)
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(handle), 0, ())
    value, _, _ = prepared(
        runner,
        project,
        model,
        parameters=dict(resolution='720P', durationSeconds=5, aspectRatio='16:9', generateAudio=True),
    )
    try:
        await runner.start()
        await runner.recover(pid, value['id'])
        await settled(runner)
        assert projects.snapshot(pid).jobs[-1].status == 'failed'
    finally:
        await runner.close()

    configs.delete(model['id'])
    before_count = len(calls)
    restarted = CreationGeneration(projects, configs)
    restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(handle), 0, ())
    try:
        await restarted.start()
        await restarted.recover(pid, value['id'], explicit=True)
        await settled(restarted)
        job = projects.snapshot(pid).jobs[-1]
        assert job.status == 'interrupted'
        assert job.recovery == 'review'
        assert not job.resumeAllowed
        assert len(calls) == before_count
    finally:
        await restarted.close()


@pytest.mark.anyio
async def test_trusted_media_redirect_strips_auth_and_blocks_private_targets(caplog):
    png_out = make_image_bytes(fmt='PNG')
    media_url = f'{BASE}/images/media/tok-live-1'
    signed_gcs = 'https://cdn.test/openrouter-generated-media/0?sig=abc'
    seen = []

    def handle(request):
        seen.append((str(request.url), request.headers.get('host'), 'authorization' in request.headers))
        if str(request.url) == media_url:
            assert request.headers['authorization'] == f'Bearer {SECRET}'
            return httpx.Response(302, headers={'location': signed_gcs})
        if request.headers.get('host') == 'cdn.test':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=png_out)
        raise AssertionError(f'Unexpected request: {request.method} {request.url}')

    adapter = OpenRouterGeneration(None, httpx.MockTransport(handle), 0, ())
    assert await adapter.resume_result(IMAGE_CONFIG, 'png', media_url) == ('png', png_out)
    assert seen == [(media_url, 'openrouter.ai', True), (signed_gcs.replace('cdn.test', '93.184.216.34'), 'cdn.test', False)]

    for unsafe_target in ('http://127.0.0.1/private', 'https://127.0.0.1/private', 'https://169.254.169.254/latest'):
        with caplog.at_level(logging.INFO):
            def bad_redirect(request, target=unsafe_target):
                if str(request.url) == media_url:
                    return httpx.Response(302, headers={'location': target, 'x-request-id': SECRET})
                raise AssertionError(f'Blocked redirect must not be fetched: {request.url}')

            with pytest.raises(GenerationError):
                await OpenRouterGeneration(None, httpx.MockTransport(bad_redirect), 0, ()).resume_result(
                    IMAGE_CONFIG, 'png', media_url
                )
        assert SECRET not in caplog.text

    def loop_redirect(request):
        return httpx.Response(302, headers={'location': media_url})

    with pytest.raises(GenerationError):
        await OpenRouterGeneration(None, httpx.MockTransport(loop_redirect), 0, ()).resume_result(
            IMAGE_CONFIG, 'png', media_url
        )
