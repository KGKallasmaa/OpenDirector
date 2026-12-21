from test_creation_canvas_service import make_project_case
import asyncio
import base64
import io
import json
import socket
from email import policy
from email.parser import BytesParser
from pathlib import Path
from uuid import UUID, uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from generation_helpers import command, prepared, settled
from generation_helpers import command as generation_command
from opendirector.agent.tools import AgentTools
from opendirector.application.creation.creation_canvas import asset_ref
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.library.creation_assets import CreationAssets
from opendirector.application.library.voice_library import VoiceLibrary
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.creation.generation import ResolvedReference, validate_generation
from opendirector.domain.creation.models import ModelConfigPublic
from opendirector.domain.generation import GenerationError
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.capabilities import ImageRequest, SpeechRequest
from opendirector.domain.voices import voice_library_capabilities
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations import providers
from opendirector.integrations.generation_capability_parameters import generation_capability_parameters
from opendirector.integrations.model_adapters import MinimaxSpeech, OpenAISpeech, adapter_for
from opendirector.integrations.providers import GenerationProviders
from opendirector.integrations.reference_inputs import generation_references
from opendirector_api.main import create_app
from PIL import Image
from test_creation_assets import import_asset, ref
from test_creation_canvas_service import media, project, send, ver
from test_creation_generation_service import anyio_backend
from test_moss import mp3
from test_voice_library import Configs

pytestmark = pytest.mark.cpu


# Minimax speech

# MiniMax T2A wire contract and real MP3 persistence with mocked provider HTTP.


URL = 'https://api.minimax.cn/v1'
RESULT = 'https://93.184.215.14/speech.mp3?signature=fixture-result-signature'
SECRET = 'minimax-test-key'
VOICE = 'Chinese (Mandarin)_Reliable_Executive'
CONFIG = dict(kind='audio', url=URL, modelId='speech-2.8-hd', apiKey=SECRET,
              protocol='openai', connectionType='api', authMode='bearer')
SUCCESS = dict(base_resp={'status_code': 0, 'status_msg': 'success'}, data={'audio': RESULT, 'status': 2})
VOICES = dict(base_resp={'status_code': 0}, system_voice=[
    {'voice_id': VOICE, 'voice_name': 'Narrator'}, {'voice_id': 'Santa_Claus ', 'voice_name': 'Santa Claus'},
])


