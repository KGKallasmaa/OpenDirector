"""Exercise HTTP framing and interrupted model transport with real loopback clients."""
import asyncio
import base64
from contextlib import asynccontextmanager
import hashlib
import json

import httpx
import pytest

from opendirector.agent.model_gateway import ModelGateway
from opendirector.domain.projects import ProjectError


pytestmark = pytest.mark.cpu
COMPACTION_SYSTEM_PROMPT = (
    'You are a context summarization assistant. Your task is to read a conversation '
    'between a user and an AI assistant, then produce a structured summary following the exact format specified.'
)


@pytest.fixture(autouse=True)
def clear_reasoning_effort_rejections():
    from opendirector.integrations import chat_completions

    reset = getattr(chat_completions, 'reset_reasoning_effort_rejections', None)
    if reset:
        reset()
    yield
    if reset:
        reset()


class Stream(httpx.AsyncByteStream):
    def __init__(self, chunks, failure=None, gate=None):
        self.chunks, self.failure, self.gate = chunks, failure, gate
        self.closed = False

    async def __aiter__(self):
        for index, chunk in enumerate(self.chunks):
            yield chunk
            if index == 0 and self.gate:
                await self.gate.wait()
        if self.failure:
            raise self.failure

    async def aclose(self):
        self.closed = True


@asynccontextmanager
async def gateway_server(tmp_path, handler, *, broken_cleanup=False, traced=True,
                         thinking='auto', config=None):
    trace = tmp_path / 'model.jsonl' if traced else None
    gateway = ModelGateway(
        config or {'modelId': 'fixture', 'url': 'http://provider.invalid', 'authMode': 'none'},
        thinking, 'local-token', 'project', 'turn', httpx.MockTransport(handler), trace_path=trace,
    )
    def connect(reader, writer):
        if broken_cleanup:
            wait_closed = writer.wait_closed
            async def disconnected():
                await wait_closed()
                raise BrokenPipeError('downstream disconnected during cleanup')
            writer.wait_closed = disconnected
        gateway.connect(reader, writer)
    server = await asyncio.start_server(connect, '127.0.0.1', 0)
    try:
        yield gateway, f'http://127.0.0.1:{server.sockets[0].getsockname()[1]}/chat/completions'
    finally:
        server.close()
        await server.wait_closed()
        tasks = list(gateway.active)
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


def records(tmp_path):
    return [json.loads(line) for line in (tmp_path / 'model.jsonl').read_text().splitlines()]


def request(client, url):
    return client.stream('POST', url, headers={'Authorization': 'Bearer local-token'},
                         json={'messages': [{'role': 'user', 'content': 'hello'}]})


def test_forwarding_is_incremental_and_terminates_after_upstream(tmp_path):
    async def run():
        gate = asyncio.Event()
        stream = Stream([b'first', '中文'.encode(), b'last'], gate=gate)
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, stream=stream)) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.headers['transfer-encoding'] == 'chunked'
                    assert 'content-length' not in response.headers
                    body = response.aiter_bytes()
                    assert await anext(body) == b'first'
                    assert not stream.closed
                    gate.set()
                    rest = b''.join([chunk async for chunk in body])
                    assert rest == '中文'.encode() + b'last'
            assert stream.closed
        end = records(tmp_path)[-1]
        assert end['event'] == 'model.completed'
        assert end['forwardedBytes'] == len(b'firstlast') + len('中文'.encode())
    asyncio.run(run())


def _summary(raw: bytes, mime: str = 'image/png') -> str:
    return f'[omitted inline media: mime={mime} bytes={len(raw)} sha256={hashlib.sha256(raw).hexdigest()}]'


def test_trace_safe_payload_keeps_surrounding_text_and_never_raises():
    from opendirector.agent.model_gateway import trace_safe_payload

    raw = b'frame' * 100
    uri = 'data:image/jpeg;base64,' + base64.b64encode(raw).decode()
    payload = {'messages': [
        {'role': 'user', 'content': 'Attached media from tool result:\n' + uri + '\nNow compare with frame f17.'},
        {'role': 'user', 'content': [{'type': 'image_url', 'image_url': {'url': uri}}]},
        {'role': 'tool', 'content': 'two ' + uri + ' and ' + uri + '.'},
        {'role': 'user', 'content': 'data:image/png;base64'},
        {'role': 'user', 'content': 'truncated data:image/png;base64,AAAAA tail'},
        {'role': 'user', 'content': 'data:;base64,AAAA'},
    ], 'n': 3, 'flag': None}
    original = json.dumps(payload)
    traced = trace_safe_payload(payload)['messages']
    assert json.dumps(payload) == original
    assert traced[0]['content'] == 'Attached media from tool result:\n' + _summary(raw, 'image/jpeg') \
        + '\nNow compare with frame f17.'
    assert traced[1]['content'][0]['image_url']['url'] == _summary(raw, 'image/jpeg')
    assert traced[2]['content'] == 'two ' + _summary(raw, 'image/jpeg') + ' and ' + _summary(raw, 'image/jpeg') + '.'
    assert traced[3]['content'] == 'data:image/png;base64'
    assert traced[4]['content'] == 'truncated ' + _summary(b'AAAAA') + ' tail'
    assert traced[5]['content'] == _summary(bytes(3), 'application/octet-stream')


@pytest.mark.parametrize('marker', [
    'DATA:IMAGE/PNG;BASE64,',
    'Data:image/png;Base64,',
    'data:IMAGE/PNG;Base64,',
    'DATA:image/png;base64,',
])
def test_trace_safe_payload_matches_data_uri_markers_regardless_of_case(marker):
    from opendirector.agent.model_gateway import trace_safe_payload

    raw = b'\x89PNG' + b'y' * 300
    uri = marker + base64.b64encode(raw).decode()
    expected = _summary(raw, marker[len('data:'):marker.index(';')])
    assert trace_safe_payload('tool result: ' + uri + ' done') == 'tool result: ' + expected + ' done'
    assert trace_safe_payload({'image_url': {'url': uri}}) == {'image_url': {'url': expected}}
    assert trace_safe_payload([uri + '\nnext line', 'plain text']) == [expected + '\nnext line', 'plain text']


