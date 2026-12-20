import asyncio
import json
import logging
import os
import shutil
import sys
from contextlib import aclosing
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from opendirector.agent import bundled_pi, pi
from opendirector.agent.catalog import model_choices
from opendirector.agent.context import RunContext
from opendirector.agent.model_gateway import ModelGateway
from opendirector.agent.runtime import AgentRuntimes, runtime_readiness, runtime_spec
from opendirector.domain.projects import ProjectError
from process_helpers import python_cli

# Pi runtime

TABLE = '''provider       model                context  max-out  thinking  images
acme           think-fast           1M       32K      yes      yes
acme           plain                200K     8K       no       no
other          other-model          1M       32K      yes      no
'''

FAKE = r'''import json, os, sys
from pathlib import Path
mode = os.environ.get('PI_TEST', 'success')
args = sys.argv[1:]
if '--version' in args:
    print('1.6.0')
    raise SystemExit(0 if mode != 'broken' else 1)
if '--list-models' in args:
    if mode == 'no_catalog':
        print('cannot read models')
        raise SystemExit(1)
    if mode == 'bad_catalog':
        print('some other output')
        raise SystemExit(0)
    if mode == 'no_models':
        print('provider       model                context  max-out  thinking  images')
        raise SystemExit(0)
    print(os.environ['PI_TABLE'], end='')
    raise SystemExit(0)
if args[:2] == ['auth', 'check']:
    provider = args[args.index('--provider') + 1]
    raise SystemExit(0 if provider == os.environ.get('PI_READY_PROVIDER', 'acme') else 1)
prompt = sys.stdin.read()
Path(os.environ['PI_RECORD']).write_text(json.dumps(
    {'argv': args, 'prompt': prompt, 'cwd': os.getcwd(), 'session_dir_exists': Path(args[args.index('--session-dir') + 1]).is_dir()}))
def emit(value):
    print(json.dumps(value), flush=True)
def message(role, stop='stop', text='', error=None):
    return {'type': 'message_start', 'message': {'role': role, 'content': []}} if role == 'start' \
        else {'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': stop,
              'errorMessage': error, 'content': [{'type': 'text', 'text': text}]}}
def delta(text):
    return {'type': 'message_update', 'assistantMessageEvent': {'type': 'text_delta', 'delta': text}}
def end(stop='stop', error=None, content=None, will_retry=False):
    msg = {'role': 'assistant', 'stopReason': stop, 'errorMessage': error}
    if content is not None:
        msg['content'] = content
    return {'type': 'agent_end', 'messages': [msg], 'willRetry': will_retry}
emit({'type': 'session', 'version': 3, 'id': 'pi-session-1', 'cwd': os.getcwd()})
emit({'type': 'agent_start'})
emit(message('start'))
if mode == 'error':
    emit(delta('Partial'))
    emit(message('assistant', 'error', 'Partial', 'HTTP 429: quota exceeded'))
    emit(end('error', 'HTTP 429: quota exceeded'))
    emit({'type': 'agent_settled'})
    raise SystemExit(0)
if mode == 'error_no_settled':
    emit(message('assistant', 'error', '', 'HTTP 503: upstream down'))
    emit(end('error', 'HTTP 503: upstream down'))
    raise SystemExit(0)
if mode == 'overflow_compaction_failed':
    emit({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'length', 'content': []}})
    emit(end('length', None, content=[], will_retry=False))
    emit({'type': 'compaction_start', 'reason': 'overflow'})
    emit({'type': 'compaction_end', 'reason': 'overflow', 'aborted': False, 'willRetry': False,
          'errorMessage': 'Context overflow recovery failed: Summarization failed: generation hit the token cap and the summary is incomplete'})
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'overflow_compaction_recovered':
    emit({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'length', 'content': []}})
    emit(end('length', None, content=[], will_retry=False))
    emit({'type': 'compaction_start', 'reason': 'overflow'})
    emit({'type': 'compaction_end', 'reason': 'overflow', 'aborted': False, 'willRetry': True,
          'result': {'summary': 'condensed', 'tokensBefore': 125000}})
    emit({'type': 'agent_start'})
    emit(message('start'))
    emit(delta('Recovered after compaction.'))
    emit(message('assistant', 'stop', 'Recovered after compaction.'))
    emit(end('stop', None, content=[{'type': 'text', 'text': 'Recovered after compaction.'}]))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'threshold_compaction_failed':
    emit(delta('Still working.'))
    emit(message('assistant', 'stop', 'Still working.'))
    emit({'type': 'compaction_start', 'reason': 'threshold'})
    emit({'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False,
          'errorMessage': 'Auto-compaction failed: Summarization failed: generation hit the token cap'})
    emit(end('stop', None, content=[{'type': 'text', 'text': 'Still working.'}]))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'compaction_progress':
    emit({'type': 'compaction_start', 'reason': 'threshold'})
    emit({'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False,
          'result': {'summary': 'condensed', 'tokensBefore': 1000}})
    emit(end('stop', None, content=[]))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'threshold_compaction_repeated_failed':
    errors = [
        'Auto-compaction failed: Summarization failed: generation hit the token cap',
        'Auto-compaction failed: Summarization failed: upstream reset',
    ]
    for error in errors:
        emit({'type': 'compaction_start', 'reason': 'threshold'})
        emit({'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False,
              'errorMessage': error})
    emit(end('stop', None, content=[]))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'threshold_compaction_recovered':
    failure = {'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False,
               'errorMessage': 'Auto-compaction failed: Summarization failed: generation hit the token cap'}
    emit({'type': 'compaction_start', 'reason': 'threshold'})
    emit(failure)
    emit({'type': 'compaction_start', 'reason': 'threshold'})
    emit({'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'willRetry': False,
          'result': {'summary': 'condensed', 'tokensBefore': 1000}})
    emit({'type': 'compaction_start', 'reason': 'threshold'})
    emit(failure)
    emit(delta('Recovered.'))
    emit(message('assistant', 'stop', 'Recovered.'))
    emit(end('stop', None, content=[{'type': 'text', 'text': 'Recovered.'}]))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'empty_length':
    emit({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'length', 'content': []}})
    emit(end('length', None, content=[], will_retry=False))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
if mode == 'truncated_with_text':
    emit(delta('Partial answer'))
    emit({'type': 'message_end', 'message': {'role': 'assistant', 'stopReason': 'length',
          'content': [{'type': 'text', 'text': 'Partial answer'}]}})
    emit(end('length', None, content=[{'type': 'text', 'text': 'Partial answer'}], will_retry=False))
    emit({'type': 'agent_settled', 'aborted': False})
    raise SystemExit(0)
emit(delta('Hel'))
emit(delta('lo.'))
emit(message('assistant', 'stop', 'Hello.'))
if mode == 'retry':
    emit({'type': 'auto_retry_start', 'attempt': 1, 'maxAttempts': 3, 'delayMs': 10,
        'errorMessage': 'HTTP 429'})
emit(message('start'))
emit(delta(' More'))
emit(message('assistant', 'stop', 'Hello. More'))
emit(message('assistant', 'stop', 'Hello. More'))
emit(end())
emit({'type': 'agent_settled'})
'''


