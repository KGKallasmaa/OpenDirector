from test_creation_canvas_service import make_project_case
from test_model_availability import make_service_case
import asyncio
import socket
import threading
import time
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from generation_helpers import settled
from opendirector.agent.tools import AgentTools
from opendirector.application.library.voice_library import _public_https
from opendirector.application.providers.model_availability import ModelAvailability, requests_for
from opendirector.domain.generation import GenerationError
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.capabilities import ImageRequest
from opendirector.integrations import http_settings
from opendirector.integrations.capability_probe import CapabilityProbe
from opendirector.integrations.kling_video import KlingVideoGeneration
from opendirector.integrations.model_adapters import OpenAIImages
from opendirector.integrations.providers import GenerationProviders
from opendirector.integrations.volcengine import _public_result_url
from opendirector_api.main import create_app
from test_capability_acceptance import command_for
from test_creation_canvas_service import project
from test_creation_generation_service import Provider, runtime
from test_kling_video import config as kling_config
from test_kling_video import task as kling_task
from test_model_availability import document, private, service
from test_openai_images import CONFIG, png

pytestmark = pytest.mark.cpu


# Public target

# One pin-to-public-address guard for every unconfigured download host.


def make_answers_case(monkeypatch):
    values, calls = ['93.184.216.34'], []

    def lookup(host, port, **kwargs):
        calls.append((host, port))
        return [(socket.AF_INET6 if ':' in value else socket.AF_INET, socket.SOCK_STREAM, 6, '', (value, port))
                for value in values]

    monkeypatch.setattr(socket, 'getaddrinfo', lookup)
    return values, calls


@pytest.fixture
def answers(monkeypatch):
    return make_answers_case(monkeypatch)


UNSAFE = [
    'https://127.0.0.1/x.wav', 'https://localhost/x.wav', 'https://a.localhost./x.wav',
    'https://[fe80::1%25eth0]/x.wav', 'https://user:pw@cdn.test/x.wav',
    'https://cdn.test:notaport/x.wav', 'https://cdn.test:99999/x.wav', 'https://[broken/x.wav',
]


def test_both_callers_reject_the_same_unsafe_urls_before_dns():
    for url in UNSAFE:
        with pytest.MonkeyPatch.context() as monkeypatch:
            answers = make_answers_case(monkeypatch)
            with pytest.raises(ProjectError) as error:
                _public_https(url)
            assert error.value.code == 'voice_provider_error' and error.value.status == 502
            with pytest.raises(GenerationError):
                asyncio.run(_public_result_url(url))
            assert answers[1] == []


def test_voice_preview_is_https_only(answers):
    with pytest.raises(ProjectError):
        _public_https('http://cdn.test/x.wav')
    assert answers[1] == []


def test_any_private_answer_rejects_the_host():
    for address in ['10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', '224.0.0.1']:
        with pytest.MonkeyPatch.context() as monkeypatch:
            answers = make_answers_case(monkeypatch)
            answers[0][:] = ['93.184.216.34', address]
            with pytest.raises(ProjectError):
                _public_https('https://cdn.test/x.wav')
            with pytest.raises(GenerationError):
                asyncio.run(_public_result_url('https://cdn.test/x.wav'))


def test_pinned_address_is_normalised_and_keeps_tls_identity(answers):
    answers[0][:] = ['2606:4700:4700:0:0:0:0:1111']
    for target, headers, extensions in (_public_https('https://cdn.test:8443/x.wav?a=1'),
                                        asyncio.run(_public_result_url('https://cdn.test:8443/x.wav?a=1'))):
        assert target.host == '2606:4700:4700::1111' and target.port == 8443 and target.query == b'a=1'
        assert headers == {'Host': 'cdn.test:8443', 'Connection': 'close'}
        assert extensions == {'sni_hostname': 'cdn.test'}
    assert answers[1] == [('cdn.test', 8443), ('cdn.test', 8443)]