@pytest.mark.parametrize('neighbour', ['\u017f', '\u0131', '\u212a'])
def test_case_insensitive_match_stays_ascii_and_keeps_adjacent_unicode_text(neighbour):
    from opendirector.agent.model_gateway import trace_safe_payload

    raw = b'\x89PNG' + b'u' * 30
    encoded = base64.b64encode(raw).decode().rstrip('=')
    assert trace_safe_payload('DATA:IMAGE/PNG;BASE64,' + encoded + neighbour + ' tail') \
        == _summary(raw, 'IMAGE/PNG') + neighbour + ' tail'
    assert trace_safe_payload('data:image/p' + neighbour + 'g;base64,' + encoded) \
        == 'data:image/p' + neighbour + 'g;base64,' + encoded


def test_trace_summarises_inline_media_but_forwards_it_unchanged(tmp_path):
    image = base64.b64encode(b'PNG-frame' * 1000).decode()
    uri = f'data:image/png;base64,{image}'
    malformed = 'data:image/png;base64,AAAAA'
    sent = {}

    def handler(upstream):
        sent.update(json.loads(upstream.content))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=b'ok')

    async def run():
        async with gateway_server(tmp_path, handler) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with client.stream('POST', url, headers={'Authorization': 'Bearer local-token'}, json={
                    'messages': [
                        {'role': 'user', 'content': [
                            {'type': 'text', 'text': f'see {uri[:20]}'},
                            {'type': 'image_url', 'image_url': {'url': uri}},
                        ]},
                        {'role': 'user', 'content': f'Attached media from tool result:\n{uri}\nthen text'},
                        {'role': 'user', 'content': malformed},
                    ],
                }) as response:
                    assert response.status_code == 200
                    assert await response.aread() == b'ok'
    asyncio.run(run())
    assert sent['messages'][0]['content'][1]['image_url']['url'] == uri
    assert sent['messages'][1]['content'].endswith('\nthen text') and uri in sent['messages'][1]['content']
    assert sent['messages'][2]['content'] == malformed
    raw = (tmp_path / 'model.jsonl').read_text()
    assert image not in raw
    traced = next(r for r in records(tmp_path) if r['event'] == 'model.request')['payload']['messages']
    expected = _summary(b'PNG-frame' * 1000)
    assert traced[0]['content'][1]['image_url']['url'] == expected
    assert traced[0]['content'][0]['text'] == f'see {uri[:20]}'
    assert traced[1]['content'] == f'Attached media from tool result:\n{expected}\nthen text'
    assert traced[2]['content'] == _summary(b'AAAAA')
    assert (tmp_path / 'model.jsonl').stat().st_size < 8000


def test_disabled_trace_never_summarises_the_request(tmp_path, monkeypatch):
    import opendirector.agent.model_gateway as module

    def called(_):
        raise AssertionError('request summarised although tracing is disabled')

    monkeypatch.setattr(module, 'trace_safe_payload', called)
    uri = 'data:image/png;base64,' + base64.b64encode(b'x' * 500).decode()

    async def run():
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, content=b'ok'), traced=False) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with client.stream('POST', url, headers={'Authorization': 'Bearer local-token'},
                                         json={'messages': [{'role': 'user', 'content': uri}]}) as response:
                    assert response.status_code == 200
                    assert await response.aread() == b'ok'
    asyncio.run(run())
    assert not (tmp_path / 'model.jsonl').exists()


def test_trace_failure_never_fails_the_live_request(tmp_path, monkeypatch):
    import opendirector.agent.model_gateway as module

    def broken(_):
        raise RuntimeError('summariser bug')

    monkeypatch.setattr(module, 'trace_safe_payload', broken)
    secret = 'data:image/png;base64,' + base64.b64encode(b'x' * 500).decode()

    async def run():
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, content=b'ok')) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with client.stream('POST', url, headers={'Authorization': 'Bearer local-token'},
                                         json={'messages': [{'role': 'user', 'content': secret}]}) as response:
                    assert response.status_code == 200
                    assert await response.aread() == b'ok'
    asyncio.run(run())
    request_record = next(r for r in records(tmp_path) if r['event'] == 'model.request')
    assert request_record['payload'] == {'omitted': 'request body could not be summarised for the trace'}
    assert secret not in (tmp_path / 'model.jsonl').read_text()


@pytest.mark.parametrize('failure', [httpx.ReadTimeout('private'), httpx.RemoteProtocolError('private')])
def test_mid_stream_failure_is_not_a_completed_response(tmp_path, failure):
    async def run():
        stream = Stream([b'partial'], failure=failure)
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, stream=stream)) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    received = []
                    with pytest.raises(httpx.RemoteProtocolError):
                        async for chunk in response.aiter_bytes():
                            received.append(chunk)
                    assert b''.join(received) == b'partial'
            assert stream.closed
        rows = records(tmp_path)
        assert rows[-1]['event'] == 'model.error'
        assert rows[-1]['error'] == type(failure).__name__
        assert not any(row['event'] == 'model.completed' for row in rows)
        assert 'private' not in json.dumps(rows)
    asyncio.run(run())


@pytest.mark.parametrize('broken_cleanup', [False, True])
def test_cancellation_closes_upstream_without_completing_body(tmp_path, broken_cleanup):
    async def run():
        stream = Stream([b'partial', b'never'], gate=asyncio.Event())
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, stream=stream), broken_cleanup=broken_cleanup) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    body = response.aiter_bytes()
                    assert await anext(body) == b'partial'
                    tasks = list(gateway.active)
                    assert len(tasks) == 1
                    tasks[0].cancel()
                    result = await asyncio.gather(*tasks, return_exceptions=True)
                    assert isinstance(result[0], asyncio.CancelledError)
                    with pytest.raises(httpx.RemoteProtocolError):
                        await anext(body)
            assert stream.closed
        assert records(tmp_path)[-1]['event'] == 'model.cancelled'
    asyncio.run(run())


def test_provider_error_body_has_a_complete_response_boundary(tmp_path):
    async def run():
        raw = b'{"error":{"message":"bad input"}}'
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                400, headers={'content-type': 'application/json'}, stream=Stream([raw[:7], raw[7:]]))) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert await response.aread() == raw
        # This is transport completion of a 400 response, not successful generation.
        assert records(tmp_path)[-1]['event'] == 'model.completed'
    asyncio.run(run())


