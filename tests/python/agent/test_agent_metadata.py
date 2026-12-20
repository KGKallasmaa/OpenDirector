from test_creation_canvas_service import make_project_case
import asyncio
import json
import os
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4, uuid5

import pytest
from opendirector.agent.budget import (
    BUDGET_ENV,
    DEFAULT_CONTEXT_BUDGET_BYTES,
    GATEWAY_REQUEST_LIMIT_BYTES,
    OUTPUT_RESERVE_BYTES,
    ContextBudgetError,
    context_budget_bytes,
    estimate_context,
    fit_context,
)
from opendirector.agent.citations import search_sources, with_trace_sources
from opendirector.agent.native import text_events
from opendirector.agent.tools import COMMANDS, AgentTools, tool_schema, tools
from opendirector.domain.creation.base import Contract
from opendirector.domain.creation.commands import COMMAND_MODELS
from opendirector.domain.creation.schema import CreationContracts
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.model_configs import ModelConfigs
from pydantic import Field, JsonValue, create_model
from test_creation_canvas_service import project  # noqa: F401 (project is a fixture)

# Agent metadata

# CI gate for discoverable tool and command descriptions.


@pytest.mark.cpu
def test_all_registered_commands_have_explicit_metadata():
    check_all_registered_commands_have_explicit_metadata()
    check_all_exposed_tools_have_metadata()


def check_all_registered_commands_have_explicit_metadata():
    for name, model in COMMAND_MODELS.items():
        description = model.__dict__.get('__doc__')
        assert description and description.strip(), name
        assert model.model_json_schema()['description'] == description, name
    assert set(COMMANDS) <= set(COMMAND_MODELS)


@pytest.mark.cpu
def test_compact_discovery_preserves_detailed_write_constraints():
    for model in COMMANDS.values():
        assert len(model.__doc__) <= 120
    references = COMMAND_MODELS['canvas.createGeneration'].model_fields['payload'].annotation.model_fields['references']
    assert 'sourceVersion for pinned' in references.description
    assert 'Never replace a canvas reference with an asset-only binding' in references.description
    spec = COMMAND_MODELS['generationSpec.update'].model_fields['payload'].annotation.model_fields['spec']
    assert 'preserve unedited fields' in spec.description
    assert 'current expected version' in spec.description
    assert 'Accepted job snapshots never change' in spec.description


def check_all_exposed_tools_have_metadata():
    for tool in tools():
        function = tool['function']
        assert function['description'].strip(), function['name']


@pytest.mark.cpu
def test_tool_registration_rejects_empty_metadata():
    for description in ['', ' \n\t']:
        with pytest.raises(AssertionError, match='Missing tool metadata: example'):
            tool_schema('example', description, {'type': 'object'})


@pytest.mark.cpu
def test_contract_class_rejects_an_undocumented_field():
    with pytest.raises(TypeError, match='Missing field metadata: Undocumented.value'):
        class Undocumented(Contract):
            value: str


@pytest.mark.cpu
def test_contract_definition_rejects_missing_field_metadata():
    for description in [None, '', ' \n\t']:
        with pytest.raises(TypeError, match='Missing field metadata: Undocumented.value'):
            create_model('Undocumented', __base__=Contract,
                value=(str, Field(description=description)))


@pytest.mark.cpu
def test_contract_metadata_survives_inheritance_and_rejects_undocumented_overrides():
    check_contract_metadata_survives_inheritance_and_rejects_undocumented_overrides()
    check_exported_contract_fields_have_metadata()


def check_contract_metadata_survives_inheritance_and_rejects_undocumented_overrides():
    parent = create_model('Documented', __base__=Contract,
        value=(int, Field(default=1, description='Current value.')))
    child = create_model('Inherited', __base__=parent)
    assert child.model_json_schema()['properties']['value']['description'] == 'Current value.'
    assert child().model_dump() == {'value': 1}
    with pytest.raises(TypeError, match='Missing field metadata: Override.value'):
        create_model('Override', __base__=parent, value=(int, 2))


def check_exported_contract_fields_have_metadata():
    for mode in ('validation', 'serialization'):
        schema = CreationContracts.model_json_schema(mode=mode)
        for name, definition in {'CreationContracts': schema, **schema['$defs']}.items():
            for field, value in definition.get('properties', {}).items():
                assert value.get('description', '').strip(), f'{name}.{field}'