def test_dual_stack_answers_prefer_public_ipv4_while_validating_all(answers):
    answers[0][:] = ['2607:f8b0:400a:80d::201b', '104.154.125.27']
    target, headers, extensions = asyncio.run(_public_result_url('https://cdn.test/x.png'))
    assert target.host == '104.154.125.27'
    assert headers == {'Host': 'cdn.test', 'Connection': 'close'}
    assert extensions == {'sni_hostname': 'cdn.test'}
    answers[0][:] = ['104.154.125.27', '::1']
    with pytest.raises(GenerationError):
        asyncio.run(_public_result_url('https://cdn.test/x.png'))


def hung(monkeypatch):
    release = threading.Event()
    monkeypatch.setattr(http_settings, 'PUBLIC_LOOKUP_SECONDS', 0.2)
    monkeypatch.setattr(socket, 'getaddrinfo', lambda *args, **kwargs: release.wait(10) and [])
    return release


def test_a_hung_resolver_is_cut_off_for_the_sync_caller():
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_a_hung_resolver_is_cut_off_for_the_sync_caller(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_a_hung_resolver_is_cut_off_for_the_async_caller(monkeypatch)


def check_a_hung_resolver_is_cut_off_for_the_sync_caller(monkeypatch):
    release = hung(monkeypatch)
    started = time.monotonic()
    try:
        with pytest.raises(ProjectError) as error:
            _public_https('https://cdn.test/x.wav')
        assert error.value.code == 'voice_provider_error'
        assert time.monotonic() - started < 2
    finally:
        release.set()


def check_a_hung_resolver_is_cut_off_for_the_async_caller(monkeypatch):
    release = hung(monkeypatch)
    loop = asyncio.new_event_loop()
    started = time.monotonic()
    try:
        with pytest.raises(GenerationError) as error:
            loop.run_until_complete(_public_result_url('https://cdn.test/x.wav'))
        assert error.value.details.stage == 'download'
        assert time.monotonic() - started < 2
    finally:
        release.set()
        loop.run_until_complete(loop.shutdown_default_executor())
        loop.close()


# Result download security

# Unconfigured result hosts cannot turn a completed image call into SSRF.


def make_resolve_case(monkeypatch):
    calls = []
    addresses = ['93.184.216.34']

    def lookup(host, port, **kwargs):
        calls.append(host)
        return [(socket.AF_INET6 if ':' in address else socket.AF_INET,
                 socket.SOCK_STREAM, 6, '', (address, port)) for address in addresses]

    monkeypatch.setattr(socket, 'getaddrinfo', lookup)
    return addresses, calls


@pytest.fixture
def resolve(monkeypatch):
    return make_resolve_case(monkeypatch)


def image_from(url, responder=None):
    calls = []

    def handle(request):
        calls.append(request)
        if request.method == 'POST':
            return httpx.Response(200, json={'data': [{'url': url}]})
        return responder(request) if responder else httpx.Response(200, content=png())

    adapter = OpenAIImages(httpx.MockTransport(handle))
    return adapter, calls


def generate(adapter, config=CONFIG):
    return asyncio.run(adapter.image(config, ImageRequest(prompt='edit', width=64, height=48)))


def test_unconfigured_local_result_is_rejected_before_any_get():
    for url in [
        'http://127.0.0.1:8019/private', 'http://127.1/private',
        'http://localhost:8019/private', 'http://LOCALHOST./private',
        'http://10.0.0.1/private', 'http://172.16.0.1/private',
        'http://192.168.1.1/private', 'http://169.254.169.254/latest/meta-data',
        'http://100.64.0.1/private', 'http://0.0.0.0/private',
        'http://224.0.0.1/private', 'http://[::1]/private',
        'http://[fc00::1]/private', 'http://[fe80::1]/private',
        'http://[::ffff:127.0.0.1]/private', 'file:///private.png',
        'https://user:password@cdn.test/private',
        'https://cdn.test:bad/result.png',
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            resolve[0][:] = ['127.0.0.1']
            adapter, calls = image_from(url)
            with pytest.raises(GenerationError) as error:
                generate(adapter)
            assert (error.value.details.stage, error.value.details.category) == ('download', 'protocol')
            assert [call.method for call in calls] == ['POST']


def test_dns_names_and_mixed_answers_cannot_hide_private_addresses():
    for addresses in [
        ['127.0.0.1'], ['169.254.169.254'], ['::1'], ['::ffff:192.168.1.1'],
        ['93.184.216.34', '10.0.0.1'], [],
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            resolve[0][:] = addresses
            adapter, calls = image_from('https://cdn.test/result.png')
            with pytest.raises(GenerationError):
                generate(adapter)
            assert len(calls) == 1


def test_fake_ip_dns_rejection_explains_recovery_without_another_request():
    for address in ['198.18.1.38', '2001:2::122']:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            resolve[0][:] = [address]
            adapter, calls = image_from('https://cdn.test/result.png?signature=private')
            with pytest.raises(GenerationError) as error:
                generate(adapter)
            details = error.value.details
            assert (details.stage, details.category) == ('download', 'protocol')
            assert '非公网地址' in details.message
            assert '域名解析' in details.suggestion
            assert 'signature' not in str(error.value) and CONFIG['apiKey'] not in str(error.value)
            assert [call.method for call in calls] == ['POST']


def test_public_download_pins_checked_ip_and_preserves_host_tls_and_signed_path():
    with pytest.MonkeyPatch.context() as monkeypatch:
        resolve = make_resolve_case(monkeypatch)
        check_public_download_pins_checked_ip_and_preserves_host_tls_and_signed_path(resolve)
    with pytest.MonkeyPatch.context() as monkeypatch:
        resolve = make_resolve_case(monkeypatch)
        check_public_ipv6_dns_answer_is_pinned(resolve)


def check_public_download_pins_checked_ip_and_preserves_host_tls_and_signed_path(resolve):
    adapter, calls = image_from('https://cdn.test/result.png?signature=keep%2Bme')
    assert generate(adapter).data == png()
    post, download = calls
    assert post.headers['authorization'] == f"Bearer {CONFIG['apiKey']}"
    assert str(download.url) == 'https://93.184.216.34/result.png?signature=keep%2Bme'
    assert download.headers['host'] == 'cdn.test'
    assert download.extensions['sni_hostname'] == 'cdn.test'
    assert 'authorization' not in download.headers
    assert resolve[1] == ['cdn.test']  # No second, unchecked DNS lookup to connect.


def check_public_ipv6_dns_answer_is_pinned(resolve):
    resolve[0][:] = ['2606:4700:4700::1111']
    adapter, calls = image_from('https://cdn.test/result.png')
    assert generate(adapter).data == png()
    assert calls[1].url.host == '2606:4700:4700::1111'
    assert calls[1].headers['host'] == 'cdn.test'


def test_failed_dns_cannot_fall_back_to_an_unchecked_request(monkeypatch):
    def failed(*args, **kwargs):
        raise socket.gaierror('resolver unavailable')

    monkeypatch.setattr(socket, 'getaddrinfo', failed)
    adapter, calls = image_from('https://cdn.test/result.png')
    with pytest.raises(GenerationError) as error:
        generate(adapter)
    assert error.value.details.stage == 'download'
    assert len(calls) == 1


def test_public_redirect_cannot_reach_a_local_service():
    for location in [
        'http://127.0.0.1:8019/private', 'http://[::1]/private', 'https://[broken/result.png',
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            check_public_redirect_cannot_reach_a_local_service(resolve, location)


def check_public_redirect_cannot_reach_a_local_service(resolve, location):
    adapter, calls = image_from('https://cdn.test/start',
                               lambda _: httpx.Response(302, headers={'Location': location}))
    with pytest.raises(GenerationError) as error:
        generate(adapter)
    assert error.value.details.stage == 'download'
    assert [call.method for call in calls] == ['POST', 'GET']


def test_relative_public_redirects_are_revalidated_and_have_a_hop_limit(resolve):
    def redirected(request):
        return (httpx.Response(302, headers={'Location': '../final.png'})
                if request.url.path == '/dir/start' else httpx.Response(200, content=png()))

    adapter, calls = image_from('https://cdn.test/dir/start', redirected)
    assert generate(adapter).data == png()
    assert [call.url.path for call in calls[1:]] == ['/dir/start', '/final.png']
    assert resolve[1] == ['cdn.test', 'cdn.test']
    adapter, calls = image_from('https://cdn.test/loop',
                               lambda _: httpx.Response(302, headers={'Location': '/loop'}))
    with pytest.raises(GenerationError):
        generate(adapter)
    assert len(calls) <= 7


def test_explicit_local_origin_keeps_auth_but_a_different_port_is_untrusted(resolve):
    config = {**CONFIG, 'url': 'http://127.0.0.1:9000/v1'}
    adapter, calls = image_from('http://127.0.0.1:9000/result.png')
    assert generate(adapter, config).data == png()
    assert calls[1].headers['authorization'] == f"Bearer {CONFIG['apiKey']}"
    adapter, calls = image_from('http://127.0.0.1:8019/private')
    with pytest.raises(GenerationError):
        generate(adapter, config)
    assert len(calls) == 1


def test_compatible_generation_recovery_uses_the_same_public_host_policy(resolve):
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, content=png())))
    with pytest.raises(GenerationError):
        asyncio.run(provider.resume_result(CONFIG, 'png', 'http://127.0.0.1:8019/private'))
    assert calls == []


def test_vllm_same_origin_result_without_credentials_never_follows_redirects():
    for redirect in [False, True]:
        check_vllm_same_origin_result_without_credentials_never_follows_redirects(redirect)


def check_vllm_same_origin_result_without_credentials_never_follows_redirects(redirect):
    config = dict(kind='video', url='http://127.0.0.1:9000/v1', modelId='custom-video',
                  protocol='vllm_omni', connectionType='self_hosted', authMode='none', apiKey='')
    calls = []
    def handle(request):
        calls.append(request)
        if redirect: return httpx.Response(302, headers={'Location': '/result.mp4'})
        return httpx.Response(200, content=b'video')
    provider = GenerationProviders(None, httpx.MockTransport(handle))
    if redirect:
        with pytest.raises(GenerationError):
            asyncio.run(provider.resume_result(config, 'mp4', config['url'] + '/content'))
    else:
        assert asyncio.run(provider.resume_result(config, 'mp4', config['url'] + '/content')) == ('mp4', b'video')
    assert len(calls) == 1 and 'authorization' not in calls[0].headers


def test_kling_recovery_rejects_private_destinations_before_get():
    for url in [
        'https://127.0.0.1:8443/private', 'https://[::1]/private',
        'https://localhost/private', 'https://169.254.169.254/private',
        'https://10.0.0.1/private', 'https://[fc00::1]/private',
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            check_kling_recovery_rejects_private_destinations_before_get(url, resolve)


def check_kling_recovery_rejects_private_destinations_before_get(url, resolve):
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, content=b'video')))
    with pytest.raises(GenerationError):
        asyncio.run(provider.resume_result(kling_config(), 'mp4', url))
    assert calls == []