@pytest.mark.parametrize('kind, expected', [('transport', 502), ('validation', 413)])
def test_failure_before_response_headers_has_a_bounded_error(tmp_path, monkeypatch, kind, expected):
    async def run():
        def handler(_):
            raise httpx.ConnectError('private-token')
        if kind == 'validation':
            def rejected(*args, **kwargs):
                raise ProjectError('private-token', 413)
            monkeypatch.setattr('opendirector.agent.model_gateway.gateway_chat_payload', rejected)
        async with gateway_server(tmp_path, handler) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == expected
                    assert response.headers['content-length'] == '0'
                    assert await response.aread() == b''
    asyncio.run(run())


def test_malformed_reasoning_metadata_cannot_break_forwarding(tmp_path):
    async def run():
        values = [{'choices': None}, {'choices': [None, {'delta': None}]}]
        raw = ''.join('data: ' + json.dumps(value) + '\n\n' for value in values).encode()
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'text/event-stream'}, stream=Stream([raw]))) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert await response.aread() == raw
        assert records(tmp_path)[-1]['event'] == 'model.completed'
    asyncio.run(run())


def test_empty_upstream_body_is_explicitly_terminated(tmp_path):
    async def run():
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                400, headers={'content-type': 'application/json'}, stream=Stream([]))) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert await response.aread() == b''
        assert records(tmp_path)[-1]['forwardedBytes'] == 0
    asyncio.run(run())


def test_openai_gpt5_replaces_incoming_max_tokens_and_deepseek_matches_admission(tmp_path):
    from opendirector.integrations.chat_completions import gateway_output_limit
    from opendirector_api.agent import _assistant_request

    seen_payloads = []
    cases = [
        ({'id': 'c1', 'kind': 'agent', 'modelId': 'gpt-5', 'url': 'https://api.openai.com/v1', 'apiKey': 'sk-test'}, 'auto', {'max_tokens': 4096}, ('max_completion_tokens', 32768)),
        ({'id': 'c2', 'kind': 'agent', 'modelId': 'gpt-5', 'url': 'https://api.openai.com/v1', 'apiKey': 'sk-test'}, 'high', {'max_tokens': 4096}, ('max_completion_tokens', 65536)),
        ({'id': 'c3', 'kind': 'agent', 'modelId': 'gpt-4o', 'url': 'https://api.openai.com/v1', 'apiKey': 'sk-test'}, 'high', {'max_tokens': 4096}, ('max_completion_tokens', 8192)),
        ({'id': 'c4', 'kind': 'agent', 'modelId': 'gpt-4.1', 'url': 'https://api.openai.com/v1', 'apiKey': 'sk-test'}, 'high', {'max_tokens': 4096}, ('max_completion_tokens', 8192)),
        ({'id': 'c5', 'kind': 'agent', 'modelId': 'deepseek-reasoner', 'url': 'https://api.deepseek.com/v1', 'apiKey': 'sk-ds'}, 'auto', {'max_completion_tokens': 1024}, ('max_tokens', 65536)),
        ({'id': 'c6', 'kind': 'agent', 'modelId': 'deepseek-reasoner', 'url': 'https://api.deepseek.com/v1', 'apiKey': 'sk-ds'}, 'high', {'max_tokens': 1024}, ('max_tokens', 131072)),
        ({'id': 'c7', 'kind': 'agent', 'modelId': 'deepseek-chat', 'url': 'https://api.deepseek.com/v1', 'apiKey': 'sk-ds'}, 'auto', {'max_tokens': 1024}, ('max_tokens', 57344)),
        ({'id': 'c8', 'kind': 'agent', 'modelId': 'deepseek-chat', 'url': 'https://api.deepseek.com/v1', 'apiKey': 'sk-ds'}, 'high', {'max_tokens': 1024}, ('max_tokens', 65536)),
        ({'id': 'c9', 'kind': 'agent', 'modelId': 'qwen-plus', 'url': 'https://dashscope.aliyuncs.com/compatible-mode/v1', 'apiKey': 'sk-q'}, 'auto', {'max_tokens': 1024}, ('max_tokens', 8192)),
        ({'id': 'c10', 'kind': 'agent', 'modelId': 'deepseek-r1-distill-7b', 'url': 'http://localhost:8000/v1', 'apiKey': ''}, 'high', {'max_tokens': 1024}, ('max_tokens', 8192)),
        ({'id': 'c11', 'kind': 'agent', 'modelId': 'gpt-5', 'url': 'http://localhost:8000/v1', 'apiKey': ''}, 'high', {'max_tokens': 1024}, ('max_completion_tokens', 8192)),
    ]

    def capture_handler(req: httpx.Request) -> httpx.Response:
        seen_payloads.append(json.loads(req.content.decode('utf-8')))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=Stream([b'data: [DONE]\n\n']))

    async def run():
        async with gateway_server(tmp_path, capture_handler) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for cfg, thinking, incoming, _ in cases:
                    gateway.config = cfg
                    gateway.thinking = thinking
                    async with client.stream(
                        'POST',
                        url,
                        headers={'Authorization': 'Bearer local-token'},
                        json={'model': cfg['modelId'], 'messages': [{'role': 'user', 'content': 'hello'}], **incoming},
                    ) as response:
                        assert response.status_code == 200
                        await response.aread()

    asyncio.run(run())
    assert len(seen_payloads) == len(cases)
    for (cfg, thinking, _, (field, limit)), payload in zip(cases, seen_payloads, strict=True):
        other = 'max_tokens' if field == 'max_completion_tokens' else 'max_completion_tokens'
        assert payload[field] == limit
        assert other not in payload
        assert gateway_output_limit(cfg, thinking) == (field, limit)
        assert _assistant_request(cfg, thinking).parameters == ((field, limit),)


