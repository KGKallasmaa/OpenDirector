from contextlib import contextmanager
from test_model_availability import make_service_case
from test_tool_tasks import make_project_case
import asyncio
import json
import time
from contextlib import contextmanager
from email.parser import BytesParser
from email.policy import default
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from threading import Event, Thread
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from generation_helpers import new_project, prepared
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.application.media_tools.tool_tasks import ToolTasks
from opendirector.application.providers.model_availability import ModelAvailability, generation_request, tool_request
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations.capability_probe import CapabilityProbe
from opendirector.integrations.model_capabilities import read_video_capabilities
from opendirector.integrations.providers import GenerationProviders
from opendirector_api.main import create_app
from test_creation_canvas_service import project as generation_project
from test_model_availability import document, service
from test_tool_native_mask import multipart
from test_tool_tasks import png, project, sound_mp4, upload
from test_video_request_projection import reference, spec, video_config

pytestmark = pytest.mark.cpu


# Video capability acceptance

# Video roles and parameters through real acceptance, HTTP uploads and saved results.


@pytest.fixture(scope='module')
def clip():
    return sound_mp4(5)


@contextmanager
def video_service(clip, mode, *, model='MiniMaxAI/MiniMax-H3', generation_limit=None, generation_contract=None):
    state = {'mode': mode, 'queries': 0, 'posts': [], 'downloads': 0, 'fail_downloads': 0}
    def declaration():
        value = document('video_generation', 'video_to_video', '/v1/videos', 'video',
                         model=model, now=time.time())
        operation = value['models'][0]['operations']['video_generation']
        profile = operation['profiles'][0]
        profile['required_inputs'] = ['video']
        roles = {key: {'support': 'supported'} for key in ('source_video', 'video_noise_mask', 'audio_noise_mask')}
        if state['mode'] == 'reference_only':
            roles = {'reference_video': {'support': 'supported'}}
        if state['mode'] == 'mask_denied':
            roles['audio_noise_mask']['support'] = 'unsupported'
        if state['mode'] == 'h3_old':
            profile['support'] = 'unsupported'
        if state['mode'] == 'h3_unknown':
            profile['support'] = 'unknown'
        route = profile['routes'][0]
        route.update(exposure='enabled', request={'inputs': roles, 'parameters': {}})
        if generation_limit is not None:
            profile.update(id='text_to_video', required_inputs=['text'])
            route['request'] = {'parameters': {
                'num_frames': {'type': 'integer', 'maximum': generation_limit},
                'seconds': {'support': 'unsupported'}, 'duration': {'support': 'unsupported'}}}
        if state['mode'] == 'task_denied':
            route['request']['parameters']['task'] = {'type': 'string', 'enum': ['ref2va']}
        if state['mode'] == 'frames_denied':
            route['request']['parameters']['num_frames'] = {'type': 'integer', 'maximum': 100}
        if state['mode'].startswith('poster_'):
            profile.update(id='image_to_video', required_inputs=['text', 'image'])
            route['request'] = {'inputs': {
                'image': {'support': 'supported', 'min_count': 1, 'max_count': 1},
                'first_frame': {'support': 'supported', 'max_count': 1},
            }, 'parameters': {'num_frames': {'type': 'integer', 'maximum':
                124 if state['mode'] == 'poster_minimum' else int(state['mode'].split('_')[1])}}}
            if state['mode'] == 'poster_minimum':
                route['request']['inputs']['first_frame'] = {'support': 'supported', 'min_count': 2}
        if generation_contract is not None:
            profile.update(id='image_to_video', required_inputs=['text', 'image'])
            route['request'] = generation_contract
        return value
    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_):
            pass
        def reply(self, value, content_type='application/json'):
            payload = value if isinstance(value, bytes) else json.dumps(value).encode()
            self.send_response(200)
            self.send_header('Content-Type', content_type)
            self.send_header('Content-Length', str(len(payload)))
            self.end_headers()
            self.wfile.write(payload)
        def do_GET(self):
            if self.path == '/v1/omni/capabilities':
                state['queries'] += 1
                self.reply(declaration())
            elif self.path.endswith('/content'):
                state['downloads'] += 1
                if state['downloads'] <= state['fail_downloads']:
                    self.send_error(500, 'Download failed')
                    return
                self.reply(clip, 'video/mp4')
            else:
                self.reply({'id': 'remote-video', 'status': 'completed'})
        def do_POST(self):
            assert self.path == '/v1/videos'
            request = httpx.Request('POST', 'http://fixture/v1/videos', headers=dict(self.headers),
                                    content=self.rfile.read(int(self.headers['Content-Length'])))
            state['posts'].append(multipart(request))
            self.reply({'id': 'remote-video', 'status': 'queued'})
    server = ThreadingHTTPServer(('127.0.0.1', 0), Handler)
    worker = Thread(target=server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
    worker.start()
    try:
        yield f'http://127.0.0.1:{server.server_port}/v1', state
    finally:
        server.shutdown()
        server.server_close()
        worker.join()


@pytest.mark.parametrize('model', ['MiniMaxAI/MiniMax-H3', 'FastH3-Omni'])
@pytest.mark.parametrize('seconds,frames,maximum', [
    (4.33, 104, 103), (4.33, 104, 104),
    pytest.param(5, 120, 120, marks=pytest.mark.merge),
    (107 / 24, 107, 107),
])
def test_generation_frame_limit_matches_http_and_saved_execution(generation_project, clip, model, seconds, frames, maximum):
    from generation_helpers import command
    from opendirector.application.creation.creation_generation import CreationGeneration
    from opendirector.integrations.generation_capability_parameters import generation_capability_parameters
    from opendirector.integrations.providers import GenerationProviders
    from test_request_capability_acceptance import submit

    store, pid, session = generation_project
    with video_service(clip, 'generation', model=model, generation_limit=maximum) as (url, state):
        configs = ModelConfigs(store.local.repository)
        config = configs.save('video', url, model, '', connection_type='self_hosted', protocol='vllm_omni', auth_mode='none')
        probe = CapabilityProbe(transport=httpx.HTTPTransport())
        runner = CreationGeneration(store, configs, availability=ModelAvailability(configs, probe))
        runner.provider = GenerationProviders(runner.store, poll_interval=0)
        mode = 'reference' if model == 'FastH3-Omni' else 'first_frame'
        request = command(generation_project, config, parameters={'durationSeconds': seconds, 'videoMode': mode})
        before = store.snapshot(pid)
        try:
            receipt = submit('http', generation_project, runner, probe, request)
            after = store.snapshot(pid)
            assert receipt['status'] == ('accepted' if frames <= maximum else 'rejected'), receipt
            if frames > maximum:
                assert receipt['issues'][0]['code'] == 'capability_unavailable'
                assert receipt['issues'][0]['message'] == '帧数不符合服务要求。'
                assert not after.jobs and not state['posts'] and after.assets == before.assets
                return
            job = after.jobs[0]
            assert job.status == 'succeeded' and len(state['posts']) == 1
            fields, _ = state['posts'][0]
            checked = generation_capability_parameters(config, 'video', job.adapterParameters, video_mode=mode)
            assert fields['num_frames'] == str(checked['num_frames']) == str(job.adapterParameters['num_frames']) == str(frames)
            assert fields['fps'] == str(checked['fps']) == '24'
            assert job.inputSnapshot.spec.parameters.durationSeconds == seconds
            assert job.execution.numFrames == frames
            assert 'seconds' not in checked and 'duration' not in checked
            sent = {**fields, **json.loads(fields['extra_params'])}
            assert {key: str(value) for key, value in checked.items() if key not in {'width', 'height'}} == {
                key: str(value) for key, value in sent.items() if key not in {'model', 'prompt', 'extra_params', '_multipart'}}
            # The returned five-second clip must retain its bytes even for a 4.33-second request.
            assert runner.store.asset(str(pid), str(job.asset.assetId))[0] == clip
            replay = submit('http', generation_project, runner, probe, request)
            assert replay['jobIds'] == receipt['jobIds'] and len(state['posts']) == 1
            assert store.snapshot(pid).jobs == after.jobs
        finally:
            probe.close()


def test_dynamic_poster_checks_124_frames_before_acceptance_and_preserves_execution(clip, tmp_path_factory):
    for maximum in [10, 124]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_dynamic_poster_checks_124_frames_before_acceptance_and_preserves_execution(project, clip, maximum)


def check_dynamic_poster_checks_124_frames_before_acceptance_and_preserves_execution(project, clip, maximum):
    store, pid, session = project
    with video_service(clip, f'poster_{maximum}') as (url, state):
        configs = ModelConfigs(store.local.repository)
        config = configs.save('video', url, 'MiniMaxAI/MiniMax-H3', '', connection_type='self_hosted',
                              protocol='vllm_omni', auth_mode='none')
        picture = png((640, 480))
        source = upload(store, pid, session, 'poster.png', picture)
        value = {'id': str(uuid4()), 'tool': 'dynamic-poster', 'sourceAssetIds': [source],
                 'parameters': {'prompt': 'Animate the light'}, 'modelConfigIds': {'video.first_frame': config['id']}}
        before = store.snapshot(pid)
        probe = CapabilityProbe(transport=httpx.HTTPTransport())
        try:
            with TestClient(create_app(store.local, capability_probe=probe), headers={'X-OpenDirector-Request': '1',
                            'X-OpenDirector-Session': session, 'Accept-Language': 'en-US'}) as client:
                path = f'/api/creation/projects/{pid}/tool-tasks'
                response = client.post(path, json=value)
                if maximum == 10:
                    assert response.status_code == 409, response.text
                    assert response.json() == {'detail': 'Frame count does not meet the service requirements.',
                                               'code': 'capability_unavailable'}
                    assert client.get(path).json()['tasks'] == [] and state['posts'] == []
                    after = store.snapshot(pid)
                    assert after.jobs == before.jobs and after.assets == before.assets
                    return
                assert response.status_code == 202, response.text
                deadline = time.monotonic() + 20
                while time.monotonic() < deadline:
                    task = client.get(path + '/' + value['id']).json()
                    if task['status'] in {'succeeded', 'failed'}:
                        break
                    time.sleep(.02)
                assert task['status'] == 'succeeded', task
                assert len(state['posts']) == 1
                fields, uploads = state['posts'][0]
                checked = task['videoExecution']['requests'][0]
                assert checked['num_frames'] == 124 and checked['fps'] == 24
                sent = {**fields, **json.loads(fields['extra_params'])}
                for key, expected in checked.items():
                    assert str(sent[key]) == str(expected), key
                assert [key for key, _ in uploads] == ['input_reference']
                assert task['parameters']['prompt'] == 'Animate the light'
                assert task['sourceAssetIds'] == [source]
                assert task['modelConfigIds']['video.first_frame'] == config['id']
                assert CreationToolAssets(store).read_bytes(pid, source) == picture
                assert task['outputs'][0]['kind'] == 'video' and task['outputs'][0]['durationMs'] > 0
                assert CreationToolAssets(store).read_bytes(pid, task['outputs'][0]['id'])
                state['mode'] = 'poster_10'
                probe.query(config, manual=True)
                queries = state['queries']
                replay = client.post(path, json=value)
                assert replay.status_code == 202 and replay.json()['id'] == task['id']
                assert replay.json()['videoExecution'] == task['videoExecution']
                assert state['queries'] == queries and len(state['posts']) == 1
                assert len(client.get(path).json()['tasks']) == 1
        finally:
            probe.close()


def test_first_frame_minimum_rejects_before_task_or_http_generation(clip, tmp_path_factory):
    for locale, expected in [
        ('zh-CN', '首帧图片输入数量不足：至少需要 2，当前请求提供 1。'),
        ('en-US', 'Not enough inputs (a first-frame image): at least 2 required; this request provides 1.'),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_first_frame_minimum_rejects_before_task_or_http_generation(project, clip, locale, expected)


def check_first_frame_minimum_rejects_before_task_or_http_generation(project, clip, locale, expected):
    store, pid, session = project
    with video_service(clip, 'poster_minimum') as (url, state):
        configs = ModelConfigs(store.local.repository)
        config = configs.save('video', url, 'MiniMaxAI/MiniMax-H3', '', connection_type='self_hosted',
                              protocol='vllm_omni', auth_mode='none')
        source = upload(store, pid, session, 'poster.png', png((640, 480)))
        before = store.snapshot(pid)
        probe = CapabilityProbe(transport=httpx.HTTPTransport())
        with TestClient(create_app(store.local, capability_probe=probe), headers={
                'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': session,
                'Accept-Language': locale}) as client:
            client.post('/api/model-configs/availability',
                        json={'configIds': [config['id']], 'manual': True}).raise_for_status()
            catalog = next(t for t in client.get('/api/tools').json()['tools'] if t['id'] == 'dynamic-poster')
            assert catalog['available'] is False and catalog['reasonCode'] == 'required_inputs_missing'
            assert catalog['reason'] == '首帧图片输入数量不足：至少需要 2，当前请求提供 1。'
            path = f'/api/creation/projects/{pid}/tool-tasks'
            response = client.post(path, json={'id': str(uuid4()), 'tool': 'dynamic-poster',
                'sourceAssetIds': [source], 'parameters': {'prompt': 'Animate the light'},
                'modelConfigIds': {'video.first_frame': config['id']}})
            assert response.status_code == 409, response.text
            assert response.json() == {'code': 'capability_unavailable', 'detail': expected}
            assert client.get(path).json()['tasks'] == [] and state['posts'] == []
            after = store.snapshot(pid)
            assert after.jobs == before.jobs and after.assets == before.assets


def test_video_edits_check_actual_uploads_before_acceptance(clip, tmp_path_factory):
    for mode, accepted in [
        ('complete', True), ('reference_only', True), ('h3_unknown', True),
        ('mask_denied', False), ('h3_old', False), ('task_denied', False), ('frames_denied', False),
    ]:
        for entry in ['service', 'http']:
            with pytest.MonkeyPatch.context() as monkeypatch:
                tmp_path = tmp_path_factory.mktemp('case')
                project = make_project_case(tmp_path)
                check_video_edits_check_actual_uploads_before_acceptance(project, clip, entry, mode, accepted, monkeypatch)


def check_video_edits_check_actual_uploads_before_acceptance(project, clip, entry, mode, accepted, monkeypatch):
    store, pid, session = project
    with video_service(clip, mode) as (url, state):
        configs = ModelConfigs(store.local.repository)
        config = configs.save('video', url, 'MiniMaxAI/MiniMax-H3', '', connection_type='self_hosted',
                              protocol='vllm_omni', auth_mode='none')
        source = upload(store, pid, session, 'source.mp4', clip)
        value = {'id': str(uuid4()), 'tool': 'video-subtitle-erasure', 'sourceAssetIds': [source],
                 'parameters': {'confirmed': True}, 'modelConfigIds': {'video.edit': config['id']}}
        before = store.snapshot(pid)
        # conftest disables accidental discovery; explicitly enable loopback HTTP.
        probe = CapabilityProbe(transport=httpx.HTTPTransport())
        if entry == 'http':
            pause_publication = mode == 'reference_only'
            publishing, resume = Event(), Event()
            if pause_publication:
                publish = type(store)._publish_intent

                def pause(projects, intent, *, validated_history, prior_records=None):
                    if intent.record.event and intent.record.event.source == 'background':
                        publishing.set()
                        assert resume.wait(10)
                    return publish(projects, intent, validated_history=validated_history,
                                   prior_records=prior_records)

                monkeypatch.setattr(type(store), '_publish_intent', pause)
            with TestClient(create_app(store.local, capability_probe=probe), headers={'X-OpenDirector-Request': '1',
                            'X-OpenDirector-Session': session, 'Accept-Language': 'en-US'}) as client:
                path = f'/api/creation/projects/{pid}/tool-tasks'
                response = client.post(path, json=value)
                assert response.status_code == (202 if accepted else 409), response.text
                if accepted:
                    if pause_publication:
                        try:
                            assert publishing.wait(5)
                            in_flight = client.get(path + '/' + value['id'])
                            assert in_flight.status_code == 200, in_flight.text
                            assert in_flight.json()['status'] == 'running'
                            listed = client.get(path)
                            assert listed.status_code == 200, listed.text
                            assert [task['id'] for task in listed.json()['tasks']] == [value['id']]
                        finally:
                            resume.set()
                    deadline = time.monotonic() + 20
                    while time.monotonic() < deadline:
                        polled = client.get(path + '/' + value['id'])
                        assert polled.status_code == 200, polled.text
                        task = polled.json()
                        if task['status'] in {'succeeded', 'failed'}:
                            break
                        time.sleep(.02)
                    state['mode'] = 'h3_old'
                    calls = state['queries']
                    assert client.post(path, json=value).json()['id'] == task['id']
                    assert state['queries'] == calls  # Accepted replay bypasses discovery.
                else:
                    assert client.get(path).json()['tasks'] == []
                    if mode == 'mask_denied':
                        assert 'audio editing mask' in response.text.lower(), response.text
        else:
            tools = ToolTasks(store.local, configs, CreationToolAssets(store), projects=store,
                              availability=ModelAvailability(configs, probe), poll_interval=0)
            async def run():
                try:
                    if not accepted:
                        with pytest.raises(ProjectError) as error:
                            await tools.submit(pid, value, session)
                        assert error.value.code.startswith('capability_')
                        assert tools.list(pid) == []
                        return None
                    task = await tools.submit(pid, value, session)
                    await asyncio.gather(*tools.jobs.values())
                    result = tools.get(pid, task['id'])
                    state['mode'] = 'h3_old'
                    tools.availability.refresh([config['id']], manual=True)
                    calls = state['queries']
                    replay = await tools.submit(pid, value, session)
                    assert replay['videoExecution'] == result['videoExecution']
                    assert state['queries'] == calls
                    return result
                finally:
                    await tools.close()
                    probe.close()
            task = asyncio.run(run())
        assert state['queries'] >= 1
        if not accepted:
            assert state['posts'] == []
            assert store.snapshot(pid).assets == before.assets
            return
        assert task['status'] == 'succeeded', task.get('error')
        assert len(state['posts']) == len(task['videoExecution']['requests']) == 1
        fields, uploads = state['posts'][0]
        checked = task['videoExecution']['requests'][0]
        sent = {**fields, **json.loads(fields['extra_params'])}
        for key, val in checked.items():
            if key not in {'width', 'height'}:
                assert str(sent[key]) == str(val), key
        assert fields['size'] == f"{checked['width']}x{checked['height']}"
        assert fields['model'] == config['modelId']
        assert [key for key, _ in uploads] == ['source_video', 'video_noise_mask', 'audio_noise_mask']
        assert json.loads(dict(uploads)['audio_noise_mask']) == 0.0
        assert task['sourceAssetIds'] == [source] and task['modelConfigIds']['video.edit'] == config['id']
        assert len(task['outputs']) == 1 and abs(task['outputs'][0]['durationMs'] - 5000) < 300
        assert CreationToolAssets(store).read_bytes(pid, task['outputs'][0]['id'])


@pytest.mark.parametrize('entry', ['service', 'http', 'agent'])
@pytest.mark.parametrize('mode,kind,role,accepted', [
    ('first_frame', 'image', 'first_frame', False),
    ('reference', 'image', 'reference_image', True),
    ('reference', 'video', 'reference_video', False),  # H3 adapter prohibits uploaded reference videos.
])
def test_generation_entries_distinguish_references_from_fixed_or_editing_inputs(
        generation_project, clip, entry, mode, kind, role, accepted):
    from generation_helpers import command
    from opendirector.application.creation.creation_generation import CreationGeneration
    from opendirector.domain.creation.commands import parse_command
    from opendirector.integrations.providers import GenerationProviders
    from test_creation_canvas_service import send, ver
    from test_request_capability_acceptance import submit
    from test_tool_tasks import png
    store, pid, session = generation_project
    configs = ModelConfigs(store.local.repository)
    config = configs.save('video', 'http://video.test/v1', 'MiniMaxAI/MiniMax-H3', '',
                          connection_type='self_hosted', protocol='vllm_omni', auth_mode='none')
    declaration = document('video_generation', 'image_to_video' if kind == 'image' else 'video_to_video',
                           '/v1/videos', 'video', model=config['modelId'])
    route = declaration['models'][0]['operations']['video_generation']['profiles'][0]['routes'][0]
    route.update(exposure='enabled', request={'inputs': {
        'first_frame': {'support': 'unsupported'}, 'source_video': {'support': 'unsupported'},
        'reference_image': {'support': 'supported'}, 'reference_video': {'support': 'supported'}}})
    queries, posts = [], []
    def discover(request):
        queries.append(request)
        return httpx.Response(200, json=declaration)
    def generate(request):
        if request.method == 'POST':
            posts.append(multipart(request))
            return httpx.Response(200, json={'id': 'video-reference', 'status': 'queued'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=clip, headers={'content-type': 'video/mp4'})
        return httpx.Response(200, json={'id': 'video-reference', 'status': 'completed'})
    probe = CapabilityProbe(transport=httpx.MockTransport(discover))
    runner = CreationGeneration(store, configs, availability=ModelAvailability(configs, probe))
    runner.provider = GenerationProviders(runner.store, httpx.MockTransport(generate), poll_interval=0)
    source = upload(store, str(pid), session, 'source.png' if kind == 'image' else 'source.mp4',
                    png((640, 480)) if kind == 'image' else clip)
    try:
        request = command(generation_project, config, references=[source],
                          parameters={'videoMode': mode, 'durationSeconds': 5})
        if mode == 'first_frame':
            ref = store.snapshot(pid).references[0]
            assert send(store, pid, 'reference.update', session=session, versions=[ver('reference', ref)],
                        reference=ref.model_copy(update={'role': 'first_frame'})).status == 'applied'
            snapshot = store.snapshot(pid)
            spec = snapshot.generationSpecs[0]
            item = next(item for item in snapshot.canvasItems if item.id == request.payload.originItemId)
            request = parse_command({**request.model_dump(),
                'expectedVersions': [ver('generation_spec', spec), ver('canvas_item', item)],
                'payload': {**request.payload.model_dump(), 'expectedSpecRevision': spec.revision}})
        receipt = submit(entry, generation_project, runner, probe, request)
        assert receipt['status'] == ('accepted' if accepted else 'rejected'), json.dumps(receipt, ensure_ascii=False)
        assert len(queries) == 1
        snapshot = store.snapshot(pid)
        if accepted:
            assert len(posts) == len(snapshot.jobs) == 1
            job = snapshot.jobs[0]
            assert job.status == 'succeeded', job
            assert str(job.inputSnapshot.references[0].asset.assetId) == source
            assert json.loads(posts[0][0]['extra_params'])['task'] == 'ref2va'
            assert len(posts[0][1]) == 1
        else:
            assert not posts and not snapshot.jobs
            assert role in str(route['request'])
            if kind == 'video':
                assert receipt['issues'][0]['code'] != 'capability_unavailable'
    finally:
        probe.close()


# Video role capabilities

# Selected video routes must prove the purpose of each transmitted input.


def configure_declaration(service, profile='video_to_video', *, inputs=None, support='supported'):
    configs, saved, state, availability = service
    config = video_config(configs, saved)
    state['document'] = document('video_generation', profile, '/v1/videos', 'video',
                                 now=state['clock'], model=config['modelId'], support=support)
    entry = state['document']['models'][0]['operations']['video_generation']['profiles'][0]
    entry['required_inputs'] = ['video'] if profile == 'video_to_video' else ['text', 'image']
    entry['routes'][0]['request'] = {'inputs': inputs or {}}
    entry['routes'][0]['exposure'] = 'enabled'
    return config, entry, availability


def test_catalogue_and_submission_require_the_same_editing_evidence(tmp_path_factory):
    for roles, expected in [
        ({}, 'unknown'),
        ({'source_video': {'support': 'supported'}}, 'unknown'),
        ({key: {'support': 'supported'} for key in ('source_video', 'video_noise_mask', 'audio_noise_mask')}, 'available'),
        ({'audio_noise_mask': {'support': 'unsupported'}}, 'unavailable'),
    ]:
        for actual in [False, True]:
            tmp_path = tmp_path_factory.mktemp('case')
            with make_service_case(tmp_path) as service:
                config, _, availability = configure_declaration(service, inputs=roles)
                availability.prepare(config)
                result = availability.decision(config, tool_request(config, 'video.edit', actual=actual))
                assert result['status'] == expected


def test_roles_on_another_route_do_not_complete_the_selected_request(service):
    config, entry, availability = configure_declaration(service, inputs={'source_video': {'support': 'supported'}})
    entry['routes'].append({**entry['routes'][0], 'path': '/v1/videos/sync', 'request': {'inputs': {
        'video_noise_mask': {'support': 'supported'}, 'audio_noise_mask': {'support': 'supported'}}}})
    availability.prepare(config)
    assert availability.decision(config, tool_request(config, 'video.edit'))['status'] == 'unknown'


def test_reference_image_support_does_not_grant_first_frame(service):
    config, _, availability = configure_declaration(service, 'image_to_video',
        inputs={'reference_image': {'support': 'supported'}, 'first_frame': {'support': 'unsupported'}})
    availability.prepare(config)
    assert availability.decision(config, tool_request(config, 'video.first_frame'))['status'] == 'unavailable'
    request = generation_request(config, spec('reference'), [reference('image')])
    assert availability.decision(config, request)['status'] == 'available'


def test_reference_and_edit_source_video_have_independent_support(tmp_path_factory):
    for reference_support, source_support, reference_status, edit_status in [
        ('supported', 'unsupported', 'available', 'unavailable'),
        ('unsupported', 'supported', 'unavailable', 'available'),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            config, _, availability = configure_declaration(service, inputs={
                'reference_video': {'support': reference_support}, 'source_video': {'support': source_support},
                'video_noise_mask': {'support': 'supported'}, 'audio_noise_mask': {'support': 'supported'}})
            availability.prepare(config)
            request = generation_request(config, spec('reference'), [reference('video')])
            assert availability.decision(config, request)['status'] == reference_status
            assert availability.decision(config, tool_request(config, 'video.edit'))['status'] == edit_status


def test_explicit_h3_profile_refusal_keeps_its_existing_meaning(service):
    config, entry, availability = configure_declaration(service)
    entry['support'] = 'unsupported'
    availability.prepare(config)
    result = availability.decision(config, tool_request(config, 'video.edit', actual=True))
    assert result['status'] == 'unavailable' and result['reasonCode'] == 'profile_unsupported'


def test_reference_video_cannot_supply_editing_roles(tmp_path_factory):
    for missing in ['source_video', 'video_noise_mask', 'audio_noise_mask']:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            roles = {key: {'support': 'supported'} for key in
                     ('reference_video', 'source_video', 'video_noise_mask', 'audio_noise_mask') if key != missing}
            config, _, availability = configure_declaration(service, inputs=roles)
            availability.prepare(config)
            assert availability.decision(config, tool_request(config, 'video.edit'))['status'] == 'unknown'


def test_catalogue_checks_the_known_tool_input_counts(tmp_path_factory):
    for extra in [
        {'source_video': {'support': 'supported', 'min_count': 2}},
        {'audio_noise_mask': {'support': 'supported', 'max_count': 0}},
        {'reference_audio': {'support': 'supported', 'min_count': 1}},
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            roles = {key: {'support': 'supported'} for key in ('source_video', 'video_noise_mask', 'audio_noise_mask')}
            config, _, availability = configure_declaration(service, inputs={**roles, **extra})
            availability.prepare(config)
            assert availability.decision(config, tool_request(config, 'video.edit'))['status'] == 'unavailable'


def test_unknown_profile_still_enforces_known_input_limits(service):
    config, entry, availability = configure_declaration(service,
        inputs={'audio_noise_mask': {'support': 'unsupported'}})
    entry['support'] = 'unknown'
    availability.prepare(config)
    assert availability.decision(config, tool_request(config, 'video.edit', actual=True))['status'] == 'unavailable'


# Video capabilities

CAPS = {'outputs': [
    {'resolution': '540P', 'durations': [3, 5], 'width': 960, 'height': 540},
    {'resolution': '720P', 'durations': [5, 7], 'width': 1280, 'height': 720}],
    'defaultResolution': '720P', 'defaultDuration': 7, 'dimensionStep': 2}


def model_payload(**changes):
    return {'kind': 'video', 'url': 'http://model.test/v1', 'modelId': 'custom-video',
            'connectionType': 'self_hosted', 'protocol': 'vllm_omni', 'authMode': 'bearer',
            'apiKey': 'test-secret', 'videoAdapter': 'standard', 'videoCapabilities': CAPS, **changes}


@contextmanager
def make_api_case(tmp_path):
    store = LocalProjects(tmp_path)
    with TestClient(create_app(store), headers={'X-OpenDirector-Request': '1'}) as client:
        yield client, store


@pytest.fixture
def api(tmp_path):
    with make_api_case(tmp_path) as value:
        yield value


def test_capabilities_survive_restart_and_blank_secret_update_and_omission(api):
    client, store = api
    saved = client.post('/api/model-configs', json=model_payload()).json()
    assert saved['inputRules']['profile'] == 'standard-video'
    assert saved['videoCapabilities'] == CAPS
    assert 'test-secret' not in json.dumps(saved)
    assert ModelConfigs(store.repository).list() == [saved]
    patch = model_payload(apiKey='')
    del patch['videoCapabilities']
    del patch['videoAdapter']
    updated = client.patch('/api/model-configs/' + saved['id'], json=patch).json()
    assert updated == saved
    assert ModelConfigs(store.repository).resolve(saved['id'], 'video')['apiKey'] == 'test-secret'
    reset = client.patch('/api/model-configs/' + saved['id'], json=model_payload(apiKey='', videoCapabilities=None)).json()
    assert reset['inputRules']['outputResolutions'] == []


def test_invalid_contracts_preserve_saved_configuration_and_hide_secrets(tmp_path_factory):
    for changes in [
        {'videoCapabilities': {**CAPS, 'defaultDuration': 6}},
        {'videoCapabilities': {**CAPS, 'outputs': [*CAPS['outputs'], CAPS['outputs'][0]]}},
        {'videoCapabilities': {**CAPS, 'outputs': [{'resolution': 'AUTO', 'durations': [5]}]}},
        {'videoCapabilities': {**CAPS, 'outputs': [{'resolution': '720P', 'durations': [7], 'width': 1280}]}},
        {'videoCapabilities': {**CAPS, 'outputs': [{'resolution': '720P', 'durations': [True]}]}},
        {'videoCapabilities': {**CAPS, 'outputs': [{'resolution': '720P', 'durations': [61]}]}},
        {'videoAdapter': 'fasth3', 'videoCapabilities': {**CAPS, 'dimensionStep': 32}},
        {'videoAdapter': 'fasth3', 'videoCapabilities': {**CAPS, 'outputs': [{'resolution': '480P', 'durations': [31]}], 'defaultResolution': 'auto', 'defaultDuration': 31, 'dimensionStep': 32}},
        {'videoAdapter': 'fasth3_dual', 'videoCapabilities': {**CAPS, 'outputs': [{'resolution': '480P', 'durations': [20]}], 'defaultResolution': 'auto', 'defaultDuration': 20, 'dimensionStep': 32}},
        {'kind': 'image'}, {'protocol': 'volcengine'},
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_api_case(tmp_path) as api:
            client, store = api
            assert client.post('/api/model-configs', json=model_payload()).status_code == 200
            before = (store.state_dir / 'models.json').read_bytes()
            response = client.post('/api/model-configs', json=model_payload(**changes))
            assert response.status_code in {400, 422}
            assert 'test-secret' not in response.text
            assert (store.state_dir / 'models.json').read_bytes() == before


def test_legacy_alias_is_pinned_while_new_unknown_model_does_not_become_fasth3(tmp_path):
    configs = ModelConfigs(tmp_path)
    old = {'id': str(uuid4()), 'kind': 'video', 'url': 'http://model.test/v1', 'modelId': 'my-alias',
           'apiKey': '', 'connectionType': 'self_hosted', 'protocol': 'vllm_omni', 'authMode': 'none'}
    configs.path.write_text(json.dumps({'version': 1, 'models': [old]}))
    before = configs.path.read_bytes()
    loaded = configs.list()[0]
    assert loaded['videoAdapter'] == 'fasth3'
    assert loaded['inputRules']['profile'] == 'fasth3-omni'
    assert configs.path.read_bytes() == before
    new = configs.save('video', old['url'], old['modelId'], '', connection_type='self_hosted')
    assert new['inputRules']['profile'] == 'standard-video'
    assert new['inputRules']['outputResolutions'] == []


def prepare(tmp_path, resolution='720P', seconds=7, *, explicit=True):
    project = new_project(tmp_path)
    configs = ModelConfigs(tmp_path)
    public = configs.save('video', 'http://model.test/v1', 'custom-video', 'test-secret',
        connection_type='self_hosted', auth_mode='bearer', video_adapter='standard', video_capabilities=CAPS)
    runner = CreationGeneration(project[0], configs)
    parameters = dict(videoMode='first_frame', **({} if explicit else {'aspectRatio': '16:9'}))
    if explicit: parameters.update(resolution=resolution, durationSeconds=seconds)
    task, _, config = prepared(runner, project, public, parameters=parameters, prompt='山间日出')
    return runner.store, task, config


def test_custom_contract_reaches_generic_wire_without_fasth3_sampling_fields(tmp_path_factory):
    for explicit in [True, False]:
        tmp_path = tmp_path_factory.mktemp('case')
        check_custom_contract_reaches_generic_wire_without_fasth3_sampling_fields(tmp_path, explicit)


def check_custom_contract_reaches_generic_wire_without_fasth3_sampling_fields(tmp_path, explicit):
    store, task, config = prepare(tmp_path, explicit=explicit)
    assert task['parameters']['size'] == '1280x720'
    assert task['parameters']['duration'] == 7
    posts = []
    def handle(request):
        if request.method == 'POST':
            parts = BytesParser(policy=default).parsebytes(('Content-Type: ' + request.headers['content-type'] + '\r\n\r\n').encode() + request.content)
            fields = {part.get_param('name', header='content-disposition'): part.get_content() for part in parts.iter_parts()}
            assert fields['seconds'] == '7'
            assert fields['size'] == '1280x720'
            assert not {'extra_params', 'num_frames', 'fps', 'guidance_scale', 'num_inference_steps'} & fields.keys()
            posts.append(request)
            return httpx.Response(200, json={'id': 'one-job'})
        return httpx.Response(200, content=b'video') if request.url.path.endswith('/content') else httpx.Response(200, json={'id': 'one-job', 'status': 'completed'})
    async def run():
        async def submitted(value): assert value == 'one-job'
        provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0)
        assert await provider.generate(config, task, submitted) == ('mp4', b'video')
        assert await provider.generate(config, {**task, 'externalTaskId': 'one-job'}, submitted) == ('mp4', b'video')
    asyncio.run(run())
    assert len(posts) == 1


def test_invalid_duration_resolution_pair_never_accepts_a_task(tmp_path):
    with pytest.raises(ProjectError, match='时长与分辨率组合'):
        prepare(tmp_path, '540P', 7)
    assert not list(tmp_path.glob('projects/*/tasks/*.json'))


def test_explicit_automatic_resolution_does_not_apply_custom_default_size(tmp_path):
    _, task, _ = prepare(tmp_path, resolution='auto')
    assert task['parameters']['duration'] == 7
    assert 'size' not in task['parameters']
    assert 'resolution' not in task['parameters']


def test_read_service_declaration_requires_exact_model_and_explicit_valid_schema():
    for declaration, accepted in [
        ({'id': 'custom-video', 'videoCapabilities': CAPS}, True),
        ({'id': 'custom-video'}, False),
        ({'id': 'other-video', 'videoCapabilities': CAPS}, False),
        ({'id': 'custom-video', 'videoCapabilities': {**CAPS, 'defaultDuration': 60}}, False),
    ]:
        check_read_service_declaration_requires_exact_model_and_explicit_valid_schema(declaration, accepted)


def check_read_service_declaration_requires_exact_model_and_explicit_valid_schema(declaration, accepted):
    calls = []
    def handle(request):
        assert request.headers['authorization'] == 'Bearer test-secret'
        calls.append((request.method, request.url.path))
        return httpx.Response(200, json={'data': [declaration]})
    result = read_video_capabilities(model_payload(), httpx.MockTransport(handle))
    if accepted: assert asyncio.run(result) == CAPS
    else:
        with pytest.raises(ProjectError): asyncio.run(result)
    assert calls == [('GET', '/v1/models')]


def test_discovery_uses_saved_key_only_for_its_original_address_and_never_saves(api, monkeypatch):
    client, store = api
    saved = client.post('/api/model-configs', json=model_payload()).json()
    before = (store.state_dir / 'models.json').read_bytes()
    async def read(config):
        assert config['apiKey'] == 'test-secret'
        return CAPS
    monkeypatch.setattr('opendirector.application.providers.model_catalog.read_video_capabilities', read)
    payload = {**model_payload(apiKey=''), 'configId': saved['id'], 'source': 'service'}
    response = client.post('/api/model-configs/capabilities', json=payload)
    assert response.status_code == 200 and response.json()['videoCapabilities'] == CAPS
    assert 'test-secret' not in response.text
    assert client.post('/api/model-configs/capabilities', json={**payload, 'url': 'http://different.test/v1'}).status_code == 400
    assert (store.state_dir / 'models.json').read_bytes() == before


def test_preset_preview_supports_aliased_fasth3_without_network_or_credentials(api):
    client, _ = api
    response = client.post('/api/model-configs/capabilities', json={**model_payload(apiKey='', videoAdapter='fasth3'), 'source': 'preset'})
    assert response.status_code == 200
    caps = response.json()['videoCapabilities']
    assert [item['resolution'] for item in caps['outputs']] == ['480P', '768P']
    assert caps['dimensionStep'] == 32