def test_kling_recovery_rejects_private_or_mixed_dns_before_get():
    for addresses in [
        ['127.0.0.1'], ['::1'], ['169.254.169.254'],
        ['93.184.216.34', '10.0.0.1'], ['2606:4700:4700::1111', 'fc00::1'], [],
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            resolve = make_resolve_case(monkeypatch)
            check_kling_recovery_rejects_private_or_mixed_dns_before_get(resolve, addresses)


def check_kling_recovery_rejects_private_or_mixed_dns_before_get(resolve, addresses):
    resolve[0][:] = addresses
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, content=b'video')))
    with pytest.raises(GenerationError):
        asyncio.run(provider.resume_result(kling_config(), 'mp4', 'https://cdn.test/video'))
    assert calls == []


def test_kling_initial_download_rejects_private_dns_before_result_get():
    with pytest.MonkeyPatch.context() as monkeypatch:
        resolve = make_resolve_case(monkeypatch)
        check_kling_initial_download_rejects_private_dns_before_result_get(resolve)
    with pytest.MonkeyPatch.context() as monkeypatch:
        resolve = make_resolve_case(monkeypatch)
        check_kling_public_recovery_pins_ip_and_preserves_host_tls_and_signed_path(resolve)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_kling_recovery_rejects_dns_failure_before_get(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        resolve = make_resolve_case(monkeypatch)
        check_kling_download_does_not_follow_redirects(resolve)


def check_kling_initial_download_rejects_private_dns_before_result_get(resolve):
    resolve[0][:] = ['10.0.0.1']
    calls = []
    def handle(request):
        calls.append(request)
        return httpx.Response(200, json={'code': 0, 'data': [{'id': 'remote-1', 'status': 'succeeded',
            'outputs': [{'type': 'video', 'url': 'https://cdn.test/video'}]}]})
    async def submitted(identity):
        pytest.fail('resuming a submitted task must not resubmit')
    adapter = KlingVideoGeneration(None, httpx.MockTransport(handle))
    with pytest.raises(GenerationError):
        asyncio.run(adapter.generate(kling_config(), kling_task(externalTaskId='remote-1'), submitted))
    assert len(calls) == 1 and calls[0].url.path == '/tasks'


def check_kling_public_recovery_pins_ip_and_preserves_host_tls_and_signed_path(resolve):
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, content=b'video')))
    assert asyncio.run(provider.resume_result(kling_config(), 'mp4',
        'https://cdn.test/result.mp4?signature=keep%2Bme')) == ('mp4', b'video')
    assert len(calls) == 1
    assert str(calls[0].url) == 'https://93.184.216.34/result.mp4?signature=keep%2Bme'
    assert calls[0].headers['host'] == 'cdn.test'
    assert calls[0].extensions['sni_hostname'] == 'cdn.test'
    assert 'authorization' not in calls[0].headers
    assert resolve[1] == ['cdn.test']


