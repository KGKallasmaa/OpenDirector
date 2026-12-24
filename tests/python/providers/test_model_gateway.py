import asyncio
import base64
import hashlib
import io
import json
from contextlib import asynccontextmanager
from datetime import datetime, timezone
from email.parser import BytesParser
from email.policy import default
from uuid import uuid4

import httpx
import pytest
from generation_helpers import new_project, prepared, tasks
from opendirector.agent.model_gateway import ModelGateway
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.local_models import load_catalog
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.integrations import tos_transfer as transfer
from opendirector.integrations import vllm_omni_image
from opendirector.integrations.generation_errors import transport_failure
from opendirector.integrations.http_settings import MODEL_HTTP_HOOKS
from opendirector.integrations.providers import GenerationProviders
from PIL import Image

# Model gateway

# Exercise HTTP framing and interrupted model transport with real loopback clients.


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


@pytest.mark.cpu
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


@pytest.mark.cpu
def test_one_turn_attachments_reach_the_model_request_but_never_the_trace(tmp_path):
    from opendirector.agent.attachments import ImageAttachment

    attachment = ImageAttachment(
        asset_id='asset-a', revision=1, fingerprint='sha256:a',
        mime_type='image/jpeg', source_mime_type='image/png',
        width=8, height=6, bytes=5, data=b'bytes',
    )
    forwarded = []

    def handler(upstream):
        forwarded.append(json.loads(upstream.content))
        return httpx.Response(200, headers={'content-type': 'text/event-stream'},
                              content=b'data: [DONE]\r\n\r\n')

    async def run():
        trace = tmp_path / 'model.jsonl'
        gateway = ModelGateway(
            {'modelId': 'fixture', 'url': 'http://provider.invalid', 'authMode': 'none'},
            'auto', 'local-token', 'project', 'turn',
            httpx.MockTransport(handler), trace_path=trace, attachments=(attachment,),
        )
        server = await asyncio.start_server(gateway.connect, '127.0.0.1', 0)
        try:
            port = server.sockets[0].getsockname()[1]
            async with httpx.AsyncClient(trust_env=False, timeout=5) as client:
                response = await client.post(
                    f'http://127.0.0.1:{port}/chat/completions',
                    headers={'Authorization': 'Bearer local-token'},
                    json={'messages': [{'role': 'user', 'content': 'describe'}]},
                )
                assert response.status_code == 200
                compacted = await client.post(
                    f'http://127.0.0.1:{port}/chat/completions',
                    headers={'Authorization': 'Bearer local-token'},
                    json={'messages': [{'role': 'system', 'content': COMPACTION_SYSTEM_PROMPT},
                                       {'role': 'user', 'content': 'summarize'}]},
                )
                assert compacted.status_code == 200
            await asyncio.gather(*list(gateway.active))
        finally:
            server.close()
            await server.wait_closed()
        encoded = base64.b64encode(b'bytes').decode()
        first = forwarded[0]['messages'][-1]['content']
        assert first[0] == {'type': 'text', 'text': 'describe'}
        assert first[1]['type'] == 'image_url'
        assert first[1]['image_url']['url'] == f'data:image/jpeg;base64,{encoded}'
        second = forwarded[1]['messages'][-1]['content']
        assert second == 'summarize'
        stored = trace.read_text()
        assert encoded not in stored and 'data:image' not in stored
        assert _summary(b'bytes', 'image/jpeg') in stored
    asyncio.run(run())


@pytest.mark.cpu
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


@pytest.mark.cpu
def test_trace_safe_payload_matches_data_uri_markers_regardless_of_case():
    for marker in [
        'DATA:IMAGE/PNG;BASE64,',
        'Data:image/png;Base64,',
        'data:IMAGE/PNG;Base64,',
        'DATA:image/png;base64,',
    ]:
        from opendirector.agent.model_gateway import trace_safe_payload

        raw = b'\x89PNG' + b'y' * 300
        uri = marker + base64.b64encode(raw).decode()
        expected = _summary(raw, marker[len('data:'):marker.index(';')])
        assert trace_safe_payload('tool result: ' + uri + ' done') == 'tool result: ' + expected + ' done'
        assert trace_safe_payload({'image_url': {'url': uri}}) == {'image_url': {'url': expected}}
        assert trace_safe_payload([uri + '\nnext line', 'plain text']) == [expected + '\nnext line', 'plain text']


@pytest.mark.cpu
def test_case_insensitive_match_stays_ascii_and_keeps_adjacent_unicode_text():
    for neighbour in ['\u017f', '\u0131', '\u212a']:
        from opendirector.agent.model_gateway import trace_safe_payload

        raw = b'\x89PNG' + b'u' * 30
        encoded = base64.b64encode(raw).decode().rstrip('=')
        assert trace_safe_payload('DATA:IMAGE/PNG;BASE64,' + encoded + neighbour + ' tail') \
            == _summary(raw, 'IMAGE/PNG') + neighbour + ' tail'
        assert trace_safe_payload('data:image/p' + neighbour + 'g;base64,' + encoded) \
            == 'data:image/p' + neighbour + 'g;base64,' + encoded