@pytest.mark.cpu
@pytest.mark.anyio
async def test_model_schema_exposes_supported_video_inputs_without_changing_contract(tmp_path):
    configs = ModelConfigs(tmp_path)
    config = configs.save('video', 'http://fixture.invalid/v1', 'FastVideo-FastH3-Omni-8-Step-V1', '',
        connection_type='self_hosted', protocol='vllm_omni', auth_mode='none', video_adapter='fasth3')
    business = AgentTools(None, None, configs)
    async def schema(arguments):
        return await business.execute(uuid4(), uuid4(), '', 'schema', 'command_schema', arguments, [], None)
    async def parameters(**options):
        return await schema({'type': 'canvas.createGeneration', **options})

    example = (await parameters(modelConfigId=config['id']))['example']
    assert example['payload']['spec']['kind'] == 'video'
    assert example['payload']['spec']['parameters']['videoMode'] == 'reference'
    spec = await parameters(path='payload.spec', modelConfigId=config['id'])
    assert 'parameters' in spec['required']
    compact = await parameters(path='payload.spec.parameters', modelConfigId=config['id'])
    assert compact['fields']['videoMode']['enum'] == ['reference', 'control', 'continuation']
    assert 'default' not in compact['fields']['videoMode']
    assert 'videoMode' in compact['required']
    assert compact['fields']['generateAudio']['enum'] == [True]
    full = await parameters(path='payload.spec@video.parameters')
    assert full['fields']['videoMode']['default'] == 'first_frame'


@pytest.mark.cpu
@pytest.mark.anyio
async def test_command_help_expands_canvas_fields_on_demand():
    await check_command_help_expands_canvas_fields_on_demand()
    await check_command_help_examples_validate_for_all_exposed_commands()


async def check_command_help_expands_canvas_fields_on_demand():
    business = AgentTools(None, None, None)

    async def help_at(path=''):
        return await business.execute(uuid4(), uuid4(), '', 'help', 'command_schema',
                                      {'type': 'canvas.show', 'path': path}, [], None)

    root = await help_at()
    assert set(root) == {'command', 'description', 'example', 'fields'}
    assert root['fields']['payload']['path'] == 'payload'
    payload = await help_at('payload')
    assert payload['required'] == ['item']
    image = await help_at(payload['fields']['item']['branches']['image']['path'])
    assert image['fields']['width']['type'] == 'number'
    position = await help_at(image['fields']['position']['path'])
    assert position['fields']['x']['type'] == 'number'
    binding = await help_at('payload.item@image.binding')
    material = binding['branches']['material']
    assert material['description'] == 'Displays a registered project asset through objectRef.'
    assert material['required'] == ['role', 'objectRef']
    asset = await help_at(material['path'] + '.objectRef')
    assert asset['fields']['revision']['type'] == 'integer'
    for result in (root, payload, image, position, asset):
        assert len(json.dumps(result)) < 4096

async def check_command_help_examples_validate_for_all_exposed_commands():
    business = AgentTools(None, None, None)
    project_id = uuid4()
    for name, model in COMMANDS.items():
        help_result = await business.execute(project_id, uuid4(), '', 'help', 'command_schema',
                                             {'type': name}, [], None)
        model.model_validate({**help_result['example'], 'projectId': project_id, 'commandId': uuid4()})


# Agent citations

def search_result(ref='turn1search0', url='https://example.test/a', title='Source A'):
    return {'type': 'item.completed', 'item': {'type': 'mcp_tool_call',
        'tool': 'search_service.web_run', 'status': 'completed',
        'result': {'_meta': {'raw_messages': [{'content': {'ref_id': ref, 'url': url, 'title': title}}]},
            'content': [{'type': 'text', 'text': f'{title} ({url})\n【{ref}】 [wordlim: 200] Text'}]}}}


@pytest.mark.cpu
def test_search_sources_use_metadata_and_plain_result_headings_without_duplicates(tmp_path_factory):
    check_search_sources_use_metadata_and_plain_result_headings_without_duplicates()
    check_search_sources_reject_failed_unrelated_and_unsafe_results()
    tmp_path = tmp_path_factory.mktemp('case')
    check_historical_sources_derive_from_the_matching_turn_without_writing_project(tmp_path)


