import asyncio
import json
import os
from pathlib import Path
import shutil
from uuid import uuid4

import httpx
import pytest

from opendirector.agent import bundled_pi, pi
from opendirector.agent.model_gateway import ModelGateway
from opendirector.domain.projects import ProjectError


pytestmark = pytest.mark.cpu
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