@pytest.mark.cpu
def test_trace_summarises_inline_media_but_forwards_it_unchanged(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_trace_summarises_inline_media_but_forwards_it_unchanged(tmp_path)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_disabled_trace_never_summarises_the_request(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_trace_failure_never_fails_the_live_request(tmp_path, monkeypatch)


def check_trace_summarises_inline_media_but_forwards_it_unchanged(tmp_path):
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


def check_disabled_trace_never_summarises_the_request(tmp_path, monkeypatch):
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


def check_trace_failure_never_fails_the_live_request(tmp_path, monkeypatch):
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


@pytest.mark.cpu
def test_mid_stream_failure_is_not_a_completed_response(tmp_path_factory):
    for failure in [httpx.ReadTimeout('private'), httpx.RemoteProtocolError('private')]:
        tmp_path = tmp_path_factory.mktemp('case')
        check_mid_stream_failure_is_not_a_completed_response(tmp_path, failure)


def check_mid_stream_failure_is_not_a_completed_response(tmp_path, failure):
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


@pytest.mark.cpu
def test_cancellation_closes_upstream_without_completing_body(tmp_path_factory):
    for broken_cleanup in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        check_cancellation_closes_upstream_without_completing_body(tmp_path, broken_cleanup)


def check_cancellation_closes_upstream_without_completing_body(tmp_path, broken_cleanup):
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


@pytest.mark.cpu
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


@pytest.mark.cpu
def test_failure_before_response_headers_has_a_bounded_error(tmp_path_factory):
    for kind, expected in [('transport', 502), ('validation', 413)]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_failure_before_response_headers_has_a_bounded_error(tmp_path, monkeypatch, kind, expected)


def check_failure_before_response_headers_has_a_bounded_error(tmp_path, monkeypatch, kind, expected):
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


@pytest.mark.cpu
def test_malformed_reasoning_metadata_cannot_break_forwarding(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_malformed_reasoning_metadata_cannot_break_forwarding(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_sse_and_json_usage_observability_with_turn_summary(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_malformed_or_oversized_json_usage_never_breaks_forwarding(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_split_sse_chunks_and_cache_read_write_token_dialects(tmp_path)


def check_malformed_reasoning_metadata_cannot_break_forwarding(tmp_path):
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


@pytest.mark.cpu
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


@pytest.mark.cpu
def test_openai_gpt5_replaces_incoming_max_tokens_and_deepseek_matches_admission(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_openai_gpt5_replaces_incoming_max_tokens_and_deepseek_matches_admission(tmp_path)
    check_motion_max_tokens_preserves_self_hosted_and_openai_ceilings()


def check_openai_gpt5_replaces_incoming_max_tokens_and_deepseek_matches_admission(tmp_path):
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


def check_motion_max_tokens_preserves_self_hosted_and_openai_ceilings():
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


def check_sse_and_json_usage_observability_with_turn_summary(tmp_path):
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


def check_malformed_or_oversized_json_usage_never_breaks_forwarding(tmp_path):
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


def check_split_sse_chunks_and_cache_read_write_token_dialects(tmp_path):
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



@pytest.mark.cpu
def test_compaction_summary_requests_disable_turn_reasoning(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_compaction_summary_requests_disable_turn_reasoning(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_compaction_summary_requests_cap_output_tokens(tmp_path)


def check_compaction_summary_requests_disable_turn_reasoning(tmp_path):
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


def check_compaction_summary_requests_cap_output_tokens(tmp_path):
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


@pytest.mark.cpu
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


@pytest.mark.cpu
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


# Model http logging

@pytest.mark.cpu
def test_logs_each_query_submission_poll_and_cancel(caplog):
    caplog.set_level('DEBUG', logger='opendirector.integrations.http_settings')

    async def run():
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=httpx.MockTransport(lambda request: httpx.Response(200, json={'ok': True}))) as client:
            for method, path in [('GET', '/models'), ('POST', '/chat/completions'), ('GET', '/videos/1'), ('GET', '/videos/1/content'), ('DELETE', '/videos/1')]:
                async with client.stream(method, 'http://model.test' + path, json={'prompt': 'hello'}) as response:
                    assert json.loads(await response.aread()) == {'ok': True}
    asyncio.run(run())
    events = [(record.message.split(' ', 1)[0], json.loads(record.message.split(' ', 1)[1])) for record in caplog.records]
    assert [name for name, _ in events] == ['model.request', 'model.response'] * 5
    assert len({event['call_id'] for name, event in events if name == 'model.request'}) == 5
    assert [event['method'] for name, event in events if name == 'model.request'] == ['GET', 'POST', 'GET', 'GET', 'DELETE']


@pytest.mark.cpu
def test_logs_timeout_without_credentials_or_media(caplog):
    caplog.set_level('DEBUG', logger='opendirector.integrations.http_settings')

    async def fail(request):
        raise httpx.ReadTimeout('private-error', request=request)

    async def run():
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=httpx.MockTransport(fail)) as client:
            try:
                async with client.stream('POST', 'http://model.test/images/edits?token=private-query',
                    headers={'Authorization': 'Bearer private-key'}, data={'prompt': 'edit'},
                    files=[('image', ('ref.png', b'private-media', 'image/png'))]):
                    pass
            except httpx.ReadTimeout:
                transport_failure('submit', timeout=True)
            else:
                pytest.fail('Expected timeout')
    asyncio.run(run())
    assert all(secret not in caplog.text for secret in ['private-error', 'private-query', 'private-key', 'private-media'])
    assert 'model.request' in caplog.text and 'model.error' in caplog.text
    assert 'TimeoutException' in caplog.text


@pytest.mark.cpu
def test_malformed_url_in_prompt_does_not_prevent_request(caplog):
    caplog.set_level('DEBUG', logger='opendirector.integrations.http_settings')
    received = []

    def handle(request):
        received.append(json.loads(request.content))
        return httpx.Response(200, json={'ok': True})

    async def run():
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=httpx.MockTransport(handle)) as client:
            async with client.stream('POST', 'http://model.test/images/generations', json={'prompt': 'https://[reference'}) as response:
                assert response.status_code == 200
    asyncio.run(run())
    assert received == [{'prompt': 'https://[reference'}]
    assert 'model.request' in caplog.text and 'model.response' in caplog.text


@pytest.mark.cpu
def test_redirect_hops_and_convenience_methods_are_logged(caplog):
    caplog.set_level('DEBUG', logger='opendirector.integrations.http_settings')

    def handle(request):
        if request.url.path == '/start':
            return httpx.Response(302, headers={'location': '/final'})
        return httpx.Response(200, json={'ok': True})

    async def run():
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=httpx.MockTransport(handle)) as client:
            response = await client.get('http://model.test/start', follow_redirects=True)
            assert response.json() == {'ok': True}
    asyncio.run(run())
    events = [(record.message.split(' ', 1)[0], json.loads(record.message.split(' ', 1)[1])) for record in caplog.records]
    assert [name for name, _ in events] == ['model.request', 'model.response'] * 2
    assert events[0][1]['url'].endswith('/start') and events[2][1]['url'].endswith('/final')
    assert events[1][1]['status'] == 302 and events[3][1]['status'] == 200
    assert events[0][1]['call_id'] == events[1][1]['call_id']
    assert events[2][1]['call_id'] == events[3][1]['call_id']
    assert events[0][1]['call_id'] != events[2][1]['call_id']


@pytest.mark.cpu
def test_entrypoint_uses_one_logging_format():
    from opendirector_api.server import logging_config

    config = logging_config('debug')
    assert config['loggers']['opendirector']['level'] == 'DEBUG'
    assert config['loggers']['uvicorn']['level'] == 'DEBUG'
    assert config['root']['handlers'] == ['console']
    assert config['handlers']['console']['formatter'] == 'console'


@pytest.mark.cpu
def test_info_level_omits_request_parameters(caplog):
    caplog.set_level('INFO', logger='opendirector.integrations.http_settings')

    async def run():
        async with httpx.AsyncClient(event_hooks=MODEL_HTTP_HOOKS, transport=httpx.MockTransport(lambda request: httpx.Response(200))) as client:
            await client.post('http://model.test/image', json={'prompt': 'debug-only-prompt'})
    asyncio.run(run())
    assert 'model.response' in caplog.text
    assert 'model.request' not in caplog.text
    assert 'debug-only-prompt' not in caplog.text


# Vllm omni image

ZIMAGE = {'kind': 'image', 'url': 'http://gpu-box:8200/v1', 'modelId': 'Tongyi-MAI/Z-Image-Turbo', 'apiKey': 'token'}


def png():
    out = io.BytesIO()
    Image.new('RGB', (16, 12), 'blue').save(out, 'PNG')
    return out.getvalue()


@pytest.mark.cpu
def test_z_image_profile_accepts_one_image_and_routes_to_its_adapter():
    rules = input_rules(ZIMAGE)
    assert rules['profile'] == 'vllm-omni-image' and rules['allowedKinds'] == ['text', 'image'] and rules['maxImages'] == 1
    assert input_rules({**ZIMAGE, 'url': 'https://example.test/omni/v1', 'modelId': 'z-image-turbo'})['profile'] == 'vllm-omni-image'
    assert input_rules({**ZIMAGE, 'kind': 'video'})['profile'] == 'compatible'
    assert input_rules({**ZIMAGE, 'modelId': 'Tongyi-MAI/Z-Image'})['profile'] == 'compatible'
    providers = GenerationProviders(None)
    assert providers._profile_adapter(ZIMAGE) is providers.vllm_omni_image
    assert providers._profile_adapter({**ZIMAGE, 'protocol': 'openai', 'authMode': 'none'}) is providers.vllm_omni_image
    assert providers._profile_adapter({**ZIMAGE, 'modelId': 'other'}) is None
    with pytest.raises(ProjectError, match='只用于图片生成'):
        providers.vllm_omni_image.validate('video', ZIMAGE)


def make_project_case(tmp_path):
    store, pid, session = new_project(tmp_path, '出图测试')
    return store, {'id': str(pid)}, session, CreationToolAssets(store)


@pytest.fixture
def project(tmp_path):
    return make_project_case(tmp_path)


def server(posts, reply, authorization='Bearer token'):
    def handle(request):
        assert request.headers.get('authorization') == authorization
        assert request.method == 'POST'
        if request.url.path == '/v1/images/edits':
            message = BytesParser(policy=default).parsebytes(
                ('Content-Type: ' + request.headers['content-type'] + '\r\n\r\n').encode() + request.read())
            parts = list(message.iter_parts())
            fields = {part.get_param('name', header='content-disposition'): part.get_payload(decode=True).decode()
                      for part in parts if part.get_filename() is None}
            fields['images'] = [part.get_payload(decode=True) for part in parts if part.get_filename() is not None]
            posts.append(fields)
        else:
            assert request.url.path == '/v1/images/generations'
            posts.append(json.loads(request.read()))
        return reply
    return handle


def run_image(project, reply, references=(), *, self_hosted=False, prompt='樱花校门前的少女'):
    store, value, session, _ = project
    configs = ModelConfigs(store.local.repository)
    config = (configs.save('image', ZIMAGE['url'], ZIMAGE['modelId'], '', connection_type='self_hosted') if self_hosted
              else configs.save('image', ZIMAGE['url'], ZIMAGE['modelId'], 'token', protocol='openai'))
    posts = []
    async def run():
        manager = CreationGeneration(store, configs)
        manager.provider = GenerationProviders(manager.store, httpx.MockTransport(server(posts, reply, None if self_hosted else 'Bearer token')), poll_interval=0)
        try:
            manager._launch(*prepared(manager, (store, value['id'], session), config,
                prompt=prompt, parameters=dict(aspectRatio='16:9'), references=references))
            await asyncio.gather(*(job.future for job in manager.jobs.values()))
            return tasks(manager, value['id'])[-1]
        finally:
            await manager.close()
    return asyncio.run(run()), posts


@pytest.mark.cpu
def test_generates_a_16_9_png_with_text_references_inlined(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_generates_a_16_9_png_with_text_references_inlined(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_blank_prompt_implicitly_uses_the_connected_text_reference(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_blank_prompt_without_a_text_reference_is_still_rejected(project)


def check_generates_a_16_9_png_with_text_references_inlined(project):
    store, value, session, _ = project
    note = CreationToolAssets(store).import_file(value['id'], str(uuid4()), '角色设定.md', '黑色长发，红色领结'.encode(), session)
    reply = httpx.Response(200, json={'created': 0, 'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    task, posts = run_image(project, reply, [note['id']])
    assert task['status'] == 'succeeded', (task['error'], task['errorDetails'])
    [payload] = posts
    assert {key: payload[key] for key in ('model', 'size', 'response_format', 'output_format', 'num_inference_steps', 'guidance_scale')} == {
        'model': 'Tongyi-MAI/Z-Image-Turbo', 'size': '1344x768', 'response_format': 'b64_json', 'output_format': 'png',
        'num_inference_steps': 9, 'guidance_scale': 0.0}
    # The sampling sent is the sampling the job fixed and recorded when it was accepted.
    job = project[0].snapshot(value['id']).jobs[-1]
    assert (job.execution.numInferenceSteps, job.execution.guidanceScale) == (9, 0.0)
    assert {key: job.adapterParameters[key] for key in ('num_inference_steps', 'guidance_scale')} == {'num_inference_steps': 9, 'guidance_scale': 0.0}
    assert '樱花校门前的少女' in payload['prompt'] and '黑色长发，红色领结' in payload['prompt']
    assert 'image' not in payload and 'watermark' not in payload
    asset = project[3].record(project[3].assets.get(value['id'], task['assetId']))
    assert asset['kind'] == 'image' and (asset['width'], asset['height']) == (16, 12)


def check_blank_prompt_implicitly_uses_the_connected_text_reference(project):
    store, value, session, _ = project
    note = CreationToolAssets(store).import_file(value['id'], str(uuid4()), '用例.md', '水彩风灯塔，清晨'.encode(), session)
    reply = httpx.Response(200, json={'created': 0, 'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    task, posts = run_image(project, reply, [note['id']], prompt='')
    assert task['status'] == 'succeeded', (task['error'], task['errorDetails'])
    [payload] = posts
    # The text reference is the whole instruction, without a label or leading blank line.
    assert payload['prompt'] == '水彩风灯塔，清晨'


@pytest.mark.cpu
def test_only_mentioned_text_references_keep_their_label():
    from opendirector.integrations.reference_inputs import generation_references
    brief, style = str(uuid4()), str(uuid4())
    overrides = {brief: ('水彩风灯塔'.encode(), {'id': brief, 'name': '用例.md', 'type': 'text/markdown', 'fingerprint': ''}),
                 style: ('柔和粉色'.encode(), {'id': style, 'name': '风格.md', 'type': 'text/markdown', 'fingerprint': ''})}
    task = {'kind': 'image', 'projectId': str(uuid4()), 'prompt': '', 'referenceIds': [style, brief],
            'promptContent': [{'type': 'text', 'text': '按'}, {'type': 'reference', 'assetId': style, 'name': '风格.md'},
                              {'type': 'text', 'text': '画'}]}
    prepared = generation_references(None, task, ZIMAGE, overrides=overrides)
    # The @-mentioned style keeps the label its inline mention names; the connected brief does not.
    assert prepared['prompt'] == '按［参考1：风格.md］画\n\n参考1：风格.md\n柔和粉色\n\n水彩风灯塔'


def check_blank_prompt_without_a_text_reference_is_still_rejected(project):
    reply = httpx.Response(200, json={'created': 0, 'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    with pytest.raises(ProjectError, match='请填写生成提示词'):
        run_image(project, reply, prompt='')


@pytest.mark.cpu
def test_sends_the_sampling_the_job_was_accepted_with():
    for parameters in [
        {'size': '1344x768', 'num_inference_steps': 9, 'guidance_scale': 0.0},
        {'size': '1344x768', 'num_inference_steps': 4, 'guidance_scale': 0.0},
        {'size': '1344x768'},
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            check_sends_the_sampling_the_job_was_accepted_with(monkeypatch, parameters)


def check_sends_the_sampling_the_job_was_accepted_with(monkeypatch, parameters):
    # Execution and recovery both rebuild the request from the job's parameters. A job accepted
    # before sampling was fixed has none and keeps the service defaults instead of today's values.
    monkeypatch.setattr(vllm_omni_image, 'generation_references', lambda store, task, config: {'prompt': '灯塔', 'images': []})
    posts = []
    reply = httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    generation = vllm_omni_image.VllmOmniImageGeneration(None, httpx.MockTransport(server(posts, reply)))
    asyncio.run(generation.generate({**ZIMAGE, 'protocol': 'openai'}, {'parameters': parameters}, None))
    [payload] = posts
    assert {key: payload[key] for key in ('num_inference_steps', 'guidance_scale') if key in payload} == {
        key: value for key, value in parameters.items() if key != 'size'}


@pytest.mark.cpu
def test_queued_job_recovery_sends_the_sampling_fixed_at_acceptance(tmp_path_factory):
    for accepted in [{'num_inference_steps': 9, 'guidance_scale': 0.0}, {}]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_queued_job_recovery_sends_the_sampling_fixed_at_acceptance(tmp_path, monkeypatch, accepted)


def check_queued_job_recovery_sends_the_sampling_fixed_at_acceptance(tmp_path, monkeypatch, accepted):
    project = new_project(tmp_path)
    store, pid, session = project
    configs = ModelConfigs(store.local.repository)
    config = configs.save('image', ZIMAGE['url'], ZIMAGE['modelId'], 'token', protocol='openai')
    monkeypatch.setattr(vllm_omni_image, 'SAMPLING', dict(accepted))  # {}: accepted before sampling was fixed
    task, _, _ = prepared(CreationGeneration(store, configs), project, config, prompt='灯塔')
    # A later release changes the values while the job is still queued.
    monkeypatch.setattr(vllm_omni_image, 'SAMPLING', {'num_inference_steps': 4, 'guidance_scale': 1.5})
    posts = []
    reply = httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    async def run():
        restarted = CreationGeneration(store, configs)
        restarted.provider = GenerationProviders(restarted.store, httpx.MockTransport(server(posts, reply)), poll_interval=0)
        try:
            await restarted.recover(str(pid), task['id'])
            await asyncio.gather(*(job.future for job in list(restarted.jobs.values())))
        finally:
            await restarted.close()
    asyncio.run(run())
    [payload] = posts
    assert {key: payload[key] for key in ('num_inference_steps', 'guidance_scale') if key in payload} == accepted
    job = store.snapshot(pid).jobs[-1]
    assert job.status == 'succeeded', job.errorDetails
    assert (job.execution.numInferenceSteps, job.execution.guidanceScale) == (accepted.get('num_inference_steps'), accepted.get('guidance_scale'))


@pytest.mark.cpu
def test_one_reference_is_sent_to_the_edit_route_without_losing_its_bytes(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_one_reference_is_sent_to_the_edit_route_without_losing_its_bytes(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_extra_reference_is_rejected_before_any_request(project)


def check_one_reference_is_sent_to_the_edit_route_without_losing_its_bytes(project):
    store, value, session, _ = project
    picture = CreationToolAssets(store).import_file(value['id'], str(uuid4()), '角色.png', png(), session)
    reply = httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    task, posts = run_image(project, reply, [picture['id']])
    assert task['status'] == 'succeeded'
    assert len(posts) == 1 and posts[0]['images'] == [png()]
    assert not {'num_inference_steps', 'guidance_scale'} & posts[0].keys()
    job = store.snapshot(value['id']).jobs[-1]
    assert job.execution.numInferenceSteps is None and job.execution.guidanceScale is None


def check_extra_reference_is_rejected_before_any_request(project):
    store, value, session, _ = project
    pictures = [CreationToolAssets(store).import_file(value['id'], str(uuid4()), f'{index}.png', png(), session)
                for index in range(2)]
    with pytest.raises(ProjectError, match='最多支持 1 张图片，当前为 2 张'):
        run_image(project, httpx.Response(500), [item['id'] for item in pictures])


@pytest.mark.cpu
def test_bad_responses_fail_the_task(tmp_path_factory):
    for reply in [
        httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(b'GIF89a').decode()}]}),
        httpx.Response(200, json={'data': []}),
        httpx.Response(400, json={'error': {'message': 'size must be a multiple of 16'}}),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        task, posts = run_image(project, reply)
        assert task['status'] == 'failed' and len(posts) == 1 and task['assetId'] is None


@pytest.mark.cpu
def test_self_hosted_config_without_a_key_sends_no_authorization(project):
    reply = httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png()).decode()}]})
    task, posts = run_image(project, reply, self_hosted=True)
    assert task['status'] == 'succeeded' and len(posts) == 1, (task['error'], task['errorDetails'])


@pytest.mark.cpu
def test_moss_sampling_matches_job_and_request(tmp_path_factory):
    for variant, adapter_id, steps, guidance in [
        ('8step', None, 8, 1.0), ('SFT', 'lvladikov-4step-r64', 4, 1.0), ('SFT', None, 50, 3.0),
        ('Base', 'lvladikov-base-4step-r64', 4, 1.0), ('Base', None, 50, 3.0),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_moss_sampling_matches_job_and_request(project, variant, adapter_id, steps, guidance)


def check_moss_sampling_matches_job_and_request(project, variant, adapter_id, steps, guidance):
    store, value, session, _ = project
    configs = ModelConfigs(store.local.repository)
    model = 'moss-image-sft-8step' if variant == '8step' else f'OpenMOSS-Team/MOSS-Image-{variant}'
    config = configs.save('image', ZIMAGE['url'], model, '', connection_type='self_hosted')
    adapters = {item['modelId']: item['optionalAdapter'] for item in load_catalog()['models'] if 'optionalAdapter' in item}
    adapter = adapters.get(config['modelId'])
    configs.running_check = lambda config_id: {'imageAdapter': adapter} if adapter_id else {}
    posts = []
    reply = httpx.Response(200, json={'data': [{'b64_json': base64.b64encode(png()).decode()}]})

    async def run():
        manager = CreationGeneration(store, configs)
        manager.provider = GenerationProviders(manager.store, httpx.MockTransport(server(posts, reply, None)))
        try:
            task, _, _ = prepared(manager, (store, value['id'], session), config,
                                  prompt='red teapot', parameters=dict(aspectRatio='1:1'))
            await manager.recover(value['id'], task['id'])
            await asyncio.gather(*(job.future for job in manager.jobs.values()))
            return tasks(manager, value['id'])[-1]
        finally:
            await manager.close()

    task = asyncio.run(run())
    assert task['status'] == 'succeeded', task['error']
    job = store.snapshot(value['id']).jobs[-1]
    if adapter_id:
        assert job.adapterParameters['imageAdapterId'] == adapter_id
    else:
        assert 'imageAdapterId' not in job.adapterParameters
    assert 'imageAdapterId' not in posts[0]
    assert (job.execution.numInferenceSteps, job.execution.guidanceScale) == (steps, guidance)
    for key, expected in dict(num_inference_steps=steps, guidance_scale=guidance, flow_shift=5.0).items():
        assert posts[0][key] == job.adapterParameters[key] == expected


@pytest.mark.cpu
def test_queued_moss_stops_if_adapter_changed(tmp_path_factory):
    for variant, replacement in [('SFT', None), ('Base', None), ('SFT', 'Base'), ('Base', 'SFT')]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_queued_moss_stops_if_adapter_changed(project, variant, replacement)


def check_queued_moss_stops_if_adapter_changed(project, variant, replacement):
    store, value, session, _ = project
    configs = ModelConfigs(store.local.repository)
    config = configs.save('image', ZIMAGE['url'], f'OpenMOSS-Team/MOSS-Image-{variant}', '', connection_type='self_hosted')
    adapters = {item['modelId']: item['optionalAdapter'] for item in load_catalog()['models'] if 'optionalAdapter' in item}
    adapter = adapters[config['modelId']]
    configs.running_check = lambda config_id: {'imageAdapter': adapter}
    manager = CreationGeneration(store, configs)
    task, _, _ = prepared(manager, (store, value['id'], session), config, parameters=dict(aspectRatio='1:1'))
    changed = {'imageAdapter': adapters[f'OpenMOSS-Team/MOSS-Image-{replacement}']} if replacement else {}
    configs.running_check = lambda config_id: changed
    asyncio.run(manager.recover(value['id'], task['id']))
    assert not manager.jobs
    assert store.snapshot(value['id']).jobs[-1].status == 'interrupted'




def test_reasoning_effort_rejection_classifier_distinguishes_blanket_and_value():
    from opendirector.integrations.chat_completions import classify_reasoning_effort_rejection

    assert classify_reasoning_effort_rejection(
        400, b"reasoning_effort='low' is not supported") == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': "invalid value for reasoning_effort: 'low'"}}).encode()
    ) == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': "Invalid value 'low' for reasoning_effort"}}).encode()
    ) == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': "The value 'low' is not supported for reasoning_effort"}}).encode()
    ) == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': "Invalid value'low'for reasoning_effort"}}).encode()
    ) == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400,
        json.dumps({'error': {'message': 'Invalid value', 'param': 'reasoning_effort', 'value': 'low'}}).encode(),
    ) == (True, 'low')
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': 'Unsupported parameter', 'param': 'reasoning_effort'}}).encode()
    ) == (True, None)
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': 'reasoning_effort: Extra inputs are not permitted'}}).encode()
    ) == (True, None)
    assert classify_reasoning_effort_rejection(
        400, b'Unsupported parameter:\nreasoning_effort') == (True, None)
    assert classify_reasoning_effort_rejection(
        400,
        json.dumps({'error': {'message': "does not support parameters: ['temperature', 'reasoning_effort']"}}).encode(),
    ) == (True, None)
    assert classify_reasoning_effort_rejection(
        400, json.dumps({'error': {'message': 'Invalid value for temperature; reasoning_effort not validated'}}).encode()
    ) == (False, None)
    assert classify_reasoning_effort_rejection(
        500, b"reasoning_effort='low' is not supported") == (False, None)


def test_reasoning_effort_rejection_classifier_reports_scope():
    from opendirector.integrations.chat_completions import classify_reasoning_effort_rejection_scope

    assert classify_reasoning_effort_rejection_scope(
        400,
        json.dumps({'error': {'param': 'reasoning_effort', 'message': 'Invalid value'}}).encode(),
    ) == (True, None, 'ambiguous')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'message': 'reasoning_effort has invalid value'}}).encode()
    ) == (True, None, 'ambiguous')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'message': 'reasoning_effort value is invalid'}}).encode()
    ) == (True, None, 'ambiguous')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'param': 'reasoning_effort', 'message': 'Invalid'}}).encode()
    ) == (True, None, 'ambiguous')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'param': 'reasoning_effort', 'message': 'Unsupported parameter'}}).encode()
    ) == (True, None, 'blanket')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'message': 'reasoning_effort: Extra inputs are not permitted'}}).encode()
    ) == (True, None, 'blanket')
    assert classify_reasoning_effort_rejection_scope(
        400,
        json.dumps({'error': {'message': "does not support parameters: ['temperature', 'reasoning_effort']"}}).encode(),
    ) == (True, None, 'blanket')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'message': 'The reasoning_effort parameter is not supported'}}).encode()
    ) == (True, None, 'blanket')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'message': "Invalid value 'low' for reasoning_effort"}}).encode()
    ) == (True, 'low', 'value_specific')
    assert classify_reasoning_effort_rejection_scope(
        400, json.dumps({'error': {'param': 'reasoning_effort', 'message': 'Invalid value', 'value': 'low'}}).encode()
    ) == (True, 'low', 'value_specific')
    assert classify_reasoning_effort_rejection_scope(
        500, json.dumps({'error': {'param': 'reasoning_effort', 'message': 'Invalid value'}}).encode()
    ) == (False, None, None)