def make_cli_case(tmp_path, monkeypatch):
    binary = python_cli(tmp_path / 'pi', FAKE)
    monkeypatch.setattr('opendirector.agent.native.executable', lambda _: str(binary))
    monkeypatch.setattr('opendirector.agent.catalog.executable', lambda _: str(binary))
    record = tmp_path / 'record.json'
    monkeypatch.setenv('PI_RECORD', str(record))
    monkeypatch.setenv('PI_TABLE', TABLE)
    return record


@pytest.fixture
def cli(tmp_path, monkeypatch):
    return make_cli_case(tmp_path, monkeypatch)


def run(tmp_path, *, messages=None, thinking='auto', selected=(), conversation=None):
    return RunContext(runtime='pi', project_id=uuid4(), turn_id=uuid4(), session='test',
        conversation_id=conversation or uuid4(), directory=tmp_path / 'project', config=None,
        messages=messages or [{'role': 'user', 'content': 'Make a video'}],
        runtime_model='acme/think-fast', thinking=thinking, selected_skills=list(selected),
        skills=[])


def collect(context):
    async def consume():
        events = []
        async with aclosing(AgentRuntimes(None, None, None).stream(context)) as stream:
            async for event in stream:
                events.append(event)
        return events
    return asyncio.run(consume())


def test_parse_models_reads_thinking_and_images():
    rows = pi.parse_models(TABLE)
    assert [row['id'] for row in rows] == ['acme/think-fast', 'acme/plain', 'other/other-model']
    assert rows[0]['efforts'] == list(pi.THINKING)
    assert rows[1]['efforts'] == []
    with pytest.raises(ValueError):
        pi.parse_models('command not found\n')


