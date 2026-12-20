from test_model_availability import make_service_case
from test_tool_tasks import make_project_case
import asyncio
import base64
import hashlib
import json
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from copy import deepcopy
from dataclasses import replace
from datetime import datetime, timezone
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.application.media_tools.tool_tasks import ToolTasks
from opendirector.application.providers.model_availability import (
    ModelAvailability,
    generation_request,
    requests_for,
    tool_request,
)
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers import capability_contract as contract
from opendirector.domain.providers.omni_capabilities import ParameterConstraint, RequestConstraints
from opendirector.domain.providers.request_constraints import constraint_failure, input_details
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations import capability_probe
from opendirector.integrations.capability_probe import CapabilityProbe, identity
from opendirector.integrations.model_adapters import capabilities_of
from PIL import Image
from pydantic import ValidationError
from test_model_availability import NOW, document, private, service
from test_tool_native_mask import multipart
from test_tool_tasks import configure, png, project, upload

pytestmark = pytest.mark.cpu


# Capability contract integration

# Shared names select adapter requests; they never authorize a whole deployment.


def config(kind, protocol='openai'):
    return {'kind': kind, 'protocol': protocol, 'url': 'http://models.test/proxy/v1',
            'modelId': 'demo'}


def test_shared_candidates_keep_the_adapters_request():
    for actual in [False, True]:
        for capability, kind, protocol, operation, profile, path, output in [
        ('text.chat', 'agent', 'openai', 'chat', 'text_response', '/chat/completions', 'text'),
        ('image.generate', 'image', 'openai', 'image_generation', 'text_to_image', '/images/generations', 'image'),
        ('image.edit', 'image', 'openai', 'image_edit', 'image_to_image', '/images/edits', 'image'),
        ('image.cutout', 'image', 'openai', 'image_edit', 'image_to_image', '/images/edits', 'image'),
        ('video.generate', 'video', 'vllm_omni', 'video_generation', 'text_to_video', '/videos', 'video'),
        ('video.first_frame', 'video', 'vllm_omni', 'video_generation', 'image_to_video', '/videos', 'video'),
        ('video.edit', 'video', 'vllm_omni', 'video_generation', 'video_to_video', '/videos', 'video'),
        ('audio.speech', 'audio', 'openai', 'speech', 'text_to_speech', '/audio/speech', 'audio'),
        ('audio.music', 'audio', 'vllm_omni_music', 'speech', 'lyrics_to_music', '/audio/speech', 'audio'),
    ]:
            request = tool_request(config(kind, protocol), capability, actual=actual)
            assert (request.operation, request.profile, request.path, request.output, request.method) == (
                operation, profile, '/proxy/v1' + path, output, 'POST')


def test_an_absent_shared_candidate_is_not_replaced_by_a_local_mapping(monkeypatch):
    monkeypatch.delitem(contract.BY_CAPABILITY, 'video.first_frame')
    assert tool_request(config('video', 'vllm_omni'), 'video.first_frame') is None


def test_a_matching_profile_under_another_operation_is_not_selected(monkeypatch):
    monkeypatch.setitem(contract.BY_CAPABILITY, 'video.first_frame', (('image_edit', 'image_to_video'),))
    assert tool_request(config('video', 'vllm_omni'), 'video.first_frame') is None


def test_required_roles_are_read_from_the_shared_contract():
    for capability in ['video.first_frame', 'video.edit']:
        with pytest.MonkeyPatch.context() as monkeypatch:
            check_required_roles_are_read_from_the_shared_contract(monkeypatch, capability)


def check_required_roles_are_read_from_the_shared_contract(monkeypatch, capability):
    calls = []
    original = contract.required_roles_for

    def read(value):
        calls.append(value)
        return original(value)

    monkeypatch.setattr(contract, 'required_roles_for', read)
    request = tool_request(config('video', 'vllm_omni'), capability)
    assert calls == [capability]
    assert request.required_roles == frozenset(original(capability))


def test_a_shared_candidate_cannot_add_an_adapter_request():
    for kind, protocol, capability in [
        ('video', 'volcengine', 'video.first_frame'),
        ('audio', 'openai', 'audio.music'),
        ('audio', 'vllm_omni_music', 'audio.speech'),
        ('audio', 'openai', 'audio.effect'),
    ]:
        assert tool_request(config(kind, protocol), capability) is None