def make_context_case(project, tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('audio', URL, CONFIG['modelId'], SECRET, protocol='openai')
    return project, configs, saved


@pytest.fixture
def context(project, tmp_path):
    return make_context_case(project, tmp_path)


def runner_for(context, handle):
    project, configs, _ = context
    runner = CreationGeneration(project[0], configs)
    transport = httpx.MockTransport(handle)
    runner.provider = GenerationProviders(runner.store, transport, retry_delays=(0, 0))
    runner.voices = VoiceLibrary(configs, transport)
    return runner


def selection(saved, voice=VOICE):
    return dict(voice=voice, voiceSelection=dict(voiceId=voice, name='Narrator', source='builtin',
        hasReferenceAudio=False, connectionId=saved['inputRules']['voiceLibrary']['connectionId']))


def test_official_models_have_read_only_voice_library_and_shared_rules():
    for model in ['speech-2.8-hd', 'speech-2.8-turbo', 'speech-2.6-hd',
        'speech-2.6-turbo', 'speech-02-hd', 'speech-02-turbo', 'speech-01-hd', 'speech-01-turbo']:
        config = {**CONFIG, 'modelId': model, 'url': URL + '/'}
        rules = input_rules(config)
        assert isinstance(adapter_for(config), MinimaxSpeech)
        assert rules['profile'] == 'minimax-speech'
        assert rules['voiceRequired'] and rules['referencesAllowed'] is False
        assert rules['maxPromptCharacters'] == 3000 and rules['allowedKinds'] == []
        library = rules['voiceLibrary']
        assert library['provider'] == 'minimax'
        assert not library['supportsUploadedVoices'] and not library['canDelete']
        assert not library['requiresReferenceAudio'] and not library['requiresTranscript']


def test_other_services_and_lookalikes_keep_the_generic_adapter():
    for patch in [
        {'url': 'https://api.minimax.cn.evil.test/v1'}, {'url': 'https://api.minimax.io/v1'},
        {'url': 'http://api.minimax.cn/v1'}, {'url': 'https://api.minimax.cn:8443/v1'},
        {'url': 'https://api.minimax.cn/v2'},
        {'connectionType': 'self_hosted'},
    ]:
        config = {**CONFIG, **patch}
        assert isinstance(adapter_for(config), OpenAISpeech)
        assert input_rules(config)['profile'] != 'minimax-speech'


def test_unknown_official_model_is_rejected():
    for entry in [input_rules, adapter_for]:
        with pytest.raises(ProjectError) as failure:
            entry({**CONFIG, 'modelId': 'speech-2.8-unknown'})
        assert failure.value.code == 'minimax_speech_model'


def test_unknown_official_model_has_no_voice_library(context):
    _, configs, saved = context
    config = {**configs.resolve(saved['id'], 'audio'), 'modelId': 'speech-2.8-unknown'}
    assert voice_library_capabilities(config) is None
    library = VoiceLibrary(Configs(config), httpx.MockTransport(
        lambda _: pytest.fail('unsupported model reached the voice provider')))
    with pytest.raises(ProjectError) as failure:
        library.list(saved['id'])
    assert failure.value.code == 'voice_library_unsupported'
    with pytest.raises(ProjectError) as failure:
        library.validate_selection(config, VOICE, selection(saved)['voiceSelection'])
    assert failure.value.code == 'voice_connection_changed'


def test_unknown_model_save_is_localized_and_atomic(tmp_path_factory):
    for locale, message in [
        ('zh-CN', '不支持该 MiniMax 语音型号，请选择预设中的型号。'),
        ('en-US', 'Unsupported MiniMax speech model. Choose a model from the preset.'),
    ]:
        for batch in [False, True]:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            context = make_context_case(project, tmp_path)
            project, configs, _ = context
            before = configs.path.read_bytes()
            payload = {**CONFIG, 'modelId': 'speech-2.8-unknown'}
            if batch:
                payload['modelIds'] = ['speech-2.8-hd', payload.pop('modelId')]
            with TestClient(create_app(project[0].local), headers={
                'X-OpenDirector-Request': '1', 'Accept-Language': locale,
            }) as client:
                response = client.post('/api/model-configs' + ('/batch' if batch else ''), json=payload)
            assert response.status_code == 422
            assert response.json()['detail'] == message
            assert configs.path.read_bytes() == before


def test_system_voices_preserve_ids_and_account_scope(tmp_path_factory):
    for page_size in [None, 1]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        context = make_context_case(project, tmp_path)
        check_system_voices_preserve_ids_and_account_scope(context, page_size)


def check_system_voices_preserve_ids_and_account_scope(context, page_size):
    project, configs, saved = context
    calls = []
    def handle(request):
        calls.append(request)
        assert request.method == 'POST' and str(request.url) == URL + '/get_voice'
        assert json.loads(request.content) == {'voice_type': 'system'}
        assert request.headers['authorization'] == 'Bearer ' + SECRET
        return httpx.Response(200, json=VOICES)
    library = VoiceLibrary(configs, httpx.MockTransport(handle))
    listed = library.list(saved['id'], page_size=page_size)
    assert listed['capabilities']['acceptsTranscript'] is False
    assert [voice['voiceId'] for voice in listed['voices']] == [VOICE, 'Santa_Claus ']
    assert listed['nextCursor'] is None
    assert all(voice['compatible'] and voice['source'] == 'builtin' and not voice['canDelete']
               and voice['previewUrl'] is None for voice in listed['voices'])
    private = configs.resolve(saved['id'], 'audio')
    library.validate_selection(private, 'Santa_Claus ', listed['voices'][1])
    with pytest.raises(ProjectError) as failure:
        library.validate_selection(private, VOICE, {**listed['voices'][0], 'connectionId': 'stale'})
    assert failure.value.code == 'voice_connection_changed'
    with pytest.raises(ProjectError) as failure:
        library.create(saved['id'], b'', filename='voice.wav', name='Test')
    assert failure.value.code == 'voice_model_unsupported'
    with pytest.raises(ProjectError) as failure:
        library.delete(saved['id'], VOICE, listed['connectionId'])
    assert failure.value.code == 'voice_delete_unsupported'
    assert len(calls) == 2
    assert SECRET not in json.dumps(saved) + json.dumps(listed)
    business = AgentTools(project[0], None, configs)
    business.voices = library
    assert asyncio.run(business.execute(project[1], uuid4(), project[2], 'voice-list', 'voice_list',
        {'modelConfigId': saved['id']}, [], None)) == listed


def test_voice_library_rejects_malformed_catalog(tmp_path_factory):
    for body in [{}, {'base_resp': {'status_code': False}, 'system_voice': []},
        {'base_resp': {'status_code': 0}, 'system_voice': None},
        {'base_resp': {'status_code': 0}, 'system_voice': [{'voice_id': '../voice'}]},
        {'base_resp': {'status_code': 0}, 'system_voice': [VOICES['system_voice'][0]] * 2}]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        context = make_context_case(project, tmp_path)
        check_voice_library_rejects_malformed_catalog(context, body)


def check_voice_library_rejects_malformed_catalog(context, body):
    _, configs, saved = context
    library = VoiceLibrary(configs, httpx.MockTransport(lambda _: httpx.Response(200, json=body)))
    with pytest.raises(ProjectError) as failure:
        library.list(saved['id'])
    assert failure.value.code == 'voice_provider_protocol'


def test_voice_library_error_does_not_echo_provider_secrets(context):
    _, configs, saved = context
    body = {'base_resp': {'status_code': 1004, 'status_msg': SECRET + RESULT}}
    library = VoiceLibrary(configs, httpx.MockTransport(lambda _: httpx.Response(200, json=body)))
    with pytest.raises(ProjectError) as failure:
        library.list(saved['id'])
    assert failure.value.code == 'voice_provider_error'
    assert SECRET not in str(failure.value) and 'fixture-result-signature' not in str(failure.value)


@pytest.mark.anyio
async def test_resume_result_honors_download_retry_budget():
    for retry_delays, attempts in [((), 1), ((0,), 2), ((0, 0), 3)]:
        await check_resume_result_honors_download_retry_budget(retry_delays, attempts)


async def check_resume_result_honors_download_retry_budget(retry_delays, attempts):
    calls = []

    def handle(request):
        calls.append(request.method)
        raise httpx.ReadTimeout('download outage', request=request)

    provider = GenerationProviders(None, httpx.MockTransport(handle), retry_delays=retry_delays)
    with pytest.raises(GenerationError) as failure:
        await provider.resume_result(CONFIG, 'mp3', RESULT)
    assert failure.value.details.stage == 'download'
    assert calls == ['GET'] * attempts


@pytest.mark.anyio
async def test_exact_wire_request_checkpoint_and_credential_free_download(mp3):
    for voice in [VOICE, 'Santa_Claus ']:
        await check_exact_wire_request_checkpoint_and_credential_free_download(mp3, voice)


async def check_exact_wire_request_checkpoint_and_credential_free_download(mp3, voice):
    calls, checkpoints = [], []
    async def ready(suffix, url):
        checkpoints.append((suffix, url))
    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            assert str(request.url) == URL + '/t2a_v2'
            assert request.headers['authorization'] == 'Bearer ' + SECRET
            assert json.loads(request.content) == dict(model='speech-2.8-hd', text='🎙' * 3000,
                stream=False, voice_setting={'voice_id': voice}, audio_setting={'format': 'mp3'}, output_format='url')
            return httpx.Response(200, json=SUCCESS)
        assert checkpoints == [('mp3', RESULT)]
        assert str(request.url) == RESULT and 'authorization' not in request.headers
        return httpx.Response(200, content=mp3)
    adapter = adapter_for(CONFIG, httpx.MockTransport(handle))
    result = await adapter.speech(CONFIG, SpeechRequest('🎙' * 3000, voice), result_ready=ready)
    assert result.data == mp3 and result.suffix == 'mp3'
    assert [call.method for call in calls] == ['POST', 'GET']


@pytest.mark.anyio
async def test_malformed_or_incomplete_submission_is_unknown_and_never_reposted():
    for body in [{}, {'base_resp': {'status_code': False}, 'data': SUCCESS['data']},
        {'base_resp': {'status_code': 0}, 'data': None},
        {'base_resp': {'status_code': 0}, 'data': {'audio': RESULT, 'status': 1}},
        {'base_resp': {'status_code': 0}, 'data': {'audio': 'file:///tmp/voice.mp3', 'status': 2}},
        {'base_resp': {'status_code': 0}, 'data': {'audio': '494433', 'status': 2}}]:
        await check_malformed_or_incomplete_submission_is_unknown_and_never_reposted(body)


async def check_malformed_or_incomplete_submission_is_unknown_and_never_reposted(body):
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(200, json=body)
    with pytest.raises(GenerationError) as failure:
        await MinimaxSpeech(httpx.MockTransport(handle)).speech(CONFIG, SpeechRequest('Read this', VOICE))
    assert failure.value.details.category == 'submission_unknown'
    assert len(calls) == 1 and calls[0].method == 'POST'


@pytest.mark.anyio
async def test_http_200_provider_errors_are_safe_and_not_retried():
    for code, category in [(1004, 'authentication'), (1008, 'quota'),
        (1002, 'rate_limit'), (2013, 'input'), (2054, 'input'), (1026, 'input'), (1001, 'temporary')]:
        await check_http_200_provider_errors_are_safe_and_not_retried(code, category)


async def check_http_200_provider_errors_are_safe_and_not_retried(code, category):
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(200, json={'base_resp': {'status_code': code, 'status_msg': SECRET + RESULT},
                                        'trace_id': 'trace-fixture-1'})
    with pytest.raises(GenerationError) as failure:
        await MinimaxSpeech(httpx.MockTransport(handle)).speech(CONFIG, SpeechRequest('Read this', VOICE))
    details = failure.value.details
    assert details.category == category and details.providerCode == str(code)
    assert details.requestId == 'trace-fixture-1' and len(calls) == 1
    assert SECRET not in details.model_dump_json() and 'fixture-result-signature' not in details.model_dump_json()


@pytest.mark.anyio
async def test_submission_timeout_never_reposts():
    calls = []
    def handle(request):
        calls.append(request)
        raise httpx.ReadTimeout('unknown acceptance', request=request)
    with pytest.raises(GenerationError) as failure:
        await MinimaxSpeech(httpx.MockTransport(handle)).speech(CONFIG, SpeechRequest('Read this', VOICE))
    assert failure.value.details.category == 'submission_unknown' and len(calls) == 1


@pytest.mark.anyio
async def test_direct_adapter_rejects_invalid_inputs_without_http():
    for text, voice in [('', VOICE), (' \n', VOICE), ('Read this', None),
        ('Read this', 'bad\nvoice'), ('Read this', ' '), ('x' * 3001, VOICE)]:
        await check_direct_adapter_rejects_invalid_inputs_without_http(text, voice)


async def check_direct_adapter_rejects_invalid_inputs_without_http(text, voice):
    adapter = MinimaxSpeech(httpx.MockTransport(lambda _: pytest.fail('invalid input reached HTTP')))
    with pytest.raises(ProjectError):
        await adapter.speech(CONFIG, SpeechRequest(text, voice))


@pytest.mark.anyio
async def test_result_download_rejects_private_addresses():
    for url in ['http://127.0.0.1/voice.mp3', 'http://169.254.169.254/latest/meta-data/',
                                     'http://[::1]/voice.mp3']:
        await check_result_download_rejects_private_addresses(url)


async def check_result_download_rejects_private_addresses(url):
    adapter = MinimaxSpeech(httpx.MockTransport(lambda _: pytest.fail('private destination reached HTTP')))
    with pytest.raises(GenerationError):
        await adapter.download(CONFIG, url)


def test_preflight_rejects_input_before_http_or_job(tmp_path_factory):
    for prompt, voice, code in [('Read this', None, 'minimax_speech_voice'),
        ('🎙' * 3001, VOICE, 'minimax_speech_text')]:
        for source in ['ui', 'agent']:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            context = make_context_case(project, tmp_path)
            check_preflight_rejects_input_before_http_or_job(context, source, prompt, voice, code)


def check_preflight_rejects_input_before_http_or_job(context, source, prompt, voice, code):
    project, _, saved = context
    runner = runner_for(context, lambda _: pytest.fail('invalid input reached HTTP'))
    request = command(project, saved, prompt=prompt, parameters=selection(saved, voice) if voice else {})
    before = project[0].snapshot(project[1])
    receipt = runner.prepare(request, session=project[2], source=source)
    assert receipt.status == 'rejected' and receipt.issues[0].code == code
    assert not receipt.jobIds and project[0].snapshot(project[1]) == before
    assert runner.prepare(request, session=project[2], source=source) == receipt


def test_reference_boundaries_reject_even_context_only_inputs(tmp_path_factory):
    for transmission in ['content', 'context_only']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        context = make_context_case(project, tmp_path)
        check_reference_boundaries_reject_even_context_only_inputs(context, transmission)


def check_reference_boundaries_reject_even_context_only_inputs(context, transmission):
    project, _, saved = context
    store, pid, session = project
    asset = CreationToolAssets(store).import_file(str(pid), str(uuid4()), 'note.md', b'Reference words', session)
    runner = runner_for(context, lambda _: pytest.fail('references reached HTTP'))
    request = command(project, saved, parameters=selection(saved))
    snapshot = store.snapshot(pid)
    spec = next(item for item in snapshot.generationSpecs if item.id == request.payload.specId)
    reference = ResolvedReference(referenceId=uuid4(), role='reference', asset=asset_ref(snapshot.assets[0]),
        metadata=snapshot.assets[0].metadata, transmission=transmission)
    with pytest.raises(ValueError, match='参考'):
        validate_generation(spec, ModelConfigPublic.model_validate(saved), (reference,))
    with pytest.raises(ProjectError) as failure:
        generation_references(runner.store, dict(kind='audio', projectId=str(pid), prompt='Read this',
            referenceIds=[asset['id']], parameters={}), CONFIG)
    assert failure.value.code == 'minimax_speech_reference' and not store.snapshot(pid).jobs


def test_http_receipt_replay_switches_language_without_changing_storage(tmp_path_factory):
    for prompt, voice, code, english, chinese in [
        ('Read this', None, 'minimax_speech_voice',
         'Choose a voice available to your MiniMax account from the voice library.',
         '请从音色库选择 MiniMax 账户可用的音色。'),
        ('🎙' * 3001, VOICE, 'minimax_speech_text',
         'Enter the text to read aloud, up to 3,000 characters.',
         '请填写需要朗读的文本，且不超过 3,000 个字符。'),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        context = make_context_case(project, tmp_path)
        project, _, saved = context
        store, pid, session = project
        request = command(project, saved, prompt=prompt, parameters=selection(saved, voice) if voice else {})
        headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': session}
        path = f'/api/creation/projects/{pid}'
        with TestClient(create_app(store.local), headers=headers) as client:
            response = client.post(path + '/commands', json=request.model_dump(mode='json'), headers={'Accept-Language': 'en-US'})
            assert response.status_code == 200
            receipt = response.json()
            assert receipt['issues'][0]['code'] == code
            assert receipt['issues'][0]['message'] == english
            assert client.get(path + f'/receipts/{request.commandId}', headers={'Accept-Language': 'en-US'}).json() == receipt
            localized = client.get(path + f'/receipts/{request.commandId}', headers={'Accept-Language': 'zh-CN'}).json()
            assert localized['issues'][0]['message'] == chinese
            assert localized == store.receipt(pid, request.commandId).model_dump(mode='json')
            assert not store.snapshot(pid).jobs


@pytest.mark.anyio
async def test_real_mp3_snapshot_adoption_replay_and_reopen(mp3, tmp_path_factory):
    for source in ['ui', 'agent']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        context = make_context_case(project, tmp_path)
        await check_real_mp3_snapshot_adoption_replay_and_reopen(context, mp3, source)


async def check_real_mp3_snapshot_adoption_replay_and_reopen(context, mp3, source):
    project, _, saved = context
    store, pid, session = project
    calls = []
    def handle(request):
        calls.append(request)
        if request.url.path == '/v1/get_voice': return httpx.Response(200, json=VOICES)
        if request.method == 'POST': return httpx.Response(200, json=SUCCESS)
        return httpx.Response(200, content=mp3)
    runner = runner_for(context, handle)
    try:
        request = command(project, saved, prompt='Read this', parameters=selection(saved, 'Santa_Claus '))
        receipt = await runner.execute(request, session=session, source=source)
        assert receipt.status == 'accepted'
        await settled(runner)
        snapshot = store.snapshot(pid)
        [job] = snapshot.jobs
        assert job.status == 'succeeded' and job.adopted
        assert job.inputSnapshot.spec.parameters.voice == job.execution.voice == 'Santa_Claus '
        assert job.execution.format == 'mp3'
        assert job.adapterParameters == dict(voice='Santa_Claus ', format='mp3', output_format='url', stream=False)
        [asset] = snapshot.assets
        assert asset.metadata.mimeType == 'audio/mpeg' and asset.metadata.durationSeconds > 0
        stream, _ = CreationAssets(store).open_media(pid, asset.id)
        with stream: assert stream.read() == mp3
        assert await runner.execute(request, session=session, source=source) == receipt
        assert sum(call.url.path == '/v1/t2a_v2' for call in calls) == 1
        assert SECRET not in snapshot.model_dump_json() and 'fixture-result-signature' not in snapshot.model_dump_json()
    finally:
        await runner.close()
    assert CreationProjects(LocalProjects(store.local.repository)).snapshot(pid) == snapshot


@pytest.mark.anyio
@pytest.mark.parametrize('configuration_change', ['deleted', 'changed', 'retired'])
async def test_failed_download_recovers_after_model_removal_without_resubmitting(context, mp3, monkeypatch, configuration_change):
    project, configs, saved = context
    store, pid, session = project
    calls, healthy = [], False
    def handle(request):
        calls.append(request)
        if request.url.path == '/v1/get_voice': return httpx.Response(200, json=VOICES)
        if request.method == 'POST': return httpx.Response(200, json=SUCCESS)
        assert str(request.url) == RESULT and 'authorization' not in request.headers
        if not healthy: raise httpx.ReadTimeout('download outage', request=request)
        return httpx.Response(200, content=mp3)
    first = runner_for(context, handle)
    try:
        first._launch(*prepared(first, project, saved, prompt='Read this', parameters=selection(saved)))
        await settled(first)
        [failed] = store.snapshot(pid).jobs
        assert failed.recovery == 'download' and failed.resumeAllowed
        assert not store.snapshot(pid).assets
    finally:
        await first.close()
    if configuration_change == 'deleted':
        configs.delete(saved['id'])
    elif configuration_change == 'retired':
        monkeypatch.setattr('opendirector.domain.input_rules.MINIMAX_SPEECH_MODELS', frozenset())
        monkeypatch.setattr('opendirector.domain.voices.MINIMAX_SPEECH_MODELS', frozenset())
    else:
        configs.save('audio', 'https://changed.test/v1', 'tts-1', 'different-key', saved['id'], protocol='openai')
    healthy = True
    reopened = CreationProjects(LocalProjects(store.local.repository))
    restarted = runner_for(((reopened, pid, session), configs, saved), handle)
    try:
        await restarted.start()
        await settled(restarted)
        snapshot = reopened.snapshot(pid)
        assert snapshot.jobs[0].id == failed.id and snapshot.jobs[0].status == 'succeeded'
        assert len(snapshot.assets) == len(snapshot.results) == 1
        assert sum(call.url.path == '/v1/t2a_v2' for call in calls) == 1
    finally:
        await restarted.close()


@pytest.mark.anyio
@pytest.mark.parametrize('configuration_change', ['deleted', 'changed', 'retired'])
@pytest.mark.parametrize('destination', ['private', 'dns', 'redirect'])
async def test_recovery_keeps_public_download_checks(context, mp3, monkeypatch, configuration_change, destination):
    project, configs, saved = context
    store, pid, _ = project
    calls, recovering = [], False
    url = 'http://127.0.0.1/private' if destination == 'private' else 'https://cdn.test/speech.mp3'
    monkeypatch.setattr(socket, 'getaddrinfo', lambda host, port, **kwargs: [
        (socket.AF_INET, socket.SOCK_STREAM, 6, '',
         ('127.0.0.1' if recovering and destination == 'dns' else '93.184.215.14', port)),
    ])
    def handle(request):
        calls.append(request)
        if request.url.path == '/v1/get_voice': return httpx.Response(200, json=VOICES)
        if request.method == 'POST':
            return httpx.Response(200, json={**SUCCESS, 'data': {'audio': url, 'status': 2}})
        if not recovering: raise httpx.ReadTimeout('download outage', request=request)
        if destination == 'redirect' and request.url.path != '/private':
            return httpx.Response(302, headers={'Location': 'http://127.0.0.1/private'})
        return httpx.Response(200, content=mp3)
    first = runner_for(context, handle)
    try:
        first._launch(*prepared(first, project, saved, prompt='Read this', parameters=selection(saved)))
        await settled(first)
        [job] = store.snapshot(pid).jobs
        assert job.recovery == 'download'
    finally:
        await first.close()
    if configuration_change == 'deleted':
        configs.delete(saved['id'])
    elif configuration_change == 'retired':
        monkeypatch.setattr('opendirector.domain.input_rules.MINIMAX_SPEECH_MODELS', frozenset())
        monkeypatch.setattr('opendirector.domain.voices.MINIMAX_SPEECH_MODELS', frozenset())
    else:
        configs.save('audio', 'https://changed.test/v1', 'tts-1', 'different-key', saved['id'], protocol='openai')
    recovering = True
    before = len(calls)
    restarted = runner_for(context, handle)
    try:
        await restarted.start()
        await settled(restarted)
        snapshot = store.snapshot(pid)
        assert snapshot.jobs[0].errorDetails.category == 'protocol'
        assert snapshot.jobs[0].errorDetails.stage == 'download'
        assert len(calls) - before == (1 if destination == 'redirect' else 0)
        assert all(call.url.host == '93.184.215.14' and 'authorization' not in call.headers
                   for call in calls if call.method == 'GET')
        assert not snapshot.assets and not snapshot.results
        assert sum(call.url.path == '/v1/t2a_v2' for call in calls) == 1
    finally:
        await restarted.close()


@pytest.mark.anyio
async def test_invalid_mp3_never_publishes_an_asset(context):
    project, _, saved = context
    def handle(request):
        if request.url.path == '/v1/get_voice': return httpx.Response(200, json=VOICES)
        if request.method == 'POST': return httpx.Response(200, json=SUCCESS)
        return httpx.Response(200, content=b'ID3not-decodable-mp3')
    runner = runner_for(context, handle)
    try:
        await runner.execute(command(project, saved, parameters=selection(saved)), session=project[2])
        await settled(runner)
        snapshot = project[0].snapshot(project[1])
        assert snapshot.jobs[0].status == 'failed' and not snapshot.assets and not snapshot.results
    finally:
        await runner.close()


# Minimax image

IMAGE_RESULT = 'https://93.184.215.14/output.png'
MODELS = ('MiniMax-H3-Image', 'MiniMax-H3-Image-Highspeed')
HEIF = Path(__file__).resolve().parents[2] / 'fixtures' / 'heif'


def png(color):
    buffer = io.BytesIO()
    Image.new('RGB', (128, 128), color).save(buffer, format='PNG')
    return buffer.getvalue()


def test_self_hosted_h3_aspect_ratios_are_frozen_and_sent(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_self_hosted_h3_aspect_ratios_are_frozen_and_sent(project, monkeypatch)
    check_self_hosted_h3_mentions_use_uploaded_image_order()


def check_self_hosted_h3_aspect_ratios_are_frozen_and_sent(project, monkeypatch):
    projects, pid, session = project
    configs = ModelConfigs(projects.local.repository)
    url = 'http://gpu-box:18152/v1'
    saved = configs.save('image', url, MODELS[0], 'fixture-key', protocol='openai',
                         connection_type='self_hosted', auth_mode='bearer')
    outputs = [
        ('1:1', '1024x1024'), ('1:1', '2048x2048'), ('1:1', '4096x4096'),
        ('3:2', '1536x1024'), ('2:3', '1024x1536'), ('4:3', '1600x1200'),
        ('3:4', '1200x1600'), ('16:9', '1920x1080'), ('9:16', '1080x1920'),
        ('21:9', '2240x960'),
    ]
    rules = saved['inputRules']
    assert [(output['aspectRatio'], output['size']) for output in rules['imageOutputs']] == outputs
    image = png('blue')
    asset, _, _ = import_asset(project, 'source.png', image)
    bounded = providers.bounded

    async def small_asset_limit(response, *, stage, secrets=(), limit=len(image)):
        return await bounded(response, stage=stage, secrets=secrets, limit=limit)

    monkeypatch.setattr(providers, 'MAX_ASSET_BYTES', len(image))
    monkeypatch.setattr(providers, 'bounded', small_asset_limit)
    calls = []

    def respond(request):
        assert request.headers['authorization'] == 'Bearer fixture-key'
        if request.url.path == '/v1/images/edits':
            message = BytesParser(policy=policy.default).parsebytes(
                b'Content-Type: ' + request.headers['content-type'].encode() + b'\r\n\r\n' + request.content)
            fields = {part.get_param('name', header='content-disposition'): part.get_payload(decode=True)
                      for part in message.iter_parts()}
            assert fields['image'] == image
            assert fields['prompt'].decode() == '生成测试'
            calls.append((request.url.path, fields['size'].decode()))
        else:
            calls.append((request.url.path, json.loads(request.content)['size']))
        return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(image).decode()}]})

    async def run():
        runner = CreationGeneration(projects, configs)
        runner.provider = GenerationProviders(runner.store, httpx.MockTransport(respond))
        try:
            for ratio, size in outputs:
                edit = ratio == '9:16' or size == '4096x4096'
                params = {'aspectRatio': ratio}
                if size in {'2048x2048', '4096x4096'}:
                    params['size'] = size
                command = generation_command(project, saved, parameters=params,
                                             references=[asset.id] if edit else [])
                source = 'agent' if edit else 'ui'
                receipt = await runner.execute(command, session=session, source=source)
                assert receipt.status == 'accepted', receipt
                await asyncio.gather(*(worker.future for worker in list(runner.jobs.values())))
                job = runner.get_job(pid, receipt.jobIds[0])
                assert job.status == 'succeeded', (ratio, calls, job.errorDetails)
                assert job.execution.size == size
                assert calls[-1] == ('/v1/images/' + ('edits' if edit else 'generations'), size)
        finally:
            await runner.close()

    asyncio.run(run())
    assert len(calls) == len(outputs)
    hosted = configs.save('image', url, MODELS[0], 'fixture-key', protocol='openai')
    assert hosted['inputRules']['profile'] == 'compatible'