def test_chat_completions_value_rejection_does_not_drop_later_different_effort():
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-value-rejection', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    rejection = {'error': {'message': "Invalid value 'low' for reasoning_effort"}}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if payload.get('reasoning_effort') == 'low':
            return httpx.Response(400, json=rejection)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    payload = {'model': 'fixture-value-rejection', 'messages': [{'role': 'user', 'content': 'hi'}],
               'stream': True, 'max_tokens': 1024}

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': 'low'})]
        assert events == [{'type': 'delta', 'text': 'OK'}]
        events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': 'low'})]
        assert events == [{'type': 'delta', 'text': 'OK'}]
        events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': 'high'})]
        assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 4
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]
    assert seen[3]['reasoning_effort'] == 'high'


def test_chat_completions_ambiguous_value_rejection_does_not_drop_later_different_effort():
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-ambiguous-rejection', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    rejection = {'error': {'param': 'reasoning_effort', 'message': 'Invalid value'}}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if payload.get('reasoning_effort') == 'low':
            return httpx.Response(400, json=rejection)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    payload = {'model': 'fixture-ambiguous-rejection', 'messages': [{'role': 'user', 'content': 'hi'}],
               'stream': True, 'max_tokens': 1024}

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        for effort in ('low', 'low', 'high'):
            events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': effort})]
            assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 4
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]
    assert seen[3]['reasoning_effort'] == 'high'