def test_motion_max_tokens_preserves_self_hosted_and_openai_ceilings():
    from opendirector.application.motion.motion_generation import _motion_max_tokens
    from opendirector.integrations.chat_completions import CHAT_MAX_TOKENS, gateway_max_tokens

    self_hosted_gpt5 = {'url': 'http://localhost:8000/v1', 'modelId': 'gpt-5'}
    self_hosted_ds_flash = {'url': 'http://localhost:8000/v1', 'modelId': 'deepseek-flash'}
    self_hosted_ds_chat = {'url': 'http://localhost:8000/v1', 'modelId': 'deepseek-chat'}
    openai_legacy = {'url': 'https://api.openai.com/v1', 'modelId': 'gpt-4o'}

    assert _motion_max_tokens(self_hosted_gpt5, 'auto') == 32768
    assert _motion_max_tokens(self_hosted_gpt5, 'high') == 65536
    assert gateway_max_tokens(self_hosted_gpt5, 'high') == CHAT_MAX_TOKENS

    assert _motion_max_tokens(self_hosted_ds_flash, 'off') == 32768
    assert _motion_max_tokens(self_hosted_ds_flash, 'auto') == 65536
    assert _motion_max_tokens(self_hosted_ds_flash, 'high') == 131072
    assert gateway_max_tokens(self_hosted_ds_flash, 'high') == CHAT_MAX_TOKENS

    assert _motion_max_tokens(self_hosted_ds_chat, 'off') == 16384
    assert _motion_max_tokens(self_hosted_ds_chat, 'auto') == 32768
    assert gateway_max_tokens(self_hosted_ds_chat, 'high') == CHAT_MAX_TOKENS

    assert _motion_max_tokens(openai_legacy, 'auto') == 32768
    assert _motion_max_tokens(openai_legacy, 'high') == 65536
    assert gateway_max_tokens(openai_legacy, 'high') == CHAT_MAX_TOKENS


def test_sse_and_json_usage_observability_with_turn_summary(tmp_path):
    async def run():
        responses = iter([
            httpx.Response(
                200,
                headers={'content-type': 'text/event-stream'},
                stream=Stream([
                    b'data: {"choices":[{"index":0,"delta":{"reasoning_content":"step 1"}}]}\n\n',
                    b'data: {"choices":[],"usage":{"prompt_tokens":1000,"completion_tokens":120,"total_tokens":1120,'
                    b'"prompt_tokens_details":{"cached_tokens":750},'
                    b'"completion_tokens_details":{"reasoning_tokens":45}}}'
                ]),
            ),
            httpx.Response(
                200,
                headers={'content-type': 'application/json; charset=utf-8'},
                stream=Stream([
                    json.dumps({
                        'choices': [{'message': {'role': 'assistant', 'content': 'done'}}],
                        'usage': {
                            'prompt_tokens': 600,
                            'completion_tokens': 80,
                            'prompt_cache_hit_tokens': 450,
                            'prompt_cache_miss_tokens': 150,
                        },
                    }).encode()
                ]),
            ),
            httpx.Response(
                400,
                headers={'content-type': 'application/json'},
                stream=Stream([b'{"error":"bad request"}']),
            ),
        ])
        async with gateway_server(tmp_path, lambda _: next(responses)) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for expected_status in (200, 200, 400):
                    async with request(client, url) as response:
                        assert response.status_code == expected_status
                        await response.aread()
            summary = gateway.close()
            assert gateway.close() == summary

        rows = records(tmp_path)
        completed = [row for row in rows if row['event'] == 'model.completed']
        assert len(completed) == 3
        assert completed[0]['usage'] == {
            'promptTokens': 1000,
            'completionTokens': 120,
            'totalTokens': 1120,
            'cachedPromptTokens': 750,
            'cacheMissPromptTokens': 250,
            'reasoningTokens': 45,
        }
        assert completed[1]['usage'] == {
            'promptTokens': 600,
            'completionTokens': 80,
            'totalTokens': 680,
            'cachedPromptTokens': 450,
            'cacheMissPromptTokens': 150,
        }
        assert 'usage' not in completed[2]

        summaries = [row for row in rows if row['event'] == 'turn.usage']
        assert len(summaries) == 1
        assert summaries[0]['requestCount'] == 3
        assert summaries[0]['completedRequests'] == 2
        assert summaries[0]['usageReportedRequests'] == 2
        assert summaries[0]['promptTokens'] == 1600
        assert summaries[0]['completionTokens'] == 200
        assert summaries[0]['totalTokens'] == 1800
        assert summaries[0]['cachedPromptTokens'] == 1200
        assert summaries[0]['reasoningTokens'] == 45
        assert summaries[0]['cacheHitRate'] == 0.75
    asyncio.run(run())


def test_malformed_or_oversized_json_usage_never_breaks_forwarding(tmp_path):
    from opendirector.agent.model_gateway import MAX_JSON_USAGE_BYTES, normalize_usage

    assert normalize_usage(None) is None
    assert normalize_usage({'prompt_tokens': True, 'completion_tokens': -1}) is None

    async def run():
        oversized = b'{"padding":"' + (b'x' * (MAX_JSON_USAGE_BYTES + 32)) + b'","usage":{"prompt_tokens":10}}'
        async with gateway_server(tmp_path, lambda _: httpx.Response(
                200, headers={'content-type': 'application/json'}, stream=Stream([oversized[:4096], oversized[4096:]]))) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == oversized
            summary = gateway.close()
            assert summary['completedRequests'] == 1
            assert summary['usageReportedRequests'] == 0
            assert summary['cacheHitRate'] is None
    asyncio.run(run())


def test_split_sse_chunks_and_cache_read_write_token_dialects(tmp_path):
    async def run():
        stream = Stream([
            b'data: {"choices":[{"index":0,"delta":{"content":"hello"}}],"usage":{"input_tokens":800,"cache_read_input_tokens":600,"cache_creation_input_tokens":120}}\n\n',
            b'data: {"choices":[{"index":0,"delta":{"content":" world"}}],"usage":null}\n\n',
            b'data: {"choices":[],"usage":{"output_tokens":95,"output_tokens_details":{"reasoning_tokens":30}}}\n\n',
            b'data: [DONE]\n\n',
        ])
        async with gateway_server(
            tmp_path, lambda _: httpx.Response(200, headers={'content-type': 'text/event-stream'}, stream=stream)
        ) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    await response.aread()
            summary = gateway.close()

        completed = [row for row in records(tmp_path) if row['event'] == 'model.completed']
        assert len(completed) == 1
        assert completed[0]['usage'] == {
            'promptTokens': 800,
            'completionTokens': 95,
            'totalTokens': 895,
            'cachedPromptTokens': 600,
            'cacheWritePromptTokens': 120,
            'cacheMissPromptTokens': 200,
            'reasoningTokens': 30,
        }
        assert summary['cachedPromptTokens'] == 600
        assert summary['cacheWritePromptTokens'] == 120
        assert summary['cacheHitRate'] == 0.75
    asyncio.run(run())

REASONING_EFFORT_REJECTION = {
    'error': {
        'message': "litellm.UnsupportedParamsError: dashscope does not support parameters: ['reasoning_effort']",
    }
}
SSE_OK = b'data: {"choices":[{"index":0,"delta":{"content":"OK"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'