def test_editing_support_does_not_grant_a_cutout_adapter():
    ordinary = {**config('image'), 'modelId': 'gpt-image-1'}
    rgba = {**config('image'), 'modelId': 'Qwen/Qwen-Image-2.1', 'connectionType': 'self_hosted'}
    assert contract.candidates_for('image.cutout') == ()
    assert 'image.cutout' not in capabilities_of(ordinary)
    assert 'image.edit' in capabilities_of(ordinary)
    assert 'image.cutout' in capabilities_of(rgba)
    assert tool_request(rgba, 'image.cutout', actual=True).profile == 'image_to_image'


def test_deployment_summary_does_not_grant_a_different_selected_model(service):
    configs, _, state, availability = service
    saved = configs.save('image', 'http://models.test/v1', 'selected', '', connection_type='self_hosted')
    private = configs.resolve(saved['id'], saved['kind'])
    raw = document('image_edit', 'image_to_image', '/v1/images/edits', 'image',
                   model='selected', support='unsupported', now=state['clock'])
    other = deepcopy(raw['models'][0])
    other['id'] = 'other'
    operation = other['operations']['image_edit']
    operation['support'] = operation['profiles'][0]['support'] = 'supported'
    operation['profiles'][0]['routes'][0]['exposure'] = 'enabled'
    raw['models'].append(other)
    state['document'] = raw
    assert contract.resolve(raw)['capabilities']['image.edit'] == 'available'
    availability.prepare(private)
    assert availability.decision(private, tool_request(private, 'image.edit'))['status'] == 'unavailable'


def test_catalogue_and_submission_check_counts_on_the_actual_route(tmp_path_factory):
    for actual in [False, True]:
        for capability, scenario, status, reason in [
        ('video.first_frame', 'minimum_two', 'unavailable', 'required_inputs_missing'),
        ('video.first_frame', 'maximum_zero', 'unavailable', 'input_count_exceeded'),
        ('video.first_frame', 'complete', 'available', None),
        ('video.edit', 'complete', 'available', None),
        ('video.edit', 'split_routes', 'unknown', 'input_contract_unknown'),
        ('video.first_frame', 'missing_roles', 'unknown', 'input_contract_unknown'),
    ]:
            tmp_path = tmp_path_factory.mktemp('case')
            with make_service_case(tmp_path) as service:
                check_catalogue_and_submission_check_counts_on_the_actual_route(service, capability, scenario, status, reason, actual)


def check_catalogue_and_submission_check_counts_on_the_actual_route(
        service, capability, scenario, status, reason, actual):
    configs, _, state, availability = service
    saved = configs.save('video', 'http://models.test/proxy/v1', 'MiniMaxAI/MiniMax-H3', '',
                         protocol='vllm_omni', connection_type='self_hosted')
    private = configs.resolve(saved['id'], 'video')
    request = tool_request(private, capability, actual=actual)
    raw = document(request.operation, request.profile, request.path, 'video',
                   model=saved['modelId'], now=state['clock'])
    profile = raw['models'][0]['operations'][request.operation]['profiles'][0]
    roles = {role: {'support': 'supported'} for role in request.required_roles}
    route = profile['routes'][0]
    route.update(exposure='enabled', request={'inputs': roles})
    if scenario == 'minimum_two':
        roles['first_frame']['min_count'] = 2
    elif scenario == 'maximum_zero':
        roles['first_frame']['max_count'] = 0
    elif scenario == 'missing_roles':
        roles.clear()
    elif scenario == 'split_routes':
        second = deepcopy(route)
        second['path'] = '/proxy/v1/videos/sync'
        del second['request']['inputs']['source_video']
        del roles['video_noise_mask'], roles['audio_noise_mask']
        profile['routes'].append(second)
    state['document'] = raw
    availability.prepare(private)
    decision = availability.decision(private, request)
    assert decision['status'] == status
    if status != 'available':
        assert decision['reasonCode'] == reason
    if status == 'unavailable':
        with pytest.raises(ProjectError) as error:
            availability.require(private, request)
        assert error.value.code == 'capability_unavailable'
    else:
        availability.require(private, request)
    # The same negative facts cannot continue rejecting after their expiry.
    state['clock'] += 30
    assert availability.decision(private, request)['status'] == 'unknown'
    availability.require(private, request)


# Capability identity

# Capability identities are disposable, credential-sensitive server observations.