def check_search_sources_use_metadata_and_plain_result_headings_without_duplicates():
    raw = search_result(title='Source (A)')
    expected = [{'id': 'turn1search0', 'url': 'https://example.test/a', 'title': 'Source (A)'}]
    assert search_sources(raw) == expected
    assert text_events('codex', raw) == [{'type': 'sources', 'sources': expected}]
    del raw['item']['result']['_meta']
    assert search_sources(raw) == expected
    assert text_events('claude', {'type': 'other'}) == []


def check_search_sources_reject_failed_unrelated_and_unsafe_results():
    for raw in ({}, {'type': 'item.completed', 'item': None},
                {'type': 'item.completed', 'item': {'type': 'mcp_tool_call', 'status': 'completed',
                 'tool': 'web.run', 'result': {'content': None, '_meta': {'raw_messages': None}}}}):
        assert search_sources(raw) == []
    for url in ('javascript:alert(1)', 'file:///etc/passwd', 'https://user:secret@example.test',
                'https://example.test/\ninvalid', 'https://[invalid'):
        assert search_sources(search_result(url=url)) == []
    assert search_sources(search_result(ref='not-a-reference')) == []
    for key, value in [('status', 'in_progress'), ('tool', 'unrelated'), ('error', {'message': 'failed'})]:
        raw = search_result()
        raw['item'][key] = value
        assert search_sources(raw) == []
    raw = search_result()
    raw['item']['result']['isError'] = True
    assert search_sources(raw) == []


def check_historical_sources_derive_from_the_matching_turn_without_writing_project(tmp_path):
    turn = uuid4()
    folder = tmp_path / 'agent-runs'
    folder.mkdir()
    trace = folder / f'{turn}.codex.jsonl'
    trace.write_text(json.dumps({'native': search_result()}) + '\n{truncated', encoding='utf-8')
    text = 'Result\ue200cite\ue202turn1search0\ue201'
    conversation = {'messages': [{'id': str(turn), 'role': 'user', 'text': 'Search'},
        {'id': str(uuid5(turn, 'assistant')), 'role': 'assistant', 'runtime': 'codex', 'text': text}]}
    original = trace.read_bytes()
    derived = with_trace_sources(conversation, tmp_path)
    assert derived['messages'][-1]['sources'] == search_sources(search_result())
    assert derived['messages'][-1]['text'] == text
    assert 'sources' not in conversation['messages'][-1]
    assert trace.read_bytes() == original
    # Missing evidence downgrades; another turn's results cannot supply it.
    trace.unlink()
    assert with_trace_sources(conversation, tmp_path)['messages'][-1]['sources'] == []
    trace.write_text(json.dumps({'native': search_result(url='https://example.test/updated')}), encoding='utf-8')
    assert with_trace_sources(conversation, tmp_path)['messages'][-1]['sources'][0]['url'].endswith('/updated')


@pytest.mark.cpu
@pytest.mark.skipif(os.name == 'nt', reason='Trace symlink probe requires POSIX symlink creation')
def test_historical_sources_reuse_prior_turn_evidence_but_do_not_follow_trace_links(tmp_path):
    turn = uuid4()
    source = search_sources(search_result())[0]
    conversation = {'messages': [{'role': 'assistant', 'text': 'Earlier', 'sources': [source]},
        {'id': str(turn), 'role': 'user', 'text': 'Continue'},
        {'id': str(uuid5(turn, 'assistant')), 'role': 'assistant', 'runtime': 'codex',
         'text': 'Again\ue200cite\ue202turn1search0\ue201'}]}
    assert with_trace_sources(conversation, tmp_path)['messages'][-1]['sources'] == [source]
    folder = tmp_path / 'agent-runs'
    folder.mkdir()
    external = tmp_path / 'external.jsonl'
    external.write_text(json.dumps({'native': search_result(ref='turn2view0')}), encoding='utf-8')
    (folder / f'{turn}.codex.jsonl').symlink_to(external)
    conversation['messages'][-1]['text'] = 'Other\ue200cite\ue202turn2view0\ue201'
    assert with_trace_sources(conversation, tmp_path)['messages'][-1]['sources'] == []


# Agent tools voices

@pytest.mark.cpu
def test_voice_list_exposes_page_options():
    function = next(tool['function'] for tool in tools() if tool['function']['name'] == 'voice_list')
    parameters = function['parameters']
    assert parameters['required'] == ['modelConfigId']
    properties = parameters['properties']
    assert properties['pageSize']['minimum'] == 1
    assert properties['pageSize']['maximum'] == 150
    assert properties['after']['type'] == 'string'
    assert properties['connectionId']['type'] == 'string'