def check_self_hosted_h3_mentions_use_uploaded_image_order():
    first, second, instructions = map(str, (uuid4(), uuid4(), uuid4()))
    config = {'kind': 'image', 'url': 'http://gpu-box:18152/v1', 'modelId': MODELS[0],
              'protocol': 'openai', 'connectionType': 'self_hosted'}
    overrides = {
        first: (png('red'), {'id': first, 'name': '上一轮编辑提示词.png', 'type': 'image/png', 'fingerprint': 'fixture'}),
        second: (png('blue'), {'id': second, 'name': '另一轮编辑提示词.png', 'type': 'image/png', 'fingerprint': 'fixture'}),
        instructions: ('保留背景。'.encode(), {'id': instructions, 'name': '说明.md', 'type': 'text/plain', 'fingerprint': 'fixture'}),
    }
    content = [
        {'type': 'text', 'text': '编辑'},
        {'type': 'reference', 'assetId': second, 'name': '旧节点标题.png'},
        {'type': 'text', 'text': '，按照'},
        {'type': 'reference', 'assetId': instructions, 'name': '说明.md'},
        {'type': 'text', 'text': '保留'},
        {'type': 'reference', 'assetId': first, 'name': '另一个旧节点标题.png'},
        {'type': 'text', 'text': '的主体。'},
    ]
    task = {'kind': 'image', 'projectId': 'fixture', 'prompt': '用户输入',
            'promptContent': content, 'referenceIds': [second, instructions, first]}

    prepared = generation_references(None, task, config, overrides=overrides)

    assert prepared['prompt'] == '编辑第1张参考图，按照［参考2：说明.md］保留第2张参考图的主体。\n\n参考2：说明.md\n保留背景。'
    assert [entry['assetId'] for entry in prepared['manifest']] == [second, instructions, first]
    assert [base64.b64decode(uri.split(',', 1)[1]) for uri in prepared['images']] == [overrides[second][0], overrides[first][0]]