def test_gateway_retries_once_without_reasoning_effort_and_remembers_rejection(tmp_path):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, json=REASONING_EFFORT_REJECTION)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for _ in range(2):
                    async with request(client, url) as response:
                        assert response.status_code == 200
                        assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 3
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


def test_gateway_unrelated_400_forwards_body_without_changing_later_requests(tmp_path):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, json={'error': {'message': 'Unsupported model'}})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert await response.aread() == b'{"error":{"message":"Unsupported model"}}'
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'low'
    assert seen[1]['reasoning_effort'] == 'low'


@pytest.mark.parametrize(('config', 'thinking'), [
    ({'modelId': 'deepseek-reasoner', 'url': 'https://api.deepseek.com/v1', 'authMode': 'none'}, 'low'),
    ({'modelId': 'glm-5.3', 'url': 'https://open.bigmodel.cn/api/paas/v4', 'authMode': 'none'}, 'low'),
    ({'modelId': 'qwen-plus', 'url': 'https://api.atlascloud.ai/v1', 'authMode': 'none'}, 'high'),
])
def test_gateway_dedicated_hosts_keep_existing_no_retry_behavior(tmp_path, config, thinking):
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(400, json=REASONING_EFFORT_REJECTION)

    async def run():
        async with gateway_server(tmp_path, handler, thinking=thinking, config=config) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert json.loads(await response.aread()) == REASONING_EFFORT_REJECTION

    asyncio.run(run())
    assert len(seen) == 1
    assert seen[0]['reasoning_effort']


def test_gateway_detects_plain_text_explicit_rejection(tmp_path):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, content=b'Unknown parameter: reasoning_effort',
                                  headers={'content-type': 'text/plain'})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert 'reasoning_effort' in seen[0]
    assert 'reasoning_effort' not in seen[1]


@pytest.mark.parametrize('status', [401, 429, 500, 503])
def test_gateway_non_400_failures_do_not_retry_or_drop_reasoning_effort(tmp_path, status):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(status, json={'error': {'message': 'unrelated failure'}})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == status
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'low'
    assert seen[1]['reasoning_effort'] == 'low'


def test_gateway_final_explicit_rejection_returns_stable_code_to_loopback(tmp_path):
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(400, json=REASONING_EFFORT_REJECTION)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='high') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    body = json.loads(await response.aread())
                    assert body['error']['code'] == 'chat_reasoning_effort_rejected'
                    assert 'reasoning_effort' in body['error']['message'].lower()

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'high'
    assert 'reasoning_effort' not in seen[1]