@pytest.mark.cpu
def test_voice_list_uses_shared_registry_pagination():
    for options in [
        {},
        {'pageSize': 150},
        {'pageSize': 32, 'after': 'opaque+/=', 'connectionId': 'scope-a'},
    ]:
        registry = Mock()
        registry.list.return_value = {'voices': [], 'connectionId': 'scope-a', 'nextCursor': 'next'}
        business = AgentTools(None, SimpleNamespace(voices=registry), None)
        model = str(uuid4())
        page = asyncio.run(business.execute(uuid4(), uuid4(), 'session', 'call', 'voice_list',
                                            {'modelConfigId': model, **options}, [], None))
        registry.list.assert_called_once_with(model, page_size=options.get('pageSize'),
                                              after=options.get('after'), connection_id=options.get('connectionId'))
        assert page == registry.list.return_value


def create_voice(business, project, work, path):
    _, project_id, session = project
    return asyncio.run(business.execute(project_id, uuid4(), session, 'call', 'voice_create',
        {'modelConfigId': str(uuid4()), 'connectionId': 'scope-a', 'name': 'Voice',
         'path': str(path), 'consent': 'consent-recording-id'}, [], None, execution_directory=work))


def voice_business(project):
    registry = Mock()
    registry._config.return_value = (None, {'maxBytes': 100})
    registry.create.return_value = {'id': 'created'}
    return AgentTools(project[0], SimpleNamespace(voices=registry), None), registry


@pytest.mark.cpu
def test_voice_create_reads_execution_recording(tmp_path_factory):
    for absolute in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        business, registry = voice_business(project)
        recording = tmp_path / 'recording.wav'
        recording.write_bytes(b'recording')
        assert create_voice(business, project, tmp_path, recording if absolute else recording.name) == {'id': 'created'}
        assert registry.create.call_args.args[1] == b'recording'
        assert registry.create.call_args.kwargs['filename'] == 'recording.wav'


@pytest.mark.cpu
def test_voice_create_rejects_redirected_execution_root(tmp_path_factory):
    for component in ['work', 'turn']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        from process_helpers import directory_link
        business, registry = voice_business(project)
        work = tmp_path / 'turn/work'
        work.mkdir(parents=True)
        anchor = work if component == 'work' else work.parent
        outside = tmp_path / 'outside'
        target = outside / work.relative_to(anchor)
        target.mkdir(parents=True)
        (target / 'recording.wav').write_bytes(b'private outside recording')
        anchor.rename(anchor.with_name(anchor.name + '-original'))
        directory_link(anchor, outside)
        try:
            with pytest.raises((OSError, ProjectError)):
                create_voice(business, project, work, work / 'recording.wav')
            registry.create.assert_not_called()
        finally:
            anchor.rmdir() if os.name == 'nt' else anchor.unlink()


@pytest.mark.cpu
def test_voice_create_rejects_hardlink(project, tmp_path):
    business, registry = voice_business(project)
    work = tmp_path / 'work'
    work.mkdir()
    outside = tmp_path / 'private.wav'
    outside.write_bytes(b'private recording')
    os.link(outside, work / 'recording.wav')
    with pytest.raises((OSError, ProjectError)):
        create_voice(business, project, work, work / 'recording.wav')
    registry.create.assert_not_called()


# Context budget

def turn(user: str, assistant: str) -> list[dict]:
    return [{'role': 'user', 'content': user}, {'role': 'assistant', 'content': assistant}]


def test_estimate_context_counts_utf8_bytes():
    estimate = estimate_context([{'role': 'user', 'content': '画布'}])
    assert estimate.bytes == len('[{"role": "user", "content": "画布"}]'.encode('utf-8'))
    assert estimate.tokens == estimate.bytes // 4


def test_fit_context_keeps_messages_when_they_fit():
    check_fit_context_keeps_messages_when_they_fit()
    check_fit_context_drops_the_oldest_complete_turn()
    check_fit_context_reserves_bytes_for_later_content()
    check_fit_context_drops_the_oldest_turns_needed_to_fit()


def check_fit_context_keeps_messages_when_they_fit():
    messages = turn('hello', 'world')
    selected, stats = fit_context(messages, budget=1000)
    assert selected == messages
    assert (stats['omittedTurns'], stats['reserve']) == (0, 0)