def test_catalog_lists_models(tmp_path_factory):
    for mode, expected in [
        ('success', ['acme/think-fast', 'acme/plain', 'other/other-model']),
        ('no_models', []),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with pytest.MonkeyPatch.context() as monkeypatch:
            cli = make_cli_case(tmp_path, monkeypatch)
            monkeypatch.setenv('PI_TEST', mode)
            assert [row['id'] for row in asyncio.run(model_choices('pi'))] == expected


def test_catalog_failure_is_reported(tmp_path_factory):
    for mode in ['no_catalog', 'bad_catalog']:
        tmp_path = tmp_path_factory.mktemp('case')
        with pytest.MonkeyPatch.context() as monkeypatch:
            cli = make_cli_case(tmp_path, monkeypatch)
            monkeypatch.setenv('PI_TEST', mode)
            with pytest.raises(ProjectError) as error:
                asyncio.run(model_choices('pi'))
            assert error.value.status == 503


def test_readiness_probes_version_catalog_and_login(tmp_path_factory):
    for mode, ready_provider, expected in [
        ('success', 'acme', 'ready'),
        ('success', 'other', 'ready'),
        ('logged_out', '', 'needs_login'),
        ('no_models', '', 'needs_configuration'),
        ('bad_catalog', '', 'unknown'),
        ('no_catalog', '', 'unknown'),
        ('broken', '', 'unknown'),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with pytest.MonkeyPatch.context() as monkeypatch:
            cli = make_cli_case(tmp_path, monkeypatch)
            monkeypatch.setenv('PI_TEST', mode)
            monkeypatch.setenv('PI_READY_PROVIDER', ready_provider)
            assert asyncio.run(runtime_readiness('pi')) == expected


def test_missing_install(monkeypatch):
    monkeypatch.setattr('opendirector.agent.native.executable', lambda _: None)
    assert asyncio.run(runtime_readiness('pi')) == 'not_installed'


def test_runtime_spec_is_a_native_skill_harness():
    spec = runtime_spec('pi')
    assert (spec.label, spec.group, spec.modelSource, spec.modelOverride) == ('Pi', 'harness', 'cli', True)
    assert spec.supportsSkills


def test_turn_streams_argv_and_finalizes_text_once(cli, tmp_path):
    events = collect(run(tmp_path))
    text = ''.join(event['text'] for event in events if event['type'] == 'delta')
    assert text == 'Hello. More'
    record = json.loads(cli.read_text())
    argv = record['argv']
    assert argv[:2] == ['--mode', 'json']
    assert '--print' in argv and '--approve' in argv
    assert argv[argv.index('--tools') + 1] == 'read,bash,write,edit'
    assert argv[argv.index('--model') + 1] == 'acme/think-fast'
    assert '--thinking' not in argv
    extension = Path(argv[argv.index('-e') + 1])
    assert extension.name == 'pi_compaction.js' and extension.is_file()
    system = argv[argv.index('--append-system-prompt') + 1]
    assert 'opendirector' in system and 'text and images only' in system
    assert 'use the native read tool on image files' in system
    assert 'PNG inspection copy' in system
    assert record['session_dir_exists']
    assert Path(argv[argv.index('--session-dir') + 1]).name == 'native'
    assert 'Make a video' in record['prompt']


def test_bundled_command_loads_compaction_extension_explicitly(tmp_path):
    args = pi.command('pi', session_dir=tmp_path / 'sessions', system='system', bundled=True)
    assert '--no-extensions' in args
    extension = Path(args[args.index('-e') + 1])
    assert extension.name == 'pi_compaction.js' and extension.is_file()


def test_thinking_and_skill_reach_the_cli(cli, tmp_path):
    collect(run(tmp_path, thinking='high', selected=['example']))
    argv = json.loads(cli.read_text())['argv']
    assert argv[argv.index('--thinking') + 1] == 'high'
    prompt = json.loads(cli.read_text())['prompt']
    assert '.agents/skills/example/SKILL.md' in prompt


def test_resume_keeps_the_workspace_and_skips_history(cli, tmp_path):
    conversation = uuid4()
    collect(run(tmp_path, conversation=conversation))
    work = json.loads(cli.read_text())['cwd']
    later = run(tmp_path, conversation=conversation, messages=[{'role': 'user', 'content': 'Make a video'},
        {'role': 'assistant', 'content': 'Hello. More'}, {'role': 'user', 'content': 'And a title'}])
    collect(later)
    record = json.loads(cli.read_text())
    assert record['argv'][record['argv'].index('--session-id') + 1] == 'pi-session-1'
    assert record['cwd'] == work
    assert 'Make a video' not in record['prompt'] and 'And a title' in record['prompt']


def test_only_a_settled_error_fails_the_turn(tmp_path_factory):
    for mode, text, error in [
        ('error', 'Partial', '429'),
        ('retry', 'Hello. More', None),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with pytest.MonkeyPatch.context() as monkeypatch:
            cli = make_cli_case(tmp_path, monkeypatch)
            monkeypatch.setenv('PI_TEST', mode)
            if error:
                with pytest.raises(ProjectError, match=error):
                    collect(run(tmp_path))
            else:
                events = collect(run(tmp_path))
                body = ''.join(event['text'] for event in events if event['type'] == 'delta')
                assert body == text and body.count('Hello. More') == 1
            trace = next(tmp_path.rglob('*.pi.jsonl')).read_text()
            assert 'auto_retry_start' in trace if mode == 'retry' else 'quota exceeded' in trace


def test_compaction_and_length_truncation_outcomes(tmp_path_factory):
    for mode, expected_text, expected_error, expected_code in [
        ('overflow_compaction_failed', None, 'Context overflow recovery failed', None),
        ('overflow_compaction_recovered', 'Recovered after compaction.', None, None),
        ('threshold_compaction_failed', 'Still working.', None, None),
        ('empty_length', None, '上下文或长度上限', 'pi_context_limit'),
        ('truncated_with_text', 'Partial answer', None, None),
        ('error_no_settled', None, 'HTTP 503: upstream down', None),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        with pytest.MonkeyPatch.context() as monkeypatch:
            cli = make_cli_case(tmp_path, monkeypatch)
            monkeypatch.setenv('PI_TEST', mode)
            if expected_error:
                with pytest.raises(ProjectError, match=expected_error) as exc:
                    collect(run(tmp_path))
                assert exc.value.status == 502
                if expected_code is not None:
                    assert exc.value.code == expected_code
            else:
                events = collect(run(tmp_path))
                body = ''.join(event['text'] for event in events if event['type'] == 'delta')
                assert body == expected_text
            trace = next(tmp_path.rglob('*.pi.jsonl')).read_text()
            if mode == 'overflow_compaction_failed':
                assert 'compaction_end' in trace and 'agent_settled' in trace


def test_pi_reasoning_effort_rejection_keeps_stable_code_and_bilingual_message():
    from opendirector_api.localization import localized_error_for_language

    state = {}
    pi.events({'type': 'agent_end', 'willRetry': False, 'messages': [{
        'role': 'assistant', 'stopReason': 'error',
        'errorMessage': '400 {"error":{"code":"chat_reasoning_effort_rejected","message":"chat_reasoning_effort_rejected: rejected reasoning_effort"}}',
    }]}, state)
    with pytest.raises(ProjectError) as caught:
        pi.finish(state)
    assert caught.value.code == 'chat_reasoning_effort_rejected'
    assert '推理强度' in str(caught.value) and 'reasoning_effort' in str(caught.value)
    english = localized_error_for_language(
        'en-US', chinese=str(caught.value), status=caught.value.status, code=caught.value.code)
    assert 'reasoning effort' in english.lower() and 'unavailable' not in english.lower()


def test_compaction_progress_events_are_streamed(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    with pytest.MonkeyPatch.context() as monkeypatch:
        cli = make_cli_case(tmp_path, monkeypatch)
        check_compaction_progress_events_are_streamed(cli, tmp_path, monkeypatch)
    tmp_path = tmp_path_factory.mktemp('case')
    with pytest.MonkeyPatch.context() as monkeypatch:
        cli = make_cli_case(tmp_path, monkeypatch)
        check_repeated_threshold_compaction_failures_stop_the_turn(cli, tmp_path, monkeypatch)
    check_threshold_compaction_break_resets_on_abort_and_counts_changing_errors()
    tmp_path = tmp_path_factory.mktemp('case')
    with pytest.MonkeyPatch.context() as monkeypatch:
        cli = make_cli_case(tmp_path, monkeypatch)
        check_successful_compaction_resets_threshold_failure_count(cli, tmp_path, monkeypatch)


def check_compaction_progress_events_are_streamed(cli, tmp_path, monkeypatch):
    monkeypatch.setenv('PI_TEST', 'compaction_progress')
    events = collect(run(tmp_path))
    assert [event for event in events if event['type'] == 'compaction'] == [
        {'type': 'compaction', 'active': True, 'reason': 'threshold'},
        {'type': 'compaction', 'active': False, 'reason': 'threshold'},
    ]


def check_repeated_threshold_compaction_failures_stop_the_turn(cli, tmp_path, monkeypatch):
    monkeypatch.setenv('PI_TEST', 'threshold_compaction_repeated_failed')
    with pytest.raises(ProjectError, match='压缩上下文连续失败') as exc:
        collect(run(tmp_path))
    assert exc.value.status == 502
    assert exc.value.code == 'pi_compaction_failed'
    trace = next(tmp_path.rglob('*.pi.jsonl')).read_text()
    assert trace.count('compaction_end') == 2
    assert 'generation hit the token cap' in trace and 'upstream reset' in trace


def check_threshold_compaction_break_resets_on_abort_and_counts_changing_errors():
    state = {}
    failure = lambda message: {
        'type': 'compaction_end', 'reason': 'threshold', 'aborted': False, 'errorMessage': message,
    }
    pi.events(failure('first error'), state)
    update = pi.events({'type': 'compaction_end', 'reason': 'threshold', 'aborted': True,
                        'errorMessage': 'Aborted'}, state)
    assert update == [{'type': 'compaction', 'active': False, 'reason': 'threshold'}]
    pi.events(failure('second error'), state)
    with pytest.raises(ProjectError, match='压缩上下文连续失败') as exc:
        pi.events(failure('third error'), state)
    assert exc.value.code == 'pi_compaction_failed'


def check_successful_compaction_resets_threshold_failure_count(cli, tmp_path, monkeypatch):
    monkeypatch.setenv('PI_TEST', 'threshold_compaction_recovered')
    events = collect(run(tmp_path))
    assert ''.join(event['text'] for event in events if event['type'] == 'delta') == 'Recovered.'
    compaction = [event for event in events if event['type'] == 'compaction']
    assert [event['active'] for event in compaction] == [True, False, True, False, True, False]


def test_pi_context_limit_error_is_localized_in_english():
    from opendirector_api.localization import localized_error_for_language

    english = localized_error_for_language(
        'en-US', chinese='Pi 输出达到上下文或长度上限且未生成回复，请新建对话或切换更大上下文的模型。',
        status=502, code='pi_context_limit',
    )
    assert 'context or output token limit' in english
    assert '上下文' not in english
    english = localized_error_for_language(
        'en-US', chinese=pi.COMPACTION_FAILED_MESSAGE,
        status=502, code='pi_compaction_failed',
    )
    assert 'compact' in english and 'Start a new conversation' in english
    assert '上下文' not in english
    assert localized_error_for_language(
        'zh-CN', chinese=pi.COMPACTION_FAILED_MESSAGE,
        status=502, code='pi_compaction_failed',
    ) == pi.COMPACTION_FAILED_MESSAGE


def test_runtime_ids_and_api_models_admit_every_runtime():
    """A new runtime must reach the request models, not only the local registry.

    `RuntimeId` moved out of `agent/context.py` into `domain/agent_runtime.py`, so
    adding a harness name in the old place compiles and passes every local test
    while the API rejects the turn.
    """
    from typing import get_args

    from opendirector.agent.context import RuntimeId
    from opendirector.agent.runtime import RUNTIMES
    from opendirector_api.agent import Draft, Turn

    declared = set(get_args(RuntimeId))
    assert set(RUNTIMES) <= declared, set(RUNTIMES) - declared
    for name in RUNTIMES:
        assert Turn(id=uuid4(), text='hi', runtime=name).runtime == name
        assert Draft(runtime=name).runtime == name


@pytest.mark.skipif(sys.platform == 'win32', reason='POSIX env shebang test')
def test_shebang_cli_requires_interpreter_on_path_and_logs_stderr(tmp_path, monkeypatch, caplog):
    cli_dir = tmp_path / 'cli-bin'
    interp_dir = tmp_path / 'interp-bin'
    cli_dir.mkdir()
    interp_dir.mkdir()
    interp = interp_dir / 'od-test-pi-interp'
    interp.write_text(f'#!/bin/sh\nexec "{sys.executable}" "$@"\n', encoding='utf-8')
    interp.chmod(0o755)
    binary = cli_dir / 'pi'
    binary.write_text('#!/usr/bin/env od-test-pi-interp\n' + FAKE, encoding='utf-8')
    binary.chmod(0o755)
    monkeypatch.setattr('opendirector.agent.native.executable', lambda _: str(binary))
    monkeypatch.setattr('opendirector.agent.catalog.executable', lambda _: str(binary))
    monkeypatch.setenv('PI_TABLE', TABLE)
    monkeypatch.setenv('PI_READY_PROVIDER', 'acme')

    minimal_path = '/usr/bin:/bin:/usr/sbin:/sbin'
    monkeypatch.setenv('PATH', minimal_path)
    with caplog.at_level(logging.WARNING, logger='opendirector.agent.pi'):
        assert asyncio.run(runtime_readiness('pi')) == 'unknown'
        with pytest.raises(ProjectError) as error:
            asyncio.run(model_choices('pi'))
        assert error.value.status == 503
    assert any('127' in record.message and 'od-test-pi-interp' in record.message for record in caplog.records)

    monkeypatch.setenv('PATH', f'{interp_dir}:{minimal_path}')
    assert asyncio.run(runtime_readiness('pi')) == 'ready'
    assert [row['id'] for row in asyncio.run(model_choices('pi'))] == [
        'acme/think-fast', 'acme/plain', 'other/other-model',
    ]


# Pi compaction

DESKTOP = Path(__file__).resolve().parents[3] / 'apps/desktop'
PI_CLI = DESKTOP / 'node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js'
PI = Path(
    os.environ.get('OPENDIRECTOR_TEST_PI_CLI')
    or (PI_CLI if PI_CLI.is_file() else shutil.which('pi') or PI_CLI)
).resolve()
requires_pi = pytest.mark.skipif(
    not PI.is_file(),
    reason='requires npm ci --prefix apps/desktop, a pi CLI, or OPENDIRECTOR_TEST_PI_CLI',
)


def _pi_sse(content=None, *, finish_reason='stop', tool_calls=None, prompt_tokens=9000,
            completion_tokens=50):
    frame = {'id': 'mock', 'object': 'chat.completion.chunk', 'created': 1, 'model': 'configured'}
    delta = {'role': 'assistant'}
    if content is not None:
        delta['content'] = content
    if tool_calls is not None:
        delta['tool_calls'] = tool_calls
    chunks = [
        {**frame, 'choices': [{'index': 0, 'delta': delta, 'finish_reason': None}]},
        {**frame, 'choices': [{'index': 0, 'delta': {}, 'finish_reason': finish_reason}]},
        {**frame, 'choices': [], 'usage': {
            'prompt_tokens': prompt_tokens,
            'completion_tokens': completion_tokens,
            'total_tokens': prompt_tokens + completion_tokens,
        }},
    ]
    return httpx.Response(
        200,
        headers={'content-type': 'text/event-stream'},
        content=''.join(f'data: {json.dumps(chunk)}\n\n' for chunk in chunks) + 'data: [DONE]\n\n',
    )


def _message_text(messages):
    texts = []
    for message in messages or []:
        if not isinstance(message, dict):
            continue
        content = message.get('content')
        if isinstance(content, str):
            texts.append(content)
        elif isinstance(content, list):
            texts.extend(
                block.get('text', '') for block in content
                if isinstance(block, dict) and block.get('type') == 'text'
            )
    return '\n'.join(texts)


_COMPACTION_SYSTEM_PREFIX = (
    'You are a context summarization assistant. Your task is to read a conversation '
    'between a user and an AI assistant'
)


def _is_compaction_prompt(messages):
    for message in messages or []:
        if not isinstance(message, dict) or message.get('role') not in ('system', 'developer'):
            continue
        if _message_text([message]).lstrip().startswith(_COMPACTION_SYSTEM_PREFIX):
            return True
    return False


def _configure_small_context(tmp_path, env, port, token):
    model = bundled_pi.configure(
        tmp_path, env, model='org/custom:high', model_url=f'http://127.0.0.1:{port}',
        token=token, input_modalities=['text'])
    catalog = json.loads((tmp_path / 'models.json').read_text())
    entry = catalog['providers']['opendirector']['models'][0]
    entry.update(contextWindow=12000, maxTokens=16384)
    (tmp_path / 'models.json').write_text(json.dumps(catalog))
    (tmp_path / 'settings.json').write_text(json.dumps({
        'compaction': {'enabled': True, 'reserveTokens': 4000, 'keepRecentTokens': 1},
    }))
    return model


def _pi_args(tmp_path, model, session_id, prompt):
    options = pi.command(
        'node', session_dir=tmp_path / 'sessions', system='Compaction test',
        model=model, bundled=True)
    return [
        os.environ.get('OPENDIRECTOR_TEST_ELECTRON', 'node'),
        str(PI),
        *options[1:],
        '--session-id',
        session_id,
        prompt,
    ]


@pytest.mark.cpu
@requires_pi
@pytest.mark.parametrize('language', ['en', 'zh'])
def test_real_pi_bounds_repeated_threshold_compactions(tmp_path, language):
    session_id = str(uuid4())
    config = {'url': 'https://model.test/v1', 'modelId': 'org/custom:high', 'apiKey': 'provider-secret'}
    posts = []
    summary_prompts = []
    summary_count = 0
    main_count = 0

    def respond(request):
        nonlocal summary_count, main_count
        payload = json.loads(request.content)
        posts.append(payload)
        if _is_compaction_prompt(payload.get('messages')):
            summary_prompts.append(_message_text(payload.get('messages')))
            summary_count += 1
            header = ('## 目标\n- 第{}轮检查点\n' if language == 'zh'
                      else '## Goal\n- Checkpoint turn {}\n').format(summary_count)
            fill = '旧' if language == 'zh' else 'x'
            return _pi_sse(
                header + fill * (summary_count * 1000), finish_reason='stop',
                prompt_tokens=300, completion_tokens=120)
        main_count += 1
        reply = f'第{main_count}轮完成' if language == 'zh' else f'Reply {main_count}'
        return _pi_sse(reply, finish_reason='stop', prompt_tokens=9000, completion_tokens=50)

    async def run():
        gateway = ModelGateway(
            config, 'auto', 'turn-token', 'project', 'turn', httpx.MockTransport(respond))
        async with await asyncio.start_server(gateway.connect, '127.0.0.1', 0) as server:
            port = server.sockets[0].getsockname()[1]
            env = dict(os.environ, HOME=str(tmp_path))
            model = _configure_small_context(tmp_path, env, port, gateway.token)
            env['ELECTRON_RUN_AS_NODE'] = '1'
            turns = []
            for number in range(1, 5):
                prompt = (f'第{number}轮：整理分镜细节' if language == 'zh'
                          else f'Turn {number}: refine the scene outline')
                proc = await asyncio.create_subprocess_exec(
                    *_pi_args(tmp_path, model, session_id, prompt),
                    cwd=tmp_path, env=env, stdout=asyncio.subprocess.PIPE,
                    stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.DEVNULL)
                try:
                    stdout, stderr = await asyncio.wait_for(proc.communicate(), 25)
                finally:
                    if proc.returncode is None:
                        proc.kill()
                        await proc.wait()
                assert proc.returncode == 0, stderr.decode()
                raw_events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
                state = {}
                emitted = []
                for raw in raw_events:
                    emitted.extend(pi.events(raw, state))
                pi.finish(state)
                turns.append((raw_events, emitted))
            return turns

    turns = asyncio.run(run())
    assert summary_count == 4 and main_count == 4
    assert len(posts) == 8
    for payload in posts:
        limit = payload.get('max_completion_tokens') or payload.get('max_tokens')
        if _is_compaction_prompt(payload.get('messages')):
            assert limit == 4096
        else:
            assert limit > 4096
    assert all('Rewrite and compress' in prompt and 'Do NOT preserve every detail' in prompt
               for prompt in summary_prompts)
    assert '<previous-summary>' not in summary_prompts[0]
    assert all('<previous-summary>' in prompt for prompt in summary_prompts[1:])
    for raw_events, emitted in turns:
        compaction = [event for event in emitted if event['type'] == 'compaction']
        assert [event['active'] for event in compaction] == [True, False]
        assert all(event['reason'] == 'threshold' for event in compaction)
        assert not any(event.get('errorMessage') for event in raw_events
                       if event.get('type') == 'compaction_end')
    session_file = next((tmp_path / 'sessions').glob(f'*_{session_id}.jsonl'))
    entries = [json.loads(line) for line in session_file.read_text().splitlines() if line.strip()]
    compactions = [entry for entry in entries if entry.get('type') == 'compaction']
    assert len(compactions) == 4
    assert all(entry.get('fromHook') is True for entry in compactions)
    summaries = [entry['summary'] for entry in compactions]
    assert all(len(summary) <= 3072 for summary in summaries)
    assert len(summaries[0]) < len(summaries[1]) < len(summaries[2])
    expected = '第4轮检查点' if language == 'zh' else 'Checkpoint turn 4'
    assert expected in summaries[-1]
    assert 'more characters truncated' in summaries[-1]


def _anthropic_system(payload):
    system = payload.get('system')
    if not isinstance(system, list):
        return str(system or '')
    return '\n'.join(
        block.get('text', '') for block in system if isinstance(block, dict))


def _anthropic_sse(text, *, input_tokens=9000, output_tokens=50):
    events = [
        ('message_start', {'type': 'message_start', 'message': {
            'id': 'msg_mock', 'type': 'message', 'role': 'assistant',
            'model': 'claude-sonnet-5', 'content': [], 'stop_reason': None,
            'stop_sequence': None, 'usage': {'input_tokens': input_tokens, 'output_tokens': 1}}}),
        ('content_block_start', {'type': 'content_block_start', 'index': 0,
                                 'content_block': {'type': 'text', 'text': ''}}),
        ('content_block_delta', {'type': 'content_block_delta', 'index': 0,
                                 'delta': {'type': 'text_delta', 'text': text}}),
        ('content_block_stop', {'type': 'content_block_stop', 'index': 0}),
        ('message_delta', {'type': 'message_delta',
                           'delta': {'stop_reason': 'end_turn', 'stop_sequence': None},
                           'usage': {'output_tokens': output_tokens}}),
        ('message_stop', {'type': 'message_stop'}),
    ]
    return ''.join(f'event: {name}\ndata: {json.dumps(data)}\n\n' for name, data in events).encode()


@pytest.mark.cpu
@requires_pi
def test_real_pi_anthropic_summary_disables_thinking(tmp_path):
    session_id = str(uuid4())
    posts = []

    async def run():
        async def handle(reader, writer):
            try:
                header = await reader.readuntil(b'\r\n\r\n')
                headers = {}
                for line in header.decode('ascii').split('\r\n')[1:]:
                    if ':' in line:
                        key, value = line.split(':', 1)
                        headers[key.lower()] = value.strip()
                length = int(headers.get('content-length', '0'))
                payload = json.loads(await reader.readexactly(length) if length else b'{}')
                posts.append(payload)
                body = (
                    _anthropic_sse('## Goal\nCheckpoint', input_tokens=200, output_tokens=30)
                    if _anthropic_system(payload).startswith(_COMPACTION_SYSTEM_PREFIX)
                    else _anthropic_sse('Reply', input_tokens=9000, output_tokens=50)
                )
                writer.write(
                    b'HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n'
                    b'Content-Length: ' + str(len(body)).encode() + b'\r\nConnection: close\r\n\r\n' + body)
                await writer.drain()
            finally:
                writer.close()
                try:
                    await writer.wait_closed()
                except Exception:
                    pass

        server = await asyncio.start_server(handle, '127.0.0.1', 0)
        port = server.sockets[0].getsockname()[1]
        (tmp_path / 'models.json').write_text(json.dumps({'providers': {'direct': {
            'api': 'anthropic-messages',
            'baseUrl': f'http://127.0.0.1:{port}',
            'apiKey': 'test-key',
            'models': [{
                'id': 'claude-sonnet-5',
                'name': 'Claude Sonnet 5',
                'reasoning': True,
                'input': ['text'],
                'contextWindow': 12000,
                'maxTokens': 16384,
            }],
        }}}))
        (tmp_path / 'settings.json').write_text(json.dumps({
            'compaction': {'enabled': True, 'reserveTokens': 4000, 'keepRecentTokens': 1},
        }))
        env = dict(
            os.environ,
            HOME=str(tmp_path),
            PI_CODING_AGENT_DIR=str(tmp_path),
            PI_OFFLINE='1',
            ELECTRON_RUN_AS_NODE='1',
        )
        args = _pi_args(tmp_path, 'direct/claude-sonnet-5', session_id, '继续整理当前分镜')
        args[args.index('--session-id'):args.index('--session-id')] = ['--thinking', 'high']
        proc = await asyncio.create_subprocess_exec(
            *args, cwd=tmp_path, env=env, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.DEVNULL)
        try:
            stdout, stderr = await asyncio.wait_for(proc.communicate(), 25)
        finally:
            if proc.returncode is None:
                proc.kill()
                await proc.wait()
            server.close()
            await server.wait_closed()
        return proc.returncode, stdout, stderr

    code, stdout, stderr = asyncio.run(run())
    assert code == 0, stderr.decode()
    events = [json.loads(line) for line in stdout.splitlines() if line.strip()]
    ended = [event for event in events
             if event.get('type') == 'compaction_end' and event.get('reason') == 'threshold']
    assert len(ended) == 1
    assert not ended[0].get('errorMessage')
    assert 'Checkpoint' in ended[0]['result']['summary']
    assert len(posts) == 2
    summary = next(payload for payload in posts
                   if _anthropic_system(payload).startswith(_COMPACTION_SYSTEM_PREFIX))
    main = next(payload for payload in posts if payload is not summary)
    assert main['thinking']['type'] == 'enabled'
    assert main['max_tokens'] > 4096
    assert summary['thinking'] == {'type': 'disabled'}
    assert summary['max_tokens'] == 4096
    assert _anthropic_system(summary).startswith(_COMPACTION_SYSTEM_PREFIX)
    assert '<conversation>' in _message_text(summary['messages'])


@pytest.mark.cpu
@requires_pi
def test_real_pi_stops_after_repeated_threshold_compaction_failures(tmp_path):
    session_id = str(uuid4())
    config = {'url': 'https://model.test/v1', 'modelId': 'org/custom:high', 'apiKey': 'provider-secret'}
    summary_posts = []
    main_posts = []
    main_count = 0

    def respond(request):
        nonlocal main_count
        payload = json.loads(request.content)
        if _is_compaction_prompt(payload.get('messages')):
            summary_posts.append(payload)
            return _pi_sse('partial summary', finish_reason='length',
                           prompt_tokens=300, completion_tokens=100)
        main_posts.append(payload)
        main_count += 1
        if main_count == 1:
            tool = {'index': 0, 'id': 'call-1', 'type': 'function',
                    'function': {'name': 'bash', 'arguments': json.dumps({'command': 'true'})}}
            return _pi_sse(tool_calls=[tool], finish_reason='tool_calls',
                           prompt_tokens=9000, completion_tokens=50)
        return _pi_sse('完成', finish_reason='stop', prompt_tokens=9000, completion_tokens=50)

    async def run():
        gateway = ModelGateway(
            config, 'high', 'turn-token', 'project', 'turn', httpx.MockTransport(respond))
        async with await asyncio.start_server(gateway.connect, '127.0.0.1', 0) as server:
            port = server.sockets[0].getsockname()[1]
            env = dict(os.environ, HOME=str(tmp_path))
            model = _configure_small_context(tmp_path, env, port, gateway.token)
            env['ELECTRON_RUN_AS_NODE'] = '1'
            proc = await asyncio.create_subprocess_exec(
                *_pi_args(tmp_path, model, session_id, '继续整理当前分镜'),
                cwd=tmp_path, env=env, stdout=asyncio.subprocess.PIPE,
                stderr=asyncio.subprocess.PIPE, stdin=asyncio.subprocess.DEVNULL)
            state = {}
            failures = []
            errors = []
            try:
                while True:
                    line = await asyncio.wait_for(proc.stdout.readline(), 25)
                    if not line:
                        break
                    raw = json.loads(line)
                    if raw.get('type') == 'compaction_end' and raw.get('errorMessage'):
                        failures.append(raw['errorMessage'])
                    try:
                        pi.events(raw, state)
                    except ProjectError as error:
                        errors.append(error)
                        proc.kill()
                        await proc.wait()
                        break
            finally:
                if proc.returncode is None:
                    proc.kill()
                    await proc.wait()
            stderr = await proc.stderr.read()
            return errors, failures, stderr

    errors, failures, stderr = asyncio.run(run())
    assert b'Traceback' not in stderr
    assert len(errors) == 1, failures
    assert errors[0].status == 502
    assert errors[0].code == 'pi_compaction_failed'
    assert '连续失败' in str(errors[0])
    assert len(failures) == 2
    assert all('generation hit the token cap' in message for message in failures)
    assert len(main_posts) == 2
    assert all(payload.get('reasoning_effort') == 'high' for payload in main_posts)
    assert len(summary_posts) == 4
    assert all('reasoning_effort' not in payload for payload in summary_posts)
    assert all(
        (payload.get('max_completion_tokens') or payload.get('max_tokens')) == 4096
        for payload in summary_posts
    )
    assert all(
        (payload.get('max_completion_tokens') or payload.get('max_tokens')) > 4096
        for payload in main_posts
    )