def saved_config(tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('agent', 'http://models.test/v1', 'demo', 'synthetic-key-one',
                         connection_type='self_hosted', auth_mode='bearer')
    return configs, configs.resolve(saved['id'], 'agent')


def test_public_identity_cannot_verify_credentials_with_an_unkeyed_digest(tmp_path):
    configs, config = saved_config(tmp_path)
    public = ModelAvailability(configs).catalog()[0]
    keys = ('url', 'apiKey', 'authMode', 'connectionType', 'proxyMode', 'proxyModeExplicit',
            '_capability_namespace', 'id', 'providerId', 'kind', 'modelId', 'protocol', 'videoAdapter',
            'inputModalities', 'videoCapabilities', 'capabilityAutoCheck')
    for guess in ('synthetic-key-zero', config['apiKey'], 'synthetic-key-two'):
        candidate = {key: public.get(key) for key in keys}
        candidate.update(apiKey=guess, serviceId=public.get('providerId') or public['id'])
        assert hashlib.sha256(json.dumps(candidate, sort_keys=True).encode()).hexdigest() != public['availability']['identity']
    assert 'apiKey' not in public
    assert config['apiKey'] not in json.dumps(public)


def test_identity_is_stable_within_a_process_but_changes_between_processes(tmp_path):
    _, config = saved_config(tmp_path)
    script = ('import json, sys; from opendirector.integrations.capability_probe import identity; '
              'config=json.load(sys.stdin); print(json.dumps([identity(config), identity(config), identity(config, service=True)]))')
    values = [json.loads(subprocess.run([sys.executable, '-c', script], input=json.dumps(config),
              text=True, capture_output=True, check=True, timeout=15).stdout) for _ in range(2)]
    assert values[0][0] == values[0][1]
    assert values[1][0] == values[1][1]
    assert values[0][0] != values[1][0]
    assert values[0][2] != values[1][2]


def test_credential_changes_separate_pending_queries_and_acceptance(tmp_path):
    configs, original = saved_config(tmp_path)
    started, finish = threading.Event(), threading.Event()
    calls = []

    def respond(request):
        calls.append(request.headers['authorization'])
        old = request.headers['authorization'] == 'Bearer synthetic-key-one'
        if old:
            started.set()
            assert finish.wait(3)
        return httpx.Response(200, json=document(support='unsupported' if old else 'supported'))

    probe = CapabilityProbe(transport=httpx.MockTransport(respond))
    availability = ModelAvailability(configs, probe)
    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            pending = pool.submit(availability.prepare, original)
            assert started.wait(2)
            configs.save('agent', original['url'], 'demo', 'synthetic-key-two', original['id'],
                         connection_type='self_hosted', auth_mode='bearer')
            changed = configs.resolve(original['id'], 'agent')
            current = availability.prepare(changed)
            assert current != identity(original)
            assert identity(changed, service=True) != identity(original, service=True)
            finish.set()
            obsolete = pending.result(timeout=2)
        with pytest.raises(ProjectError) as failure:
            availability.require(changed, requests_for(changed)[0], obsolete)
        assert failure.value.code == 'capability_connection_changed'
        availability.require(changed, requests_for(changed)[0], current)
        assert availability.model(changed)['status'] == 'available'
        assert availability.model(original)['status'] == 'unavailable'
        assert calls == ['Bearer synthetic-key-one', 'Bearer synthetic-key-two']
    finally:
        finish.set()
        probe.close()


def test_proxy_opt_in_marker_separates_capability_identity(tmp_path):
    configs = ModelConfigs(tmp_path)
    saved = configs.save('agent', 'http://models.test/v1', 'demo', 'synthetic-key-one',
                         connection_type='self_hosted', auth_mode='bearer', proxy_mode='system')
    explicit = configs.resolve(saved['id'], 'agent')
    legacy = {**explicit, 'proxyModeExplicit': False}
    assert explicit['proxyModeExplicit'] is True
    assert identity(explicit) != identity(legacy)
    assert identity(explicit, service=True) != identity(legacy, service=True)
    assert identity(explicit) == identity({**explicit, 'proxyModeExplicit': True})


def test_restart_invalidates_observations_without_changing_saved_config(tmp_path, monkeypatch):
    configs, config = saved_config(tmp_path)
    probe = CapabilityProbe(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=document())))
    availability = ModelAvailability(configs, probe)
    try:
        prepared = availability.prepare(config)
        saved = configs.resolve(config['id'], 'agent')
        monkeypatch.setattr(capability_probe, '_IDENTITY_KEY', b'new-process-test-key' * 2)
        assert availability.model(config)['status'] == 'unknown'
        with pytest.raises(ProjectError) as failure:
            availability.assert_identity(config, prepared)
        assert failure.value.code == 'capability_connection_changed'
        availability.require(config, requests_for(config)[0], availability.prepare(config))
        assert configs.resolve(config['id'], 'agent') == saved
    finally:
        probe.close()