def check_fit_context_drops_the_oldest_complete_turn():
    messages = [*turn('a' * 3000, 'b' * 3000), {'role': 'user', 'content': 'c' * 3000}]
    selected, stats = fit_context(messages, budget=5000)
    assert len(selected) == 1
    assert selected[0]['role'] == 'user'
    assert selected[0]['content'] == 'Earlier 1 turn omitted to fit the context budget.\n' + 'c' * 3000
    assert stats['omittedTurns'] == 1


def check_fit_context_reserves_bytes_for_later_content():
    messages = [*turn('a' * 3000, 'b' * 3000), {'role': 'user', 'content': 'c' * 3000}]
    selected, stats = fit_context(messages, budget=3300, reserve=200)
    assert len(selected) == 1
    assert stats['reserve'] == 200


def test_fit_context_omits_the_note_when_only_the_last_message_fits():
    check_fit_context_omits_the_note_when_only_the_last_message_fits()
    check_fit_context_omits_the_note_at_the_reserve_boundary()
    check_fit_context_rejects_a_last_message_that_cannot_fit()
    check_fit_context_reports_only_the_last_message_when_it_cannot_fit()


def check_fit_context_omits_the_note_when_only_the_last_message_fits():
    last = {'role': 'user', 'content': 'c' * 300}
    messages = [*turn('a' * 3000, 'b' * 3000), last]
    bare = estimate_context([last]).bytes
    selected, stats = fit_context(messages, budget=bare)
    assert selected == [last]
    assert stats['bytes'] == bare
    assert stats['omittedTurns'] == 1


def check_fit_context_omits_the_note_at_the_reserve_boundary():
    last = {'role': 'user', 'content': 'c' * 300}
    messages = [*turn('a' * 3000, 'b' * 3000), last]
    bare = estimate_context([last]).bytes
    selected, stats = fit_context(messages, budget=bare + 200, reserve=200)
    assert selected == [last]
    assert (stats['bytes'], stats['reserve'], stats['omittedTurns']) == (bare, 200, 1)


def check_fit_context_drops_the_oldest_turns_needed_to_fit():
    messages = [*turn('a' * 2000, 'b' * 2000), *turn('c' * 2000, 'd' * 2000),
                {'role': 'user', 'content': 'e' * 100}]
    selected, stats = fit_context(messages, budget=4500)
    assert stats['omittedTurns'] == 1
    assert selected[-1]['content'].startswith('Earlier 1 turn omitted')
    selected, stats = fit_context(messages, budget=2500)
    assert stats['omittedTurns'] == 2
    assert selected == [{'role': 'user', 'content':
                         'Earlier 2 turns omitted to fit the context budget.\n' + 'e' * 100}]


def check_fit_context_rejects_a_last_message_that_cannot_fit():
    with pytest.raises(ContextBudgetError) as failure:
        fit_context([{'role': 'user', 'content': 'x' * 3000}], budget=1000)
    assert failure.value.status == 413
    assert failure.value.code == 'context_budget_exceeded'
    assert 'KB' in str(failure.value)
    assert isinstance(failure.value, ProjectError)
    assert failure.value.stats['limit'] == 1000
    assert failure.value.stats['bytes'] > 1000
    assert '新建对话' in str(failure.value)
    assert '清理已归档对话' in str(failure.value)


def check_fit_context_reports_only_the_last_message_when_it_cannot_fit():
    messages = [*turn('a' * 2000, 'b' * 2000), {'role': 'user', 'content': 'x' * 3000}]
    last = estimate_context(messages[-1:])
    with pytest.raises(ContextBudgetError) as failure:
        fit_context(messages, budget=1000)
    assert failure.value.stats == {
        'bytes': last.bytes, 'tokensEstimate': last.tokens,
        'omittedTurns': 1, 'reserve': 0, 'limit': 1000,
    }


def test_context_budget_reads_the_environment(monkeypatch):
    ceiling = GATEWAY_REQUEST_LIMIT_BYTES - OUTPUT_RESERVE_BYTES
    monkeypatch.setenv(BUDGET_ENV, '4096')
    assert context_budget_bytes() == 4096
    monkeypatch.setenv(BUDGET_ENV, str(GATEWAY_REQUEST_LIMIT_BYTES))
    assert context_budget_bytes() == ceiling
    for value in ('not-a-number', '0', '-1'):
        monkeypatch.setenv(BUDGET_ENV, value)
        assert context_budget_bytes() == min(DEFAULT_CONTEXT_BUDGET_BYTES, ceiling)