def test_chat_completions_retries_once_and_keeps_reasoning_effort_omitted():
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, json=REASONING_EFFORT_REJECTION)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        for _ in range(2):
            events = [event async for event in provider.stream(
                config, {'model': 'fixture', 'messages': [{'role': 'user', 'content': 'hi'}],
                         'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'low'})]
            assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 3
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


def test_chat_completions_unrelated_400_does_not_change_later_payload():
    from opendirector.domain.generation import GenerationError
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, json={'error': {'message': 'Invalid model'}})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        payload = {'model': 'fixture', 'messages': [{'role': 'user', 'content': 'hi'}],
                   'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'medium'}
        with pytest.raises(GenerationError):
            async for _ in provider.stream(config, payload):
                pass
        events = [event async for event in provider.stream(config, payload)]
        assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'medium'
    assert seen[1]['reasoning_effort'] == 'medium'


def test_chat_completions_final_explicit_rejection_uses_reasoning_error_code():
    from opendirector.domain.generation import GenerationError
    from opendirector.integrations.chat_completions import ChatCompletions
    from opendirector_api.localization import localized_error_for_language

    config = {'modelId': 'fixture', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(400, json=REASONING_EFFORT_REJECTION)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        with pytest.raises(GenerationError) as caught:
            async for _ in provider.stream(
                config, {'model': 'fixture', 'messages': [{'role': 'user', 'content': 'hi'}],
                         'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'high'}):
                pass
        details = caught.value.details
        assert details.providerCode == 'chat_reasoning_effort_rejected'
        assert 'reasoning_effort' in details.message and '推理强度' in details.message
        assert caught.value.code == 'chat_reasoning_effort_rejected'
        english = localized_error_for_language(
            'en-US', chinese=details.message, status=caught.value.status, code=caught.value.code)
        assert 'reasoning effort' in english and 'unavailable' not in english.lower()

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'high'
    assert 'reasoning_effort' not in seen[1]

def test_reasoning_effort_rejection_detection_requires_the_rejected_field():
    from opendirector.integrations.chat_completions import reasoning_effort_rejected

    assert reasoning_effort_rejected(400, json.dumps({
        'error': {'message': 'Unsupported parameter', 'param': 'reasoning_effort',
                  'type': 'invalid_request_error'},
    }).encode())
    assert reasoning_effort_rejected(
        400, b"litellm.UnsupportedParamsError: dashscope does not support parameters: ['reasoning_effort']")
    assert not reasoning_effort_rejected(400, json.dumps({
        'error': {'message': 'Invalid value for temperature; reasoning_effort was also present.',
                  'param': 'temperature', 'type': 'invalid_request_error'},
        'request': {'reasoning_effort': 'high'},
    }).encode())
    assert not reasoning_effort_rejected(400, b'Invalid API key; request body: {"reasoning_effort":"high"}')
    assert not reasoning_effort_rejected(400, b'Invalid API key: {"reasoning_effort":"high"}')


def test_gateway_rejection_memory_persists_across_instances(tmp_path):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, json=REASONING_EFFORT_REJECTION)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK
        assert len(seen) == 2
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK
        assert len(seen) == 3

    asyncio.run(run())
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


def test_gateway_unrelated_400_echoing_reasoning_effort_does_not_retry(tmp_path):
    seen = []
    unrelated = b'Invalid API key; request body: {"reasoning_effort":"high"}'

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, content=unrelated, headers={'content-type': 'text/plain'})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='high') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert await response.aread() == unrelated
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'high'
    assert seen[1]['reasoning_effort'] == 'high'


def test_chat_completions_unrelated_400_with_reasoning_effort_in_echo_does_not_retry():
    from opendirector.domain.generation import GenerationError
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-echo', 'url': 'https://echo-gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []
    unrelated = {
        'error': {
            'message': 'Invalid value for temperature. The request also included reasoning_effort.',
            'type': 'invalid_request_error',
            'param': 'temperature',
        },
        'request': {'reasoning_effort': 'medium'},
    }

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, json=unrelated)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        payload = {'model': 'fixture-echo', 'messages': [{'role': 'user', 'content': 'hi'}],
                   'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'medium'}
        with pytest.raises(GenerationError):
            async for _ in provider.stream(config, payload):
                pass
        events = [event async for event in provider.stream(config, payload)]
        assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'medium'
    assert seen[1]['reasoning_effort'] == 'medium'


REASONING_EFFORT_FALSE_NEGATIVE_CASES = [
    pytest.param(
        b'{"error":{"message":"reasoning_effort: Extra inputs are not permitted"}}',
        'application/json', id='colon-extra-inputs'),
    pytest.param(
        b"reasoning_effort='low' is not supported",
        'text/plain', id='quoted-value-not-supported'),
    pytest.param(
        b'{"error":{"message":"invalid value for reasoning_effort: \'low\'"}}',
        'application/json', id='invalid-value'),
    pytest.param(
        b'Unsupported parameter:\nreasoning_effort',
        'text/plain', id='newline-unsupported-parameter'),
    pytest.param(
        json.dumps({'error': {'message': "Invalid value 'low' for reasoning_effort"}}).encode(),
        'application/json', id='invalid-value-before-for-field'),
    pytest.param(
        json.dumps({'error': {'message': "Unsupported value 'low' for reasoning_effort"}}).encode(),
        'application/json', id='unsupported-value-before-for-field'),
    pytest.param(
        json.dumps({'error': {'message': 'reasoning_effort has invalid value'}}).encode(),
        'application/json', id='field-has-invalid-value'),
    pytest.param(
        b'reasoning_effort value is invalid',
        'text/plain', id='field-value-is-invalid'),
    pytest.param(
        json.dumps({'error': {'message': 'reasoning_effort is not accepted'}}).encode(),
        'application/json', id='field-not-accepted'),
    pytest.param(
        json.dumps({'error': {'message': 'The reasoning_effort parameter is not supported'}}).encode(),
        'application/json', id='definite-parameter-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': 'The reasoning_effort parameter is invalid'}}).encode(),
        'application/json', id='definite-parameter-invalid'),
    pytest.param(
        b'reasoning_effort parameter is not supported',
        'text/plain', id='parameter-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': 'The model does not support the reasoning_effort parameter'}}).encode(),
        'application/json', id='model-does-not-support-parameter'),
    pytest.param(
        json.dumps({'error': {'message': "does not support parameters: ['temperature', 'reasoning_effort']"}}).encode(),
        'application/json', id='field-list-later-entry'),
    pytest.param(
        json.dumps({'error': {'message': "Parameter 'reasoning_effort' is not supported"}}).encode(),
        'application/json', id='single-quoted-parameter-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': 'Parameter "reasoning_effort" is not supported'}}).encode(),
        'application/json', id='double-quoted-parameter-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': 'The "reasoning_effort" parameter is not supported'}}).encode(),
        'application/json', id='quoted-field-parameter-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': 'Field `reasoning_effort` is not allowed'}}).encode(),
        'application/json', id='backtick-field-not-allowed'),
    pytest.param(
        json.dumps({'error': {'message': "Extra input 'reasoning_effort' not permitted"}}).encode(),
        'application/json', id='quoted-extra-input-not-permitted'),
    pytest.param(
        json.dumps({'error': {'message': 'Unrecognized request argument supplied: reasoning_effort'}}).encode(),
        'application/json', id='unrecognized-request-argument-supplied'),
    pytest.param(
        b"Passing 'reasoning_effort' is not supported",
        'text/plain', id='passing-quoted-field-not-supported'),
    pytest.param(
        json.dumps({'error': {'message': "The value 'low' is not supported for reasoning_effort"}}).encode(),
        'application/json', id='value-not-supported-for-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameter(s): reasoning_effort'}}).encode(),
        'application/json', id='plural-marker-unsupported-parameter'),
    pytest.param(
        json.dumps({'error': {'message': "Unsupported parameter(s): 'reasoning_effort'"}}).encode(),
        'application/json', id='plural-marker-single-quoted-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameter(s): "reasoning_effort"'}}).encode(),
        'application/json', id='plural-marker-double-quoted-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameter (reasoning_effort)'}}).encode(),
        'application/json', id='unsupported-parameter-parenthesized-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid parameter (reasoning_effort)'}}).encode(),
        'application/json', id='invalid-parameter-parenthesized-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameters: temperature, reasoning_effort'}}).encode(),
        'application/json', id='unsupported-parameter-comma-list'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid parameters: temperature, reasoning_effort'}}).encode(),
        'application/json', id='invalid-parameter-comma-list'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameters: temperature and reasoning_effort'}}).encode(),
        'application/json', id='unsupported-parameter-and-list'),
    pytest.param(
        b'No such parameter reasoning_effort',
        'text/plain', id='no-such-parameter'),
]