# Capability freshness

# Remote observation age and local cache lifetime are independent limits.


def observed(age):
    return datetime.fromtimestamp(NOW - age, timezone.utc).isoformat()


def test_declaration_age_limits_negative_evidence_and_cache(tmp_path_factory):
    for age, reason, remaining in [
        (21 * 86400, 'stale_declaration', 0),
        (30, 'stale_declaration', 0),
        (29.5, 'operation_unsupported', .5),
        (28, 'operation_unsupported', 2),
        (0, 'operation_unsupported', 30),
        (-2, 'operation_unsupported', 30),
        (-2.001, 'observation_time_invalid', 0),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            state['document']['observed_at'] = observed(age)
            operation = state['document']['models'][0]['operations']['chat']
            operation['support'] = operation['profiles'][0]['support'] = 'unsupported'
            availability.refresh()
            config = private(configs, saved)
            value = availability.model(config)
            assert value['reasonCode'] == reason
            assert value['status'] == ('unavailable' if remaining else 'unknown')
            if remaining:
                assert (value['expiresAt'] - value['checkedAt']) / 1000 == remaining
                state['clock'] += remaining
                assert availability.model(config)['status'] == 'unknown'
            assert len(state['calls']) == 1  # Reading expiration never contacts the service.


def test_refresh_cannot_renew_a_document_that_has_expired_at_its_source(service):
    configs, saved, state, availability = service
    state['document']['observed_at'] = observed(28)
    availability.refresh()
    state['clock'] += 2
    availability.prepare(private(configs, saved))
    value = availability.model(private(configs, saved))
    assert value['status'] == 'unknown' and value['reasonCode'] == 'stale_declaration'
    assert len(state['calls']) == 2


def test_execution_age_expires_independently_of_a_fresh_declaration(tmp_path_factory):
    for scope in ['deployment', 'worker']:
        for age, remaining in [(21 * 86400, 0), (5, 0), (4.5, .5), (0, 5), (-2, 5), (-2.001, 0)]:
            tmp_path = tmp_path_factory.mktemp('case')
            with make_service_case(tmp_path) as service:
                configs, saved, state, availability = service
                execution = state['document']['models'][0]['operations']['chat']['execution']
                execution.update(state='paused', scope=scope, observed_at=observed(age))
                availability.refresh()
                value = availability.model(private(configs, saved))['operations'][0]
                assert value['declaration']['status'] == 'available'
                assert value['execution']['state'] == ('paused' if remaining else 'unknown')
                assert value['status'] == ('unavailable' if remaining and scope == 'deployment' else 'available')
                if remaining:
                    assert (value['execution']['expiresAt'] - value['execution']['checkedAt']) / 1000 == remaining
                    state['clock'] += remaining
                    assert availability.model(private(configs, saved))['status'] == 'available'
                else:
                    # An already rejected pause must not force a network query on each submit.
                    availability.prepare(private(configs, saved))
                assert len(state['calls']) == 1


def test_pause_refresh_uses_the_remaining_remote_lifetime(service):
    configs, saved, state, availability = service
    state['document']['models'][0]['operations']['chat']['execution'].update(state='paused', observed_at=observed(4))
    availability.refresh()
    state['clock'] += 1
    availability.prepare(private(configs, saved))
    assert len(state['calls']) == 2
    assert availability.model(private(configs, saved))['status'] == 'available'


def test_execution_never_outlives_its_document(service):
    configs, saved, state, availability = service
    state['document']['observed_at'] = observed(29)
    state['document']['models'][0]['operations']['chat']['execution']['state'] = 'paused'
    availability.refresh()
    value = availability.model(private(configs, saved))['operations'][0]
    assert value['execution']['expiresAt'] == value['declaration']['expiresAt'] == (NOW + 1) * 1000
    state['clock'] += 1
    assert availability.model(private(configs, saved))['status'] == 'unknown'


def test_invalid_optional_execution_timestamp_preserves_declaration(tmp_path_factory):
    for invalid in [None, 'not a timestamp', '2026-11-11T12:00:00']:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            state['document']['models'][0]['operations']['chat']['execution'].update(state='paused', observed_at=invalid)
            availability.refresh()
            value = availability.model(private(configs, saved))['operations'][0]
            assert value['status'] == 'available' and value['execution']['state'] == 'unknown'


def test_system_clock_change_does_not_renew_remote_pause(service):
    configs, saved, state, availability = service
    state['document']['models'][0]['operations']['chat']['execution'].update(state='paused', observed_at=observed(3))
    availability.refresh()
    availability.probe.wall_clock = lambda: NOW - 86400
    state['clock'] += 1
    assert availability.model(private(configs, saved))['status'] == 'unavailable'
    availability.probe.wall_clock = lambda: NOW + 86400
    state['clock'] += 1
    assert availability.model(private(configs, saved))['status'] == 'available'


def test_expired_request_constraints_cannot_reject_actual_inputs(tmp_path_factory):
    for age in [0, 30, 21 * 86400, -2.001]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            state['document']['observed_at'] = observed(age)
            state['document']['models'][0]['operations']['chat']['profiles'][0]['routes'][0]['request'] = {
                'inputs': {'image': {'support': 'supported', 'max_count': 1}},
                'parameters': {'max_tokens': {'support': 'supported', 'type': 'integer', 'maximum': 10}},
            }
            config = private(configs, saved)
            availability.refresh()
            request = replace(requests_for(config)[0], inputs=frozenset({'text', 'image'}),
                              input_counts=(('text', 1), ('image', 2)), parameters=(('max_tokens', 42),))
            value = availability.decision(config, request)
            assert value['status'] == ('unavailable' if age == 0 else 'unknown')
            assert (availability.request_constraints(config, request) is not None) == (age == 0)


# Capability input projection

# Admission follows provider comparison rules and actual media transmission.


def test_enum_comparison_preserves_the_actual_parameter():
    for rule, options, value in [
        ('title', ['English'], 'english'), ('title', ['english'], 'ENGLISH'),
        ('lower', ['af_heart'], 'AF_HEART'), ('lower', ['default'], 'DEFAULT'),
        ('strip_lower', ['default', ''], ' DEFAULT '), ('strip_lower', ['default', ''], '  '),
    ]:
        contract = RequestConstraints.model_validate({'parameters': {'voice': {
            'type': 'string', 'enum': options, 'enum_normalization': rule}}})
        parameters = {'voice': value}
        assert constraint_failure(contract, None, parameters) is None
        assert parameters == {'voice': value}
        assert contract.parameters['voice'].enum == options
        assert constraint_failure(contract, None, {'voice': 'missing'}) == (
            'parameter_value_unsupported', {'parameter': 'voice'})


def test_enum_comparison_does_not_add_undeclared_normalization():
    for rule, value in [(None, 'AF_HEART'), ('lower', ' af_heart ')]:
        contract = RequestConstraints.model_validate({'parameters': {'voice': {
            'type': 'string', 'enum': ['af_heart'], 'enum_normalization': rule}}})
        assert constraint_failure(contract, None, {'voice': value}) is not None


def test_empty_voice_placeholder_is_accepted_without_becoming_a_displayed_voice():
    contract = RequestConstraints.model_validate({'parameters': {'voice': {
        'type': 'string', 'enum': ['default', ''], 'enum_normalization': 'strip_lower'}}})
    assert constraint_failure(contract, None, {'voice': ' '}) is None
    assert input_details(contract)[0]['values'] == ['default']


def test_invalid_enum_normalization_is_not_treated_as_exact():
    for constraint in [
        {'type': 'string', 'enum': ['default'], 'enum_normalization': 'future'},
        {'type': 'string', 'enum_normalization': 'lower'},
        {'type': 'integer', 'enum': [1], 'enum_normalization': 'lower'},
        {'type': 'string', 'enum': ['default', 1], 'enum_normalization': 'lower'},
    ]:
        with pytest.raises(ValidationError):
            ParameterConstraint.model_validate(constraint)


def test_unknown_normalization_keeps_optional_discovery_unknown(service):
    configs, saved, state, availability = service
    state['document']['models'][0]['operations']['chat']['profiles'][0]['routes'][0]['request'] = {
        'parameters': {'language': {'type': 'string', 'enum': ['English'], 'enum_normalization': 'future'}}}
    config = private(configs, saved)
    availability.prepare(config)
    result = availability.model(config)
    assert result['status'] == 'unknown' and result['reasonCode'] == 'invalid_response'


@pytest.mark.parametrize('voice,rule,options', [
    ('AF_HEART', 'lower', ['af_heart']), (' DEFAULT ', 'strip_lower', ['default', '']),
    ('  ', 'strip_lower', ['default', '']), (None, 'strip_lower', ['default', '']),
])
def test_speech_admission_uses_normalization_without_rewriting_voice(service, voice, rule, options):
    configs, _, state, availability = service
    saved = configs.save('audio', 'http://speech.test/v1', 'demo', '', connection_type='self_hosted')
    config = private(configs, saved)
    state['document'] = document('speech', 'text_to_speech', '/v1/audio/speech', 'audio', now=state['clock'])
    state['document']['models'][0]['operations']['speech']['profiles'][0]['routes'][0]['request'] = {
        'parameters': {'voice': {'type': 'string', 'enum': options, 'enum_normalization': rule}}}
    availability.prepare(config)
    spec = SimpleNamespace(kind='audio', parameters=SimpleNamespace(voice=voice, creationType='audio'))
    request = generation_request(config, spec, [], parameters={'voice': voice})
    assert availability.decision(config, request)['status'] == 'available'
    assert dict(request.parameters)['voice'] == (voice if voice is not None else 'default')
    assert spec.parameters.voice == voice


def reference(kind, transmission):
    return SimpleNamespace(asset=SimpleNamespace(kind=kind), transmission=transmission)


def test_text_metadata_does_not_satisfy_required_media_input(tmp_path_factory):
    for kind in ['audio', 'video']:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            config = private(configs, saved)
            state['document']['models'][0]['operations']['chat']['profiles'][0]['required_inputs'] = ['text', kind]
            availability.prepare(config)
            request = generation_request(config, SimpleNamespace(kind='text'), [reference(kind, 'metadata')])
            assert dict(request.input_counts) == {'text': 1}
            assert availability.decision(config, request)['reasonCode'] == 'required_inputs_missing'


def test_content_image_counts_survive_metadata_and_context_filtering(service):
    configs, saved, _, _ = service
    request = generation_request(private(configs, saved), SimpleNamespace(kind='text'), [
        reference('image', 'content'), reference('audio', 'metadata'),
        reference('video', 'metadata'), reference('image', 'context_only')])
    assert request.inputs == {'text', 'image'}
    assert dict(request.input_counts) == {'text': 1, 'image': 1}


def test_continuation_does_not_claim_video_upload_but_honors_route_pause(tmp_path_factory):
    for paused in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni'}
            state['document'] = document('video_generation', 'text_to_video', '/v1/videos', 'video', now=state['clock'])
            operation = state['document']['models'][0]['operations']['video_generation']
            upload = deepcopy(operation['profiles'][0])
            upload.update(id='video_to_video', support='unsupported')
            operation['profiles'].append(upload)
            operation['execution']['state'] = 'paused' if paused else 'unpaused'
            availability.prepare(config)
            request = generation_request(config, SimpleNamespace(kind='video'), [
                reference('video', 'latent'), reference('image', 'content')])
            assert dict(request.input_counts) == {'text': 1, 'image': 1, 'reference_image': 1}
            result = availability.decision(config, request)
            assert result['declaration']['status'] == 'unknown'
            assert result['declaration']['reasonCode'] == 'profile_not_declared'
            assert result['reasonCode'] == ('execution_paused' if paused else 'profile_not_declared')
            assert result['status'] == ('unavailable' if paused else 'unknown')
            state['clock'] += 6
            assert availability.decision(config, request)['status'] == 'unknown'


def test_a_keyframe_is_not_counted_as_a_reference_image(service):
    configs, saved, state, availability = service
    config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni'}
    spec = SimpleNamespace(kind='video', parameters=SimpleNamespace(videoMode='reference'))
    guide = SimpleNamespace(asset=SimpleNamespace(kind='image'), transmission='content', role='keyframe')
    ordinary = SimpleNamespace(asset=SimpleNamespace(kind='image'), transmission='content', role='reference')
    request = generation_request(config, spec, [ordinary, guide, guide])
    assert dict(request.input_counts) == {'text': 1, 'image': 1, 'reference_image': 1}


def test_a_guided_request_is_checked_with_the_guide_fields_it_sends(tmp_path_factory):
    for adapter in ['minimax_h3', 'fasth3']:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni', 'videoAdapter': adapter}
            spec = SimpleNamespace(kind='video', parameters=SimpleNamespace(videoMode='reference'))
            ordinary = SimpleNamespace(asset=SimpleNamespace(kind='image'), transmission='content', role='reference')
            guides = [SimpleNamespace(asset=SimpleNamespace(kind='image'), transmission='content', role='keyframe', frameTimeMs=time)
                      for time in (1250, 4000)]
            parameters = {'duration': 5, 'size': '1280x720'}
            plain = dict(generation_request(config, spec, [ordinary], parameters=parameters).parameters)
            assert 'quality' not in plain and 'timeline_guides' not in plain
            guided = dict(generation_request(config, spec, [ordinary, *guides], parameters=parameters).parameters)
            assert guided['quality'] == 'lossless'
            assert json.loads(guided['timeline_guides']) == [{'frame_index': 30, 'image': {'upload_index': 0}},
                                                             {'frame_index': 96, 'image': {'upload_index': 1}}]
            refused = RequestConstraints.model_validate({'parameters': {'timeline_guides': {'support': 'unsupported'}}})
            assert constraint_failure(refused, None, guided) == ('parameter_unsupported', {'parameter': 'timeline_guides'})
            assert constraint_failure(refused, None, plain) is None


def test_unknown_continuation_profile_still_honors_a_disabled_http_endpoint(tmp_path_factory):
    for route, unavailable in [
        ({'method': 'POST', 'path': '/v1/videos', 'transport': 'http', 'exposure': 'disabled'}, True),
        ({'method': 'GET', 'path': '/v1/videos', 'transport': 'http', 'exposure': 'disabled'}, False),
        ({'method': 'POST', 'path': '/other/videos', 'transport': 'http', 'exposure': 'disabled'}, False),
        ({'method': 'POST', 'path': '/v1/videos', 'transport': 'websocket', 'exposure': 'disabled'}, False),
        (None, False),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni'}
            state['document'] = document('video_generation', 'text_to_video', '/v1/videos', 'video', now=state['clock'])
            state['document']['routes'] = [route] if route else []
            availability.prepare(config)
            request = generation_request(config, SimpleNamespace(kind='video'), [reference('video', 'latent')])
            result = availability.decision(config, request)
            assert result['status'] == ('unavailable' if unavailable else 'unknown')
            assert result['reasonCode'] == ('route_disabled' if unavailable else 'profile_not_declared')


def test_disabled_endpoint_reason_survives_a_fresh_pause_observation(tmp_path_factory):
    for continuation in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        with make_service_case(tmp_path) as service:
            configs, saved, state, availability = service
            config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni'}
            state['document'] = document('video_generation', 'text_to_video', '/v1/videos', 'video', now=state['clock'])
            state['document']['routes'][0]['exposure'] = 'disabled'
            state['document']['models'][0]['operations']['video_generation']['execution']['state'] = 'paused'
            availability.prepare(config)
            request = (generation_request(config, SimpleNamespace(kind='video'), [reference('video', 'latent')])
                       if continuation else requests_for(config)[0])
            result = availability.decision(config, request)
            assert result['reasonCode'] == result['declaration']['reasonCode'] == 'route_disabled'
            assert result['execution']['state'] == 'paused'


def test_global_endpoint_closure_does_not_require_a_profile_route(service):
    configs, saved, state, availability = service
    config = {**private(configs, saved), 'kind': 'video', 'protocol': 'vllm_omni'}
    state['document'] = document('video_generation', 'text_to_video', '/v1/videos', 'video', now=state['clock'])
    state['document']['models'][0]['operations']['video_generation']['profiles'][0]['routes'] = []
    state['document']['routes'][0]['exposure'] = 'disabled'
    availability.prepare(config)
    result = availability.decision(config, requests_for(config)[0])
    assert result['status'] == 'unavailable' and result['reasonCode'] == 'route_disabled'


# Cutout capability acceptance

# Cutout keeps image-edit admission, its RGBA adapter and accepted-task identity.


def test_cutout_checks_edit_request_and_replays_accepted_output(tmp_path_factory):
    for mode in ['unsupported', 'closed', 'background_denied', 'allowed']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_cutout_checks_edit_request_and_replays_accepted_output(project, mode)


def check_cutout_checks_edit_request_and_replays_accepted_output(project, mode):
    store, pid, session = project
    configs = configure(store, ('image', 'http://image.test/v1', 'Qwen/Qwen-Image-2.1'))
    saved = configs.list()[0]
    private = configs.resolve(saved['id'], 'image')
    original = png((64, 48), 'blue')
    source = upload(store, pid, session, 'source.png', original)
    raw = document('image_edit', 'image_to_image', '/v1/images/edits', 'image', model=saved['modelId'])
    operation = raw['models'][0]['operations']['image_edit']
    profile = operation['profiles'][0]
    profile['required_inputs'] = ['text', 'image']
    profile['routes'][0].update(exposure='enabled', request={
        'inputs': {'image': {'support': 'supported', 'min_count': 1, 'max_count': 1}},
        'parameters': {'background': {'support': 'supported', 'enum': [
            'opaque' if mode == 'background_denied' else 'transparent']}}})
    if mode == 'unsupported':
        operation['support'] = profile['support'] = 'unsupported'
    if mode == 'closed':
        raw['routes'][0]['exposure'] = 'disabled'
    posts = []
    queries = []

    def discover(request):
        queries.append(request)
        return httpx.Response(200, json=raw)

    def generate(request):
        assert request.method == 'POST' and request.url.path == '/v1/images/edits'
        fields, files = multipart(request)
        posts.append((fields, files))
        layer = Image.new('RGBA', (64, 48), (0, 0, 0, 0))
        layer.paste((200, 200, 200, 255), (16, 8, 48, 40))
        output = BytesIO()
        layer.save(output, 'PNG')
        return httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(output.getvalue()).decode()}]})

    probe = CapabilityProbe(transport=httpx.MockTransport(discover))
    tools = ToolTasks(store.local, configs, CreationToolAssets(store), projects=store,
        availability=ModelAvailability(configs, probe), transport=httpx.MockTransport(generate))
    value = {'id': str(uuid4()), 'tool': 'cutout', 'sourceAssetIds': [source],
             'parameters': {}, 'modelConfigIds': {'image.cutout': saved['id']}}
    before = store.snapshot(pid)

    async def run():
        try:
            if mode != 'allowed':
                with pytest.raises(ProjectError) as failure:
                    await tools.submit(pid, value, session)
                assert failure.value.code == 'capability_unavailable'
                assert tools.list(pid) == [] and posts == []
                assert store.snapshot(pid).assets == before.assets
                assert store.snapshot(pid).jobs == before.jobs
                return
            task = await tools.submit(pid, value, session)
            await asyncio.gather(*tools.jobs.values())
            task = tools.get(pid, task['id'])
            assert task['status'] == 'succeeded', task['error']
            assert len(posts) == 1
            fields, files = posts[0]
            assert fields['background'] == 'transparent'
            assert [name for name, _ in files] == ['image']
            assert task['modelConfigIds'] == {'image.cutout': saved['id']}
            assert task['modelSnapshots']['image.cutout']['modelId'] == saved['modelId']
            assert task['sourceAssetIds'] == [source]
            assert task['imageExecutionPolicy']['requestConstraints']['parameters']['background']['enum'] == ['transparent']
            assets = CreationToolAssets(store)
            assert assets.read_bytes(pid, source) == original
            with Image.open(BytesIO(assets.read_bytes(pid, task['outputs'][0]['id']))) as output:
                assert output.mode == 'RGBA' and output.size == (64, 48)
                assert output.getpixel((32, 24)) == (0, 0, 255, 255)
                assert output.getpixel((2, 2))[3] == 0
            operation['support'] = profile['support'] = 'unsupported'
            probe.query(private, manual=True)
            assert tools.availability.decision(private, tool_request(private, 'image.cutout'))['status'] == 'unavailable'
            query_count = len(queries)
            repeated = await tools.submit(pid, value, session)
            assert repeated['id'] == task['id'] and repeated['outputs'] == task['outputs']
            assert len(posts) == 1 and len(tools.list(pid)) == 1 and len(queries) == query_count
        finally:
            await tools.close()

    try:
        asyncio.run(run())
    finally:
        probe.close()