def test_chat_completions_blanket_rejection_omits_later_different_effort():
    from opendirector.integrations.chat_completions import ChatCompletions

    config = {'modelId': 'fixture-blanket-rejection', 'url': 'https://gateway.example.com/v1', 'apiKey': 'secret'}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if 'reasoning_effort' in payload:
            return httpx.Response(400, json=REASONING_EFFORT_REJECTION)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    payload = {'model': 'fixture-blanket-rejection', 'messages': [{'role': 'user', 'content': 'hi'}],
               'stream': True, 'max_tokens': 1024}

    async def run():
        provider = ChatCompletions(httpx.MockTransport(handler))
        events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': 'low'})]
        assert events == [{'type': 'delta', 'text': 'OK'}]
        events = [event async for event in provider.stream(config, {**payload, 'reasoning_effort': 'high'})]
        assert events == [{'type': 'delta', 'text': 'OK'}]

    asyncio.run(run())
    assert len(seen) == 3
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


def test_gateway_value_rejection_does_not_drop_later_different_effort(tmp_path):
    rejection = {'error': {'message': "Invalid value 'low' for reasoning_effort"}}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if payload.get('reasoning_effort') == 'low':
            return httpx.Response(400, json=rejection)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for _ in range(2):
                    async with request(client, url) as response:
                        assert response.status_code == 200
                        assert await response.aread() == SSE_OK
        async with gateway_server(tmp_path, handler, thinking='high') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 4
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]
    assert seen[3]['reasoning_effort'] == 'high'