REASONING_EFFORT_FALSE_POSITIVE_CASES = [
    pytest.param(
        b'{"error":{"message":"Invalid value for temperature, reasoning_effort was also provided"}}',
        'application/json', id='comma-other-field'),
    pytest.param(
        b'{"error":{"message":"Invalid value for parameter temperature: must be <= 2 (reasoning_effort was supplied by the client)."}}',
        'application/json', id='parenthetical-other-field'),
    pytest.param(
        b'{"error":{"message":"Invalid value for parameter temperature: reasoning_effort was also supplied"}}',
        'application/json', id='colon-other-field'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid API key', 'request': {'reasoning_effort': 'low'}}}).encode(),
        'application/json', id='structured-request-echo'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid API key: {"reasoning_effort":"low"}'}}).encode(),
        'application/json', id='message-embedded-json-echo'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid value for temperature; reasoning_effort not validated'}}).encode(),
        'application/json', id='other-field-validated-not-rejected'),
    pytest.param(
        b'Invalid API key: "reasoning_effort":"low"',
        'text/plain', id='plain-quoted-json-echo'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid parameter (reasoning_effort was supplied by the client)'}}).encode(),
        'application/json', id='parenthesized-other-field-description'),
    pytest.param(
        json.dumps({'error': {'message': 'Invalid parameters: temperature (reasoning_effort was supplied by the client)'}}).encode(),
        'application/json', id='parameter-list-other-field-description'),
    pytest.param(
        json.dumps({'error': {'message': 'Unsupported parameters: temperature (reasoning_effort was supplied)'}}).encode(),
        'application/json', id='unsupported-parameter-other-field-description'),
]


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_NEGATIVE_CASES)
def test_reasoning_effort_rejection_detection_accepts_local_field_messages(body, content_type):
    from opendirector.integrations.chat_completions import reasoning_effort_rejected

    assert reasoning_effort_rejected(400, body)


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_POSITIVE_CASES)
def test_reasoning_effort_rejection_detection_ignores_other_field_messages(body, content_type):
    from opendirector.integrations.chat_completions import reasoning_effort_rejected

    assert not reasoning_effort_rejected(400, body)


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_NEGATIVE_CASES)
def test_chat_completions_retries_local_reasoning_effort_field_rejection(body, content_type):
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-local-rejection', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, content=body, headers={'content-type': content_type})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        payload = {'model': 'fixture-local-rejection', 'messages': [{'role': 'user', 'content': 'hi'}],
                   'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'low'}
        for _ in range(2):
            events = [event async for event in provider.stream(config, payload)]
            assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 3
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_POSITIVE_CASES)
def test_chat_completions_other_field_rejection_does_not_retry_or_drop_reasoning_effort(body, content_type):
    from opendirector.domain.generation import GenerationError
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-other-field', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, content=body, headers={'content-type': content_type})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        payload = {'model': 'fixture-other-field', 'messages': [{'role': 'user', 'content': 'hi'}],
                   'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'medium'}
        with pytest.raises(GenerationError):
            async for _ in provider.stream(config, payload):
                pass
        events = [event async for event in provider.stream(config, payload)]
        assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'medium'
    assert seen[1]['reasoning_effort'] == 'medium'


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_NEGATIVE_CASES)
def test_gateway_retries_local_reasoning_effort_field_rejection(tmp_path, body, content_type):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, content=body, headers={'content-type': content_type})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]


@pytest.mark.parametrize(('body', 'content_type'), REASONING_EFFORT_FALSE_POSITIVE_CASES)
def test_gateway_other_field_rejection_does_not_retry_or_drop_reasoning_effort(tmp_path, body, content_type):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            return httpx.Response(400, content=body, headers={'content-type': content_type})
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='medium') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 400
                    assert await response.aread() == body
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'medium'
    assert seen[1]['reasoning_effort'] == 'medium'


def test_gateway_timeout_does_not_retry_or_drop_reasoning_effort(tmp_path):
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if len(seen) == 1:
            raise httpx.ReadTimeout('upstream timeout')
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 502
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 2
    assert seen[0]['reasoning_effort'] == 'low'
    assert seen[1]['reasoning_effort'] == 'low'


def test_reasoning_effort_state_key_normalizes_only_scheme_and_host():
    from opendirector.integrations.chat_completions import reasoning_effort_state_key

    assert reasoning_effort_state_key({
        'url': 'HTTPS://Gateway.Example.COM:8443/V1/Models/',
        'modelId': 'Provider/Model-A',
    }) == ('https://gateway.example.com:8443/V1/Models', 'Provider/Model-A')
    assert reasoning_effort_state_key({
        'url': 'https://User:Pass@Gateway.Example.COM:8443/V1',
        'modelId': 'Provider/Model-A',
    }) == ('https://User:Pass@gateway.example.com:8443/V1', 'Provider/Model-A')
    assert reasoning_effort_state_key({
        'url': 'https://gateway.example.com/V1', 'modelId': 'Provider/Model-A',
    }) != reasoning_effort_state_key({
        'url': 'https://gateway.example.com/v1', 'modelId': 'Provider/Model-A',
    })
    assert reasoning_effort_state_key({
        'url': 'https://gateway.example.com/V1', 'modelId': 'Provider/Model-A',
    }) != reasoning_effort_state_key({
        'url': 'https://gateway.example.com/V1', 'modelId': 'provider/model-a',
    })
    assert reasoning_effort_state_key({
        'url': 'HTTPS://Gateway.Example.COM/V1/', 'modelId': 'Provider/Model-A',
    }) == reasoning_effort_state_key({
        'url': 'https://gateway.example.com/V1', 'modelId': 'Provider/Model-A',
    })