def check_kling_recovery_rejects_dns_failure_before_get(monkeypatch):
    def failed(*args, **kwargs):
        raise socket.gaierror('resolver unavailable')

    monkeypatch.setattr(socket, 'getaddrinfo', failed)
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(200, content=b'video')))
    with pytest.raises(GenerationError):
        asyncio.run(provider.resume_result(kling_config(), 'mp4', 'https://cdn.test/video'))
    assert calls == []


def check_kling_download_does_not_follow_redirects(resolve):
    calls = []
    provider = GenerationProviders(None, httpx.MockTransport(
        lambda request: calls.append(request) or httpx.Response(302, headers={'Location': 'https://127.0.0.1/private'})))
    with pytest.raises(GenerationError):
        asyncio.run(provider.resume_result(kling_config(), 'mp4', 'https://cdn.test/video'))
    assert len(calls) == 1


def test_proxied_public_download_keeps_pinned_ip_and_fails_closed_for_https_tunnel(monkeypatch, public_cdn):
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

    from opendirector.integrations.volcengine import VolcengineGeneration

    seen = []

    class Proxy(BaseHTTPRequestHandler):
        def log_message(self, *args):
            pass

        def do_GET(self):
            seen.append(('GET', self.path, self.headers.get('Host'), 'authorization' in {k.lower() for k in self.headers}))
            body = png()
            self.send_response(200)
            self.send_header('Content-Length', str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_CONNECT(self):
            seen.append(('CONNECT', self.path, self.headers.get('Host'), 'authorization' in {k.lower() for k in self.headers}))
            self.send_response(200, 'Connection Established')
            self.end_headers()
            self.close_connection = True

    server = ThreadingHTTPServer(('127.0.0.1', 0), Proxy)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    proxy = f'http://127.0.0.1:{server.server_port}'
    for name in ('HTTP_PROXY', 'HTTPS_PROXY', 'http_proxy', 'https_proxy'):
        monkeypatch.setenv(name, proxy)
    for name in ('ALL_PROXY', 'all_proxy'):
        monkeypatch.delenv(name, raising=False)
    monkeypatch.setenv('NO_PROXY', '')
    monkeypatch.setenv('no_proxy', '')
    provider = VolcengineGeneration(None, retry_delays=())
    try:
        assert asyncio.run(provider.resume_result(CONFIG, 'png', 'http://cdn.test/result.png?sig=1', public_only=True)) == ('png', png())
        assert seen == [('GET', 'http://93.184.216.34/result.png?sig=1', 'cdn.test', False)]

        with pytest.raises(GenerationError) as error:
            asyncio.run(provider.resume_result(CONFIG, 'png', 'https://cdn.test/result.png?sig=1', public_only=True))
        assert error.value.details.stage == 'download'
        assert seen[1:] == [('CONNECT', '93.184.216.34:443', '93.184.216.34:443', False)]

        with pytest.raises(GenerationError) as private_error:
            asyncio.run(provider.resume_result(CONFIG, 'png', 'https://127.0.0.1/private.png', public_only=True))
        assert (private_error.value.details.stage, private_error.value.details.category) == ('download', 'protocol')
        assert len(seen) == 2
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=5)