def test_gateway_ambiguous_value_rejection_does_not_drop_later_different_effort(tmp_path):
    rejection = {'error': {'param': 'reasoning_effort', 'message': 'Invalid value'}}
    seen = []

    def handler(request):
        payload = json.loads(request.content)
        seen.append(payload)
        if payload.get('reasoning_effort') == 'low':
            return httpx.Response(400, json=rejection)
        return httpx.Response(200, headers={'content-type': 'text/event-stream'}, content=SSE_OK)

    async def run():
        async with gateway_server(tmp_path, handler, thinking='low') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                for _ in range(2):
                    async with request(client, url) as response:
                        assert response.status_code == 200
                        assert await response.aread() == SSE_OK
        async with gateway_server(tmp_path, handler, thinking='high') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 4
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]
    assert seen[3]['reasoning_effort'] == 'high'


def test_gateway_blanket_rejection_omits_later_different_effort(tmp_path):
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
        async with gateway_server(tmp_path, handler, thinking='high') as (_, url):
            async with httpx.AsyncClient(trust_env=False, timeout=3) as client:
                async with request(client, url) as response:
                    assert response.status_code == 200
                    assert await response.aread() == SSE_OK

    asyncio.run(run())
    assert len(seen) == 3
    assert seen[0]['reasoning_effort'] == 'low'
    assert 'reasoning_effort' not in seen[1]
    assert 'reasoning_effort' not in seen[2]