def test_chat_completions_rejection_memory_isolated_by_url_path_and_model_case():
    from opendirector.integrations.chat_completions import ChatCompletions

    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, json=REASONING_EFFORT_REJECTION)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    payload = {'model': 'fixture', 'messages': [{'role': 'user', 'content': 'hi'}],
               'stream': True, 'max_tokens': 1024, 'reasoning_effort': 'low'}

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        for config in (
            {'modelId': 'Provider/Model-A', 'url': 'https://gateway.example.com/V1', 'apiKey': 'secret'},
            {'modelId': 'Provider/Model-A', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'},
            {'modelId': 'provider/model-a', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'},
        ):
            before = len(seen)
            events = [event async for event in provider.stream(config, payload)]
            assert events == [{'type': 'delta', 'text': 'OK'}]
            assert len(seen) == before + 2
            assert seen[before]['reasoning_effort'] == 'low'
            assert 'reasoning_effort' not in seen[before + 1]

        before = len(seen)
        events = [event async for event in provider.stream(
            {'modelId': 'Provider/Model-A', 'url': 'HTTPS://Gateway.Example.COM/V1/', 'apiKey': 'secret'},
            payload,
        )]
        assert events == [{'type': 'delta', 'text': 'OK'}]
        assert len(seen) == before + 1
        assert 'reasoning_effort' not in seen[before]

    asyncio.run(run())


def test_compaction_summary_requests_disable_turn_reasoning(tmp_path):
    seen = []

    def capture_handler(request):
        seen.append(json.loads(request.content))
        return httpx.Response(
            200,
            headers={'content-type': 'text/event-stream'},
            stream=Stream([b'data: [DONE]\n\n']),
        )

    summary = [
        {'role': 'system', 'content': COMPACTION_SYSTEM_PROMPT},
        {'role': 'user', 'content': [{'type': 'text', 'text': '<conversation>old work</conversation>'}]},
    ]
    ordinary = [
        {'role': 'system', 'content': 'OpenDirector agent instructions.'},
        {'role': 'user', 'content': f'Quote this instruction: {COMPACTION_SYSTEM_PROMPT} Output only the summary.'},
        {'role': 'assistant', 'content': 'Noted the context summarization assistant wording.'},
    ]

    async def run():
        async with gateway_server(tmp_path, capture_handler) as (gateway, url):
            configs = [
                {'modelId': 'glm-4.5', 'url': 'https://open.bigmodel.cn/api/paas/v4', 'authMode': 'none'},
                {'modelId': 'deepseek-chat', 'url': 'https://api.deepseek.com/v1', 'authMode': 'none'},
            ]
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for cfg in configs:
                    gateway.config, gateway.thinking = cfg, 'high'
                    for messages in (ordinary, summary):
                        async with client.stream(
                            'POST',
                            url,
                            headers={'Authorization': 'Bearer local-token'},
                            json={'messages': messages},
                        ) as response:
                            assert response.status_code == 200
                            await response.aread()

    asyncio.run(run())
    assert len(seen) == 4
    glm_ordinary, glm_summary, deepseek_ordinary, deepseek_summary = seen
    assert glm_ordinary['reasoning_effort'] == 'max'
    assert 'reasoning_effort' not in glm_summary
    assert deepseek_ordinary['thinking'] == {'type': 'enabled'}
    assert deepseek_ordinary['reasoning_effort'] == 'max'
    assert deepseek_summary['thinking'] == {'type': 'disabled'}
    assert 'reasoning_effort' not in deepseek_summary
    assert glm_ordinary['max_tokens'] > 4096
    assert deepseek_ordinary['max_tokens'] > 4096
    assert glm_summary['max_tokens'] == 4096
    assert deepseek_summary['max_tokens'] == 4096


def test_compaction_summary_requests_cap_output_tokens(tmp_path):
    from opendirector.agent.model_gateway import COMPACTION_MAX_TOKENS
    from opendirector.integrations.chat_completions import gateway_max_tokens

    summary = [
        {'role': 'system', 'content': COMPACTION_SYSTEM_PROMPT},
        {'role': 'user', 'content': [{'type': 'text', 'text': '<conversation>old work</conversation>'}]},
    ]
    ordinary = [
        {'role': 'user', 'content': f'Please explain: {COMPACTION_SYSTEM_PROMPT} Output only the summary.'},
    ]
    seen = []

    def capture_handler(req: httpx.Request) -> httpx.Response:
        seen.append(json.loads(req.content))
        return httpx.Response(
            200,
            headers={'content-type': 'text/event-stream'},
            stream=Stream([b'data: [DONE]\n\n']),
        )

    configs = [
        ({'modelId': 'glm-4.5', 'url': 'https://open.bigmodel.cn/api/paas/v4', 'authMode': 'none'}, 'max_tokens'),
        ({'modelId': 'gpt-5', 'url': 'https://api.openai.com/v1', 'authMode': 'none'}, 'max_completion_tokens'),
    ]
    requests = [
        (summary, {}),
        (summary, {'max_tokens': 2048}),
        (summary, {'max_completion_tokens': 1024}),
        (ordinary, {'max_tokens': 2048}),
    ]

    async def run():
        async with gateway_server(tmp_path, capture_handler) as (gateway, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for cfg, _ in configs:
                    gateway.config = cfg
                    gateway.thinking = 'high'
                    for messages, incoming in requests:
                        async with client.stream(
                            'POST',
                            url,
                            headers={'Authorization': 'Bearer local-token'},
                            json={'messages': messages, **incoming},
                        ) as response:
                            assert response.status_code == 200
                            await response.aread()

    asyncio.run(run())
    assert len(seen) == len(configs) * len(requests)
    for index, (cfg, field) in enumerate(configs):
        outputs = seen[index * len(requests):(index + 1) * len(requests)]
        assert [payload[field] for payload in outputs[:3]] == [COMPACTION_MAX_TOKENS, 2048, 1024]
        assert outputs[3][field] == gateway_max_tokens(cfg, 'high') > COMPACTION_MAX_TOKENS


def test_compaction_detection_requires_summarization_system_message():
    from opendirector.agent.model_gateway import is_compaction_request

    summary = [
        {'role': 'system', 'content': COMPACTION_SYSTEM_PROMPT},
        {'role': 'user', 'content': [{'type': 'text', 'text': '<conversation>old work</conversation>'}]},
    ]
    assert is_compaction_request(summary)
    assert is_compaction_request([
        {'role': 'developer', 'content': [{'type': 'text', 'text': f'  {COMPACTION_SYSTEM_PROMPT}'}]},
        {'role': 'user', 'content': 'summarize'},
    ])
    assert not is_compaction_request([
        {'role': 'system', 'content': 'OpenDirector agent instructions.'},
        {'role': 'user', 'content': COMPACTION_SYSTEM_PROMPT},
        {'role': 'assistant', 'content': f'Quoted: {COMPACTION_SYSTEM_PROMPT}'},
        {'role': 'tool', 'content': COMPACTION_SYSTEM_PROMPT},
    ])
    assert not is_compaction_request([
        {'role': 'system', 'content': f'Follow these notes: {COMPACTION_SYSTEM_PROMPT}'},
    ])
    assert not is_compaction_request(None)


def test_mixed_case_data_uri_is_summarised_in_the_trace_but_sent_unchanged(tmp_path):
    raw = b'\x89PNG' + b'z' * 3000
    uri = 'DATA:IMAGE/PNG;BASE64,' + base64.b64encode(raw).decode()
    text = 'Attached media from tool result:\n' + uri
    sent = []

    def handler(upstream):
        sent.append(json.loads(upstream.content))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=b'ok')

    async def run():
        async with gateway_server(tmp_path, handler) as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with client.stream('POST', url, headers={'Authorization': 'Bearer local-token'},
                                         json={'messages': [{'role': 'user', 'content': text}]}) as response:
                    assert response.status_code == 200
                    assert await response.aread() == b'ok'
    asyncio.run(run())
    assert [item['messages'][0]['content'] for item in sent] == [text]
    traced = next(r for r in records(tmp_path) if r['event'] == 'model.request')['payload']['messages']
    assert traced[0]['content'] == 'Attached media from tool result:\n' + _summary(raw, 'IMAGE/PNG')
    assert base64.b64encode(raw).decode() not in (tmp_path / 'model.jsonl').read_text()