def test_image_generation_and_ordered_edits(tmp_path_factory):
    for model in MODELS:
        tmp_path = tmp_path_factory.mktemp('case')
        check_image_generation_and_ordered_edits(tmp_path, model)


def check_image_generation_and_ordered_edits(tmp_path, model):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('image', URL, model, 'test-key', protocol='openai')
    assert saved['inputRules']['maxImages'] == 16
    config = configs.resolve(saved['id'], 'image')
    first, second = png('red'), png('blue')
    calls = []
    checkpoints = []

    def respond(request):
        if request.method == 'GET':
            assert 'authorization' not in request.headers
            return httpx.Response(200, content=first)
        assert request.headers['authorization'] == 'Bearer test-key'
        assert request.extensions['timeout']['read'] == 600
        body = json.loads(request.content)
        assert body['model'] == model and body['output_format'] == 'png'
        calls.append((request.url.path, body))
        return httpx.Response(200, json={'data': [{'url': IMAGE_RESULT}]})

    class Store:
        def asset(self, owner, asset_id):
            data = {'first': first, 'second': second}[asset_id]
            return data, dict(id=asset_id, name=asset_id + '.png', type='image/png',
                              width=128, height=128, fingerprint='test-fingerprint')

    async def ready(suffix, url):
        checkpoints.append((suffix, url))

    async def run():
        transport = httpx.MockTransport(respond)
        provider = GenerationProviders(Store(), transport)
        task = dict(kind='image', projectId='project', prompt='A portrait',
                    referenceIds=['first', 'second'], parameters={'size': '2720x1536'})
        assert await provider.generate(config, task, None, result_ready=ready) == ('png', first)
        assert await provider.resume_result(config, 'png', IMAGE_RESULT) == ('png', first)
        adapter = adapter_for(config, transport)
        assert (await adapter.image(config, ImageRequest('A landscape', 1024, 1024))).data == first
        assert (await adapter.image(config, ImageRequest('Combine', 1024, 1024, first, references=(second,)))).data == first

    asyncio.run(run())
    assert checkpoints == [('png', IMAGE_RESULT)]
    assert [path for path, _ in calls] == ['/v1/images/edits', '/v1/images/generations', '/v1/images/edits']
    assert calls[0][1]['size'] == '2720x1536'
    expected = [{'image_url': 'data:image/png;base64,' + base64.b64encode(data).decode()} for data in (first, second)]
    assert calls[0][1]['images'] == calls[2][1]['images'] == expected
    adapter = adapter_for(config)
    projections = [
        generation_capability_parameters(config, 'image', {'size': '2720x1536'}, has_images=True),
        adapter.image_parameters(1024, 1024, has_images=False),
        adapter.image_parameters(1024, 1024, has_images=True),
    ]
    actual = [{key: value for key, value in body.items() if key not in {'model', 'prompt', 'images'}}
              for _, body in calls]
    checked = [{key: value for key, value in item.items() if key not in {'width', 'height'}}
               for item in projections]
    assert checked == actual