# Tos transfer

MOMENT = datetime(2026, 12, 4, 1, 2, 3, tzinfo=timezone.utc)
CREDS = ('AKLTtest', 'secret-key')
BUCKET = 'opendirector'
REGION = 'cn-beijing'


def test_presigned_url_is_reproducible_for_a_fixed_moment():
    check_presigned_url_is_reproducible_for_a_fixed_moment()
    check_presigned_url_covers_the_object_key_the_expiry_and_the_secret()
    check_object_url_encodes_each_path_segment()


def check_presigned_url_is_reproducible_for_a_fixed_moment():
    first = transfer.presign(BUCKET, REGION, 'od/clip.mp4', *CREDS, now=MOMENT)
    second = transfer.presign(BUCKET, REGION, 'od/clip.mp4', *CREDS, now=MOMENT)
    assert first == second
    assert first.startswith('https://opendirector.tos-cn-beijing.volces.com/od/clip.mp4?')
    assert 'X-Tos-Algorithm=TOS4-HMAC-SHA256' in first
    assert 'X-Tos-Date=20261204T010203Z' in first
    assert 'X-Tos-Expires=3600' in first
    assert 'X-Tos-SignedHeaders=host' in first
    assert 'X-Tos-Credential=AKLTtest%2F20261204%2Fcn-beijing%2Ftos%2Frequest' in first