# Endpoint closure

# A fresh, exact HTTP closure is evidence even without model/operation facts.


def missing_declaration(missing, **kwargs):
    value = document(**kwargs)
    if missing == 'model':
        value['models'][0]['id'] = 'another-model'
    else:
        value['models'][0]['operations'] = {}
    value['routes'][0]['exposure'] = 'disabled'
    return value


def test_only_fresh_exact_route_closure_blocks_missing_declarations(tmp_path_factory):
    for variant, blocked in [
        ('exact', True), ('method', False), ('path', False), ('transport', False),
        ('unknown', False), ('absent', False), ('expired', False),
    ]:
        for missing in ['model', 'operation']:
            tmp_path = tmp_path_factory.mktemp('case')
            with make_service_case(tmp_path) as service:
                configs, saved, observed, availability = service
                raw = missing_declaration(missing, now=observed['clock'])
                route = raw['routes'][0]
                if variant == 'method': route['method'] = 'GET'
                if variant == 'path': route['path'] = '/v1/videos'
                if variant == 'transport': route['transport'] = 'websocket'
                if variant == 'unknown': route['exposure'] = 'unknown'
                if variant == 'absent': raw['routes'] = []
                observed['document'] = raw
                config = private(configs, saved)
                availability.prepare(config)
                if variant == 'expired': observed['clock'] += 30
                result = availability.decision(config, requests_for(config)[0])
                assert result['status'] == ('unavailable' if blocked else 'unknown')
                if blocked:
                    assert result['reasonCode'] == result['declaration']['reasonCode'] == 'route_disabled'
                assert 'execution' not in result