def test_unsupported_auxiliary_image_is_not_silently_dropped(tmp_path_factory):
    for field in ['mask', 'reference']:
        tmp_path = tmp_path_factory.mktemp('case')
        check_unsupported_auxiliary_image_is_not_silently_dropped(tmp_path, field)


def check_unsupported_auxiliary_image_is_not_silently_dropped(tmp_path, field):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('image', URL, MODELS[0], 'test-key', protocol='openai')
    config = configs.resolve(saved['id'], 'image')
    calls = []

    def respond(request):
        calls.append(request.method)
        return (httpx.Response(200, content=png('blue')) if request.method == 'GET'
                else httpx.Response(200, json={'data': [{'url': IMAGE_RESULT}]}))

    adapter = adapter_for(config, httpx.MockTransport(respond))
    with pytest.raises(ProjectError) as failure:
        asyncio.run(adapter.image(config, ImageRequest('Edit', 128, 128, png('red'), **{field: png('blue')})))
    assert failure.value.code == 'image_input_mask'
    assert calls == []


def test_submission_timeout_does_not_retry(tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('image', URL, MODELS[0], 'test-key', protocol='openai')
    config = configs.resolve(saved['id'], 'image')
    calls = []

    def timeout(request):
        calls.append(request.method)
        raise httpx.ReadTimeout('timed out')

    adapter = adapter_for(config, httpx.MockTransport(timeout))
    with pytest.raises(GenerationError) as failure:
        asyncio.run(adapter.image(config, ImageRequest('A landscape', 1024, 1024)))
    assert failure.value.details.category == 'submission_unknown'
    assert calls == ['POST']


def test_mixed_heif_edits_share_original_assets_and_frozen_order(tmp_path_factory):
    for source in ['ui', 'agent']:
        for model in MODELS:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            check_mixed_heif_edits_share_original_assets_and_frozen_order(project, model, source)


def check_mixed_heif_edits_share_original_assets_and_frozen_order(project, model, source):
    projects, pid, session = project
    configs = ModelConfigs(projects.local.repository)
    saved = configs.save('image', URL, model, 'fixture-key', protocol='openai')
    inputs = [('oriented.heif', (HEIF / 'oriented.heif').read_bytes()), ('red.png', png('red')),
              ('oriented.heic', (HEIF / 'oriented.heic').read_bytes())]
    for fmt in ('JPEG', 'WEBP'):
        output = io.BytesIO()
        Image.new('RGB', (128, 128), 'green').save(output, fmt)
        inputs.append((f'green.{fmt.lower()}', output.getvalue()))
    assets = [import_asset(project, name, data)[0] for name, data in inputs]
    target, spec = media(project, kind='image')
    spec = spec.model_copy(update={'prompt': 'Combine in reference order', 'modelConfigId': UUID(saved['id'])})
    assert send(projects, pid, 'generationSpec.update', session=session,
        versions=[ver('generation_spec', spec)], spec=spec).status == 'applied'
    for index, asset in enumerate(assets):
        spec = projects.snapshot(pid).generationSpecs[-1]
        target = projects.snapshot(pid).canvasItems[-1]
        receipt = send(projects, pid, 'reference.add', session=session,
            versions=[ver('generation_spec', spec), ver('canvas_item', target)], reference=dict(id=uuid4(), projectId=pid,
                targetSpecId=spec.id, binding='pinned', source=ref(asset), order=index))
        assert receipt.status == 'applied', receipt
    calls = []
    result = png('purple')

    def respond(request):
        if request.method == 'GET':
            return httpx.Response(200, content=result)
        assert request.url.path == '/v1/images/edits'
        calls.append(json.loads(request.content))
        return httpx.Response(200, json={'data': [{'url': IMAGE_RESULT}]})

    async def run():
        transport = httpx.MockTransport(respond)
        runner = CreationGeneration(projects, configs)
        runner.provider = GenerationProviders(runner.store, transport)
        try:
            snapshot = projects.snapshot(pid)
            spec, target = snapshot.generationSpecs[-1], snapshot.canvasItems[-1]
            command = parse_command(dict(commandId=uuid4(), projectId=pid, type='generation.submit',
                expectedVersions=[ver('generation_spec', spec), ver('canvas_item', target)],
                payload=dict(specId=spec.id, expectedSpecRevision=spec.revision, originItemId=target.id)))
            receipt = await runner.execute(command, session=session, source=source)
            assert receipt.status == 'accepted', receipt
            await asyncio.gather(*(job.future for job in list(runner.jobs.values())))
            snapshot = projects.snapshot(pid)
            job = snapshot.jobs[0]
            assert job.status == 'succeeded' and job.adopted, job
            assert [r.asset for r in job.inputSnapshot.references] == [ref(asset) for asset in assets]
            assert len(snapshot.results) == 1
            assert (await runner.execute(command, session=session, source=source)) == receipt
            with runner.assets.open_media(pid, snapshot.results[0].asset.assetId)[0] as stream:
                assert stream.read() == result
            config = configs.resolve(saved['id'], 'image')
            adapter = adapter_for(config, transport)
            assert (await adapter.image(config, ImageRequest('Combine', 1024, 1024,
                inputs[0][1], references=tuple(data for _, data in inputs[1:])))).data == result
        finally:
            await runner.close()

    asyncio.run(run())
    expected = [{'image_url': f'data:{asset.metadata.mimeType};base64,' + base64.b64encode(data).decode()}
                for asset, (_, data) in zip(assets, inputs)]
    assert len(calls) == 2
    assert calls[0]['images'] == calls[1]['images'] == expected


def test_heif_reference_limits_reject_before_provider_request(tmp_path_factory):
    for invalid in ['corrupt', 'small', 'edge', 'ratio', 'count', 'bytes']:
        tmp_path = tmp_path_factory.mktemp('case')
        check_heif_reference_limits_reject_before_provider_request(tmp_path, invalid)


def check_heif_reference_limits_reject_before_provider_request(tmp_path, invalid):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('image', URL, MODELS[0], 'fixture-key', protocol='openai')
    config = configs.resolve(saved['id'], 'image')
    data = (HEIF / 'oriented.heic').read_bytes()
    references = ()
    if invalid == 'corrupt':
        data = data[:100]
    elif invalid in {'small', 'edge', 'ratio'}:
        output = io.BytesIO()
        Image.new('RGB', {'small': (127, 128), 'edge': (8193, 2048), 'ratio': (128, 513)}[invalid]).save(output, 'HEIF')
        data = output.getvalue()
    elif invalid == 'count':
        references = (data,) * 16
    elif invalid == 'bytes':
        # Each valid file fits, but their Base64 JSON exceeds the request budget.
        data += b'\0' * (25 * 1024 * 1024)
        references = (data,)

    def unexpected(request):
        pytest.fail('Invalid input reached the provider')

    with pytest.raises(ProjectError) as failure:
        asyncio.run(adapter_for(config, httpx.MockTransport(unexpected)).image(config,
            ImageRequest('Combine', 1024, 1024, data, references=references)))
    assert failure.value.status == (413 if invalid == 'bytes' else 422)