def check_presigned_url_covers_the_object_key_the_expiry_and_the_secret():
    base = transfer.presign(BUCKET, REGION, 'od/a.mp4', *CREDS, now=MOMENT)
    other_key = transfer.presign(BUCKET, REGION, 'od/b.mp4', *CREDS, now=MOMENT)
    other_expiry = transfer.presign(BUCKET, REGION, 'od/a.mp4', *CREDS, expires=60, now=MOMENT)
    other_secret = transfer.presign(BUCKET, REGION, 'od/a.mp4', 'AKLTtest', 'other', now=MOMENT)
    signatures = {url.rsplit('X-Tos-Signature=', 1)[1] for url in
                  (base, other_key, other_expiry, other_secret)}
    assert len(signatures) == 4


def check_object_url_encodes_each_path_segment():
    assert transfer.object_url(BUCKET, REGION, 'od/clip 1.mp4') == (
        'https://opendirector.tos-cn-beijing.volces.com/od/clip%201.mp4')


def test_put_signs_the_payload_and_reports_the_stored_bytes(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_put_signs_the_payload_and_reports_the_stored_bytes(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_put_rejects_a_refused_upload(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_put_reports_a_timeout_with_its_own_code(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_put_reports_an_unreachable_endpoint_with_its_own_code(tmp_path)


def check_put_signs_the_payload_and_reports_the_stored_bytes(tmp_path):
    media = tmp_path / 'clip.mp4'
    media.write_bytes(b'video-bytes')
    seen = {}

    def handler(request):
        seen['method'] = request.method
        seen['headers'] = dict(request.headers)
        seen['body'] = request.content
        return httpx.Response(200, text='')

    stored = transfer.put(None, BUCKET, REGION, 'od/clip.mp4', str(media), *CREDS,
                          content_type='video/mp4',
                          transport=httpx.MockTransport(handler), now=MOMENT)
    assert stored == 11
    assert seen['method'] == 'PUT'
    assert seen['body'] == b'video-bytes'
    assert seen['headers']['x-tos-content-sha256'] == hashlib.sha256(b'video-bytes').hexdigest()
    assert seen['headers']['x-tos-date'] == '20261204T010203Z'
    assert seen['headers']['content-type'] == 'video/mp4'
    assert seen['headers']['authorization'].startswith('TOS4-HMAC-SHA256 Credential=AKLTtest/')
    assert 'SignedHeaders=host;x-tos-content-sha256;x-tos-date' in seen['headers']['authorization']


def check_put_rejects_a_refused_upload(tmp_path):
    media = tmp_path / 'clip.mp4'
    media.write_bytes(b'x')
    transport = httpx.MockTransport(lambda request: httpx.Response(403, text='AccessDenied'))
    with pytest.raises(transfer.TransferError) as error:
        transfer.put(None, BUCKET, REGION, 'od/clip.mp4', str(media), *CREDS,
                     transport=transport, now=MOMENT)
    assert error.value.code == 'storage_rejected'
    assert 'AccessDenied' in str(error.value)


def check_put_reports_a_timeout_with_its_own_code(tmp_path):
    media = tmp_path / 'clip.mp4'
    media.write_bytes(b'x')

    def handler(request):
        raise httpx.ReadTimeout('slow', request=request)

    with pytest.raises(transfer.TransferError) as error:
        transfer.put(None, BUCKET, REGION, 'od/clip.mp4', str(media), *CREDS,
                     transport=httpx.MockTransport(handler), now=MOMENT)
    assert error.value.code == 'storage_timeout'


def check_put_reports_an_unreachable_endpoint_with_its_own_code(tmp_path):
    media = tmp_path / 'clip.mp4'
    media.write_bytes(b'x')

    def handler(request):
        raise httpx.ConnectError('dns', request=request)

    with pytest.raises(transfer.TransferError) as error:
        transfer.put(None, BUCKET, REGION, 'od/clip.mp4', str(media), *CREDS,
                     transport=httpx.MockTransport(handler), now=MOMENT)
    assert error.value.code == 'storage_unreachable'