def test_missing_facts_do_not_send_to_a_closed_chat_endpoint(tmp_path_factory):
    for entry in ['service', 'http', 'agent']:
        for missing in ['model', 'operation']:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            check_missing_facts_do_not_send_to_a_closed_chat_endpoint(project, missing, entry)


def check_missing_facts_do_not_send_to_a_closed_chat_endpoint(project, missing, entry):
    store, pid, session = project
    runner, config = runtime(project, Provider())
    calls = []
    def respond(request):
        calls.append(request)
        return httpx.Response(200, json={'choices': [{'message': {'role': 'assistant', 'content': 'Unexpected call'}}]})
    provider = GenerationProviders(store, httpx.MockTransport(respond))
    runner.provider = provider
    raw = missing_declaration(missing, model='test-agent')
    probe = CapabilityProbe(transport=httpx.MockTransport(lambda _: httpx.Response(200, json=raw)))
    runner.availability = ModelAvailability(runner.configs, probe)
    command = command_for(project, config)
    before = store.snapshot(pid)
    async def run():
        try:
            if entry == 'agent':
                tools = AgentTools(store, runner, runner.configs)
                result = await tools.execute(pid, uuid4(), session, 'submit', 'execute_command',
                    command.model_dump(mode='json', exclude={'commandId', 'projectId'}), [], None)
            else:
                result = (await runner.execute(command, session=session)).model_dump(mode='json')
            await settled(runner)
            return result
        finally:
            await runner.close()
    try:
        if entry == 'http':
            with TestClient(create_app(store.local, generation_provider=provider, capability_probe=probe),
                headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': session}) as client:
                response = client.post(f'/api/creation/projects/{pid}/commands', json=command.model_dump(mode='json'))
                assert response.status_code == 200, response.text
                result = response.json()
        else:
            result = asyncio.run(run())
        assert result['status'] == 'rejected', result
        assert result['issues'][0]['code'] == 'capability_unavailable'
        after = store.snapshot(pid)
        assert after.jobs == before.jobs and not after.jobs
        assert after.assets == before.assets and after.generationSpecs == before.generationSpecs
        assert calls == []
    finally:
        probe.close()
