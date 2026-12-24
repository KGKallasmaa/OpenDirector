import hashlib
import json
import os
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

import httpx
import pytest

from opendirector import local_hardware
from opendirector.local_h3 import hardware, modelscope, supervisor
from opendirector.local_h3.client import ComfyUIClient, video_outputs
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error
from opendirector.local_h3.workflow import align_frames, build_h3_workflow

pytestmark = pytest.mark.cpu

PAYLOAD = bytes(range(256)) * 4096


class _RangeHandler(BaseHTTPRequestHandler):
    payload = PAYLOAD

    def do_GET(self):
        header = self.headers.get('Range')
        if not header:
            self.send_response(200)
            self.send_header('Content-Length', str(len(self.payload)))
            self.end_headers()
            self.wfile.write(self.payload)
            return
        start, end = header.removeprefix('bytes=').split('-')
        start = int(start)
        end = int(end) if end else len(self.payload) - 1
        body = self.payload[start:end + 1]
        self.send_response(206)
        self.send_header('Content-Range', f'bytes {start}-{end}/{len(self.payload)}')
        self.send_header('Content-Length', str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        pass


@pytest.fixture
def range_server():
    server = ThreadingHTTPServer(('127.0.0.1', 0), _RangeHandler)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        yield f'http://127.0.0.1:{server.server_address[1]}'
    finally:
        server.shutdown()


def test_download_verifies_and_reports(tmp_path, range_server):
    destination = tmp_path / 'model.safetensors'
    events = []
    with httpx.Client() as client:
        status = modelscope.download(client, f'{range_server}/model', destination, size=len(PAYLOAD),
                                     sha256=hashlib.sha256(PAYLOAD).hexdigest(), workers=2,
                                     chunk_bytes=256 * 1024, progress=lambda done, total: events.append((done, total)))
    assert status == 'downloaded'
    assert destination.read_bytes() == PAYLOAD
    assert events[-1] == (len(PAYLOAD), len(PAYLOAD))
    assert not destination.with_name(destination.name + '.part').exists()

    with httpx.Client() as client:
        assert modelscope.download(client, f'{range_server}/model', destination, size=len(PAYLOAD),
                                   sha256=hashlib.sha256(PAYLOAD).hexdigest()) == 'reused'


def test_download_is_resumable(tmp_path, range_server, monkeypatch):
    monkeypatch.setattr(modelscope, 'CHUNK_BYTES', 256 * 1024)
    destination = tmp_path / 'model.safetensors'
    part = destination.with_name(destination.name + '.part')
    part.write_bytes(b''.join([PAYLOAD[:512 * 1024], b'\0' * (len(PAYLOAD) - 512 * 1024)]))
    digest = hashlib.sha256(PAYLOAD).hexdigest()
    assert modelscope.remaining_bytes(destination, len(PAYLOAD), digest) == len(PAYLOAD)
    part.with_name(part.name + '.json').write_text(json.dumps({
        'size': len(PAYLOAD), 'sha256': hashlib.sha256(PAYLOAD).hexdigest(),
        'done': [[0, 0, 256 * 1024 - 1], [1, 256 * 1024, 512 * 1024 - 1]]}))
    assert modelscope.remaining_bytes(destination, len(PAYLOAD), digest) == len(PAYLOAD) - 512 * 1024
    with httpx.Client() as client:
        modelscope.download(client, f'{range_server}/model', destination, size=len(PAYLOAD),
                            sha256=hashlib.sha256(PAYLOAD).hexdigest(), workers=2, chunk_bytes=256 * 1024)
    assert destination.read_bytes() == PAYLOAD


def test_download_cancel_preserves_part_and_resumes_only_missing_ranges(tmp_path, range_server):
    data = PAYLOAD[:1024 * 1024]
    digest = hashlib.sha256(data).hexdigest()
    destination = tmp_path / 'cancelled.safetensors'
    cancel = threading.Event()
    calls = []

    def handler(request):
        rng = request.headers.get('range')
        calls.append(rng)
        if rng == 'bytes=0-0':
            return httpx.Response(206, content=data[:1], headers={'content-range': f'bytes 0-0/{len(data)}'})
        start, end = (int(value) for value in rng.removeprefix('bytes=').split('-'))
        return httpx.Response(206, content=data[start:end + 1])

    with httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
        def progress(done, total):
            if done >= 256 * 1024:
                cancel.set()
        with pytest.raises(LocalH3Cancelled):
            modelscope.download(client, 'https://example.test/model', destination,
                                size=len(data), sha256=digest, workers=1,
                                chunk_bytes=256 * 1024, progress=progress, cancel=cancel)
        part = destination.with_name(destination.name + '.part')
        meta = json.loads(part.with_name(part.name + '.json').read_text())
        assert not destination.exists() and part.exists()
        assert meta['done'] == [[0, 0, 256 * 1024 - 1]]
        assert calls == ['bytes=0-0', 'bytes=0-262143']
        before = list(calls)
        result = modelscope.download(client, 'https://example.test/model', destination,
                                     size=len(data), sha256=digest, workers=2,
                                     chunk_bytes=256 * 1024, cancel=threading.Event())
    assert result == 'downloaded' and destination.read_bytes() == data
    resumed = calls[len(before):]
    assert 'bytes=0-262143' not in resumed
    assert set(resumed) - {'bytes=0-0'} == {f'bytes={start}-{start + 256 * 1024 - 1}'
                                            for start in range(256 * 1024, len(data), 256 * 1024)}


def test_download_cancel_at_completion_keeps_verified_destination(tmp_path):
    data = b'complete-model-bytes'
    digest = hashlib.sha256(data).hexdigest()
    destination = tmp_path / 'model.bin'
    destination.write_bytes(data)
    cancel = threading.Event()
    cancel.set()
    with httpx.Client(transport=httpx.MockTransport(lambda _: pytest.fail('unexpected request'))) as client:
        assert modelscope.download(client, 'https://example.test/model', destination,
                                   size=len(data), sha256=digest, cancel=cancel) == 'reused'
    assert destination.read_bytes() == data


def test_download_cancel_races_completion_without_publishing_partial(tmp_path):
    data = b'race-model-bytes'
    digest = hashlib.sha256(data).hexdigest()
    destination = tmp_path / 'model.bin'
    cancel = threading.Event()
    calls = []

    def handler(request):
        rng = request.headers.get('range')
        calls.append(rng)
        if rng == 'bytes=0-0':
            return httpx.Response(206, content=data[:1], headers={'content-range': f'bytes 0-0/{len(data)}'})
        return httpx.Response(206, content=data)

    def progress(done, total):
        if done == total:
            cancel.set()

    with httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
        with pytest.raises(LocalH3Cancelled):
            modelscope.download(client, 'https://example.test/model', destination,
                                size=len(data), sha256=digest, workers=1, chunk_bytes=len(data),
                                progress=progress, cancel=cancel)
        part = destination.with_name(destination.name + '.part')
        meta = json.loads(part.with_name(part.name + '.json').read_text())
        assert not destination.exists() and meta['done'] == [[0, 0, len(data) - 1]]
        calls.clear()
        assert modelscope.download(client, 'https://example.test/model', destination,
                                   size=len(data), sha256=digest, cancel=threading.Event()) == 'downloaded'
    assert destination.read_bytes() == data
    assert calls == ['bytes=0-0'] or calls == []


def test_download_cancel_stops_an_active_network_write(tmp_path):
    data = b'x' * (2 * 1024 * 1024)

    class SlowHandler(BaseHTTPRequestHandler):
        written = threading.Event()
        release = threading.Event()

        def do_GET(self):
            header = self.headers.get('Range')
            if header != f'bytes=0-{len(data) - 1}':
                body = data[:1]
                self.send_response(206)
                self.send_header('Content-Range', f'bytes 0-0/{len(data)}')
                self.send_header('Content-Length', str(len(body)))
                self.end_headers()
                self.wfile.write(body)
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes 0-{len(data) - 1}/{len(data)}')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data[:1024 * 1024])
            self.wfile.flush()
            self.written.set()
            self.release.wait(5)
            try:
                self.wfile.write(data[1024 * 1024:])
                self.wfile.flush()
            except OSError:
                pass

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), SlowHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    destination = tmp_path / 'slow.bin'
    cancel = threading.Event()
    outcome = {}

    def run():
        try:
            with httpx.Client() as client:
                modelscope.download(client, f'http://127.0.0.1:{server.server_address[1]}/slow',
                                    destination, size=len(data), sha256=hashlib.sha256(data).hexdigest(),
                                    workers=1, chunk_bytes=len(data), cancel=cancel)
        except BaseException as error:
            outcome['error'] = error

    try:
        worker = threading.Thread(target=run, daemon=True)
        worker.start()
        assert SlowHandler.written.wait(5)
        cancel.set()
        SlowHandler.release.set()
        worker.join(5)
        assert not worker.is_alive()
    finally:
        server.shutdown()
    assert isinstance(outcome['error'], LocalH3Cancelled)
    assert not destination.exists()
    part = destination.with_name(destination.name + '.part')
    meta = json.loads(part.with_name(part.name + '.json').read_text())
    assert meta['done'] == []


def test_parallel_downloads_cancel_only_target_and_keep_peer_finished(tmp_path):
    payloads = {'a': b'a' * 1024, 'b': b'b' * 1024}
    digests = {name: hashlib.sha256(data).hexdigest() for name, data in payloads.items()}
    started = {name: threading.Event() for name in payloads}
    release = {name: threading.Event() for name in payloads}
    cancelled = threading.Event()

    def handler(request):
        name = request.url.path.strip('/').split('/')[-1]
        data = payloads[name]
        rng = request.headers.get('range')
        if rng == 'bytes=0-0':
            return httpx.Response(206, content=data[:1],
                                  headers={'content-range': f'bytes 0-0/{len(data)}'})
        started[name].set()
        release[name].wait(5)
        if name == 'a' and cancelled.is_set():
            return httpx.Response(206, content=data)
        return httpx.Response(206, content=data)

    outcomes = {}
    def run(name, cancel):
        try:
            destination = tmp_path / f'{name}.bin'
            with httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
                outcomes[name] = modelscope.download(
                    client, f'https://example.test/{name}', destination,
                    size=len(payloads[name]), sha256=digests[name], workers=1,
                    chunk_bytes=len(payloads[name]), cancel=cancel)
        except BaseException as error:
            outcomes[name] = error

    threads = {
        'a': threading.Thread(target=run, args=('a', cancelled)),
        'b': threading.Thread(target=run, args=('b', threading.Event())),
    }
    for thread in threads.values():
        thread.start()
    assert started['a'].wait(5) and started['b'].wait(5)
    cancelled.set()
    release['a'].set()
    release['b'].set()
    for thread in threads.values():
        thread.join(5)
        assert not thread.is_alive()
    assert isinstance(outcomes['a'], LocalH3Cancelled)
    assert not (tmp_path / 'a.bin').exists()
    assert (tmp_path / 'a.bin.part').exists()
    assert outcomes['b'] == 'downloaded'
    assert (tmp_path / 'b.bin').read_bytes() == payloads['b']


def test_download_rejects_bad_digest(tmp_path, range_server):
    destination = tmp_path / 'model.safetensors'
    with httpx.Client() as client, pytest.raises(LocalH3Error) as error:
        modelscope.download(client, f'{range_server}/model', destination, size=len(PAYLOAD),
                            sha256='0' * 64, workers=2, chunk_bytes=256 * 1024)
    assert error.value.code == 'local_h3_integrity'
    assert not destination.exists()


def test_download_stops_scheduling_after_a_source_fails_and_resumes_on_the_next(tmp_path, monkeypatch):
    monkeypatch.setattr(modelscope, 'RETRIES', 1)
    monkeypatch.setattr(modelscope.time, 'sleep', lambda _: None)
    data = b''.join(bytes([index]) * 4 for index in range(10))
    digest = hashlib.sha256(data).hexdigest()
    ranges = [f'bytes={start}-{start + 3}' for start in range(0, len(data), 4)]
    lock = threading.Lock()
    dead_ranges = []
    dead_completed = set()
    live_ranges = []

    def handler(request):
        host, rng = request.url.host, request.headers.get('range')
        if rng == 'bytes=0-0':
            return httpx.Response(206, content=data[:1],
                                  headers={'content-range': f'bytes 0-0/{len(data)}'})
        start, end = (int(value) for value in rng.removeprefix('bytes=').split('-'))
        if host == 'dead.example':
            with lock:
                dead_ranges.append(rng)
                if len(dead_ranges) <= 2:
                    dead_completed.add(rng)
                    return httpx.Response(206, content=data[start:end + 1])
            raise httpx.ConnectError('offline', request=request)
        live_ranges.append(rng)
        return httpx.Response(206, content=data[start:end + 1])

    destination = tmp_path / 'model.bin'
    with httpx.Client(transport=httpx.MockTransport(handler), follow_redirects=True) as client:
        with pytest.raises(LocalH3Error):
            modelscope.download(client, 'https://dead.example/model.bin', destination, size=len(data),
                                sha256=digest, workers=2, chunk_bytes=4)
        assert len(dead_ranges) < len(ranges)
        assert 3 <= len(dead_ranges) <= 4
        status = modelscope.download(client, 'https://live.example/model.bin', destination, size=len(data),
                                     sha256=digest, workers=2, chunk_bytes=4)

    assert status == 'downloaded' and destination.read_bytes() == data
    assert not (set(live_ranges) & dead_completed)
    assert set(live_ranges) | dead_completed == set(ranges)


@pytest.mark.parametrize('total', ['*', 'unknown', ''])
def test_download_rejects_an_unknown_range_total_before_fetching_ranges(tmp_path, total):
    data = b'hello world'
    calls = []

    def handler(request):
        calls.append(request.headers.get('range'))
        content_range = f'bytes 0-0/{total}' if total else 'bytes 0-0'
        return httpx.Response(206, content=data[:1], headers={'content-range': content_range})

    with httpx.Client(transport=httpx.MockTransport(handler)) as client, \
            pytest.raises(LocalH3Error) as error:
        modelscope.download(client, 'https://broken.example/model.bin', tmp_path / 'model.bin',
                            size=len(data), sha256=hashlib.sha256(data).hexdigest(), workers=2, chunk_bytes=4)
    assert error.value.code == 'local_h3_download'
    assert calls == ['bytes=0-0']


def test_an_unknown_range_total_stops_until_explicit_retry(tmp_path, monkeypatch):
    from opendirector import local_download_sources as sources
    from opendirector.local_h3 import catalog
    from opendirector.local_h3.installer import Installer

    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    (tmp_path / 'download-sources.toml').write_text(
        '[policy]\nmode="custom"\n[sources.modelscope]\nmirrors=["https://backup.test"]', encoding='utf-8')
    data = b'hello world'
    item = catalog.Artifact('model.bin', len(data), hashlib.sha256(data).hexdigest())
    monkeypatch.setenv('OPENDIRECTOR_DESKTOP_DATA', str(tmp_path))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'env'))
    chosen = tmp_path / 'chosen'
    chosen.mkdir()
    (tmp_path / '.opendirector-hf-home.json').write_text(json.dumps({'root': str(chosen)}))
    old = tmp_path / 'windows/models'
    old.mkdir(parents=True)
    (old / '.DS_Store').touch()
    installer = Installer(tmp_path / 'windows')
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    requests = []

    async def probe(*args, **kwargs):
        return 0.1

    def fetch(request):
        host, rng = request.url.host, request.headers.get('range')
        requests.append((host, rng))
        if rng == 'bytes=0-0':
            total = '*' if host == 'backup.test' else str(len(data))
            return httpx.Response(206, content=data[:1], headers={'content-range': f'bytes 0-0/{total}'})
        start, end = (int(value) for value in rng.removeprefix('bytes=').split('-'))
        return httpx.Response(206, content=data[start:end + 1])

    monkeypatch.setattr(sources, 'endpoint_probe', probe)
    with httpx.Client(transport=httpx.MockTransport(fetch), follow_redirects=True) as client:
        installer._client = client
        with pytest.raises(LocalH3Error):
            installer.ensure_models()
        assert requests == [('backup.test', 'bytes=0-0')]
        results = installer.ensure_models()

    assert results == {'model.bin': 'downloaded'}
    assert (chosen / 'hub/model.bin').read_bytes() == data
    assert not (old / 'model.bin').exists()
    assert requests[0] == ('backup.test', 'bytes=0-0')
    assert any(host == 'modelscope.cn' and rng != 'bytes=0-0' for host, rng in requests)
    assert not any(host == 'backup.test' and rng != 'bytes=0-0' for host, rng in requests)


def test_align_frames_follows_h3_grid():
    assert align_frames(5) == 124
    assert align_frames(2) % 17 == 5
    assert align_frames(10) % 17 == 5


def test_workflow_links_first_frame_and_turbo():
    workflow = build_h3_workflow(prompt='fox', width=864, height=480, frames=124, seed=7, steps=8,
                                 unet='u.safetensors', clip='c.safetensors', video_vae='v.safetensors',
                                 audio_vae='a.safetensors', lora='l.safetensors', first_frame='frame_1.jpg')
    assert workflow['6']['class_type'] == 'MiniMaxH3ImageToVideo'
    assert workflow['6']['inputs']['first_frame'] == ['20', 0]
    assert workflow['2']['class_type'] == 'LoraLoaderModelOnly'
    assert workflow['7']['inputs']['model'] == ['2', 0]
    assert workflow['8']['inputs']['steps'] == 8
    assert workflow['15']['class_type'] == 'SaveVideo'
    plain = build_h3_workflow(prompt='fox', width=864, height=480, frames=124, seed=7, steps=20,
                              unet='u.safetensors', clip='c.safetensors', video_vae='v.safetensors',
                              audio_vae='a.safetensors')
    assert '2' not in plain and plain['8']['inputs']['model'] == ['1', 0]


def test_client_reads_history_and_video_outputs():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append(request.url.path)
        if request.url.path == '/history/p1':
            return httpx.Response(200, json={'p1': {'status': {'completed': True}, 'outputs': {
                '15': {'images': [{'filename': 'h3_00001_.mp4', 'subfolder': 'h3', 'type': 'output'}],
                       'animated': [True]}}}})
        if request.url.path == '/view':
            return httpx.Response(200, content=b'mp4-bytes')
        return httpx.Response(404)

    import asyncio

    async def run():
        client = ComfyUIClient('http://127.0.0.1:9',
                               client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        history = await client.history('p1')
        outputs = video_outputs(history)
        return outputs, await client.view(outputs[0]['filename'], outputs[0]['subfolder'])

    outputs, data = asyncio.run(run())
    assert outputs[0]['filename'] == 'h3_00001_.mp4'
    assert data == b'mp4-bytes'
    assert calls == ['/history/p1', '/view']


def test_client_cancels_one_prompt():
    calls = []

    def handler(request: httpx.Request) -> httpx.Response:
        calls.append((request.method, request.url.path, request.headers.get('x-opendirector-token')))
        return httpx.Response(200, json={'cancelled': True})

    import asyncio

    async def run():
        client = ComfyUIClient('http://127.0.0.1:9', token='secret',
                               client=httpx.AsyncClient(transport=httpx.MockTransport(handler)))
        return await client.cancel('job-1')

    assert asyncio.run(run()) is True
    assert calls == [('POST', '/api/jobs/job-1/cancel', 'secret')]


def test_adapter_cancel_targets_its_job_only():
    import asyncio

    from opendirector.integrations.comfyui import ComfyLocalGeneration

    class FakeClient:
        def __init__(self):
            self.ids = []

        async def cancel(self, prompt_id):
            self.ids.append(prompt_id)
            return True

    fake = FakeClient()
    adapter = ComfyLocalGeneration(None, manager=object(), client_factory=lambda manager: fake)
    assert asyncio.run(adapter.cancel({}, 'job-1')) == 'accepted'
    assert asyncio.run(adapter.cancel({}, None)) == 'not-ready'
    assert fake.ids == ['job-1']


def test_auth_node_gates_api_paths(tmp_path, monkeypatch):
    import asyncio
    import sys
    import types

    pytest.importorskip('aiohttp')
    from aiohttp import web
    from opendirector.local_h3.supervisor import _AUTH_NODE

    app = web.Application()
    fake = types.ModuleType('server')
    fake.PromptServer = types.SimpleNamespace(instance=types.SimpleNamespace(app=app))
    monkeypatch.setitem(sys.modules, 'server', fake)
    monkeypatch.setenv('OPENDIRECTOR_H3_TOKEN', 'secret')
    exec(compile(_AUTH_NODE, 'opendirector_auth.py', 'exec'), {'__name__': 'opendirector_auth'})

    async def ok(request):
        return web.json_response({'ok': True})

    app.router.add_get('/prompt', ok)

    async def run():
        from aiohttp.test_utils import TestClient, TestServer
        client = TestClient(TestServer(app))
        await client.start_server()
        try:
            denied = (await client.get('/prompt')).status
            allowed = (await client.get('/prompt', headers={'X-OpenDirector-Token': 'secret'})).status
            return denied, allowed
        finally:
            await client.close()

    assert asyncio.run(run()) == (401, 200)


def test_supervisor_writes_loopback_auth_node(tmp_path):
    from opendirector.local_h3.installer import Installer
    from opendirector.local_h3.supervisor import Supervisor

    installer = Installer(tmp_path)
    supervisor = Supervisor(installer)
    supervisor._write_auth_node()
    node = installer.layout.source / 'custom_nodes' / 'opendirector_auth.py'
    text = node.read_text(encoding='utf-8')
    assert 'X-OpenDirector-Token' in text and '/prompt' in text


def test_frames_follow_image_roles():
    import base64

    from opendirector.integrations.comfyui import ComfyLocalGeneration

    adapter = ComfyLocalGeneration(None, manager=object())
    uri = 'data:image/png;base64,' + base64.b64encode(b'x').decode()
    first, last = adapter._frames({'images': [uri], 'imageRoles': ['last_frame']})
    assert first is None and last[1] == b'x'
    first, last = adapter._frames({'images': [uri, uri], 'imageRoles': ['first_frame', 'last_frame']})
    assert first[1] == b'x' and last[1] == b'x'


def test_adapter_requires_installed_runtime():
    from opendirector.domain.projects import ProjectError
    from opendirector.integrations.comfyui import ComfyLocalGeneration

    class Manager:
        def status(self):
            return {'installed': False}

    with pytest.raises(ProjectError) as error:
        ComfyLocalGeneration(None, manager=Manager()).validate('video', {})
    assert error.value.code == 'local_h3_not_installed'


@pytest.mark.parametrize('ram_gib,vram_mb,has_low_ram,has_low_vram', [
    (32, 8151, True, True), (64, 24576, False, False), (32, 24576, True, False),
])
def test_memory_policy_for_small_machines(monkeypatch: pytest.MonkeyPatch, ram_gib: int, vram_mb: int,
                                          has_low_ram: bool, has_low_vram: bool) -> None:
    host = local_hardware.Host(system='Windows', arch='AMD64', memory_bytes=ram_gib << 30)
    card = local_hardware.NvidiaGpu(uuid='GPU-A', name='RTX', vram_mb=vram_mb, driver='580')
    monkeypatch.setattr(local_hardware, 'host', lambda: host)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (card,))
    assert ('--cache-none' in supervisor.low_memory_args()) is has_low_ram
    assert ('--disable-dynamic-vram' in supervisor.low_vram_args()) is has_low_vram


def test_runtime_state_accepts_bom(tmp_path, monkeypatch):
    from opendirector.local_h3.installer import Installer
    from opendirector.local_h3.supervisor import Supervisor

    installer = Installer(tmp_path)
    installer.layout.ensure()
    installer.layout.runtime_state.write_text('{"pid": 1, "port": 18188, "startedAt": 0}',
                                              encoding='utf-8-sig')
    supervisor = Supervisor(installer)
    monkeypatch.setattr(supervisor, 'healthy', lambda port, timeout=2: True)
    monkeypatch.setattr(supervisor, '_ours', lambda port: False)
    assert supervisor.running() is None
    monkeypatch.setattr(supervisor, '_ours', lambda port: True)
    assert supervisor.running().port == 18188


def test_capability_artifact_sets():
    from opendirector.local_h3 import catalog

    frame = catalog.artifacts_for(['t2v', 'i2v', 'flf2v'])
    reference = catalog.artifacts_for(['r2v'])
    assert catalog.FRAME_MODEL in frame and catalog.REFERENCE_MODEL not in frame
    assert catalog.REFERENCE_MODEL in reference and catalog.REFERENCE_LORA in reference
    assert catalog.TEXT_ENCODER in frame and catalog.TEXT_ENCODER in reference
    assert len(frame) == len(set(frame))
    assert catalog.catalog()['models'][0]['capabilities'][3]['id'] == 'r2v'


def test_hardware_checks_pass_on_windows_x64(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> None:
    card = local_hardware.NvidiaGpu(uuid='GPU-A', name='NVIDIA GeForce RTX 5060', vram_mb=8151, driver='616.56')
    host = local_hardware.Host(system='Windows', arch='AMD64', memory_bytes=32 << 30)
    monkeypatch.setattr(local_hardware, 'host', lambda: host)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (card,))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda root: 100 << 30)
    value = hardware.checks(['t2v', 'i2v', 'flf2v', 'r2v'], tmp_path)
    rows = {row['id']: row for row in value['checks']}
    assert rows['vram']['ok'] is True
    assert rows['ram']['ok'] is True
    assert rows['disk']['ok'] is True
    assert value['ok'] is True


def test_input_rules_follow_local_capabilities():
    from opendirector.domain.input_rules import input_rules

    base = {'kind': 'video', 'protocol': 'comfyui', 'modelId': 'minimax-h3-lite',
            'url': 'http://127.0.0.1:18188', 'apiKey': '',
            'connectionType': 'self_hosted', 'videoAdapter': 'auto'}
    frames = input_rules({**base, 'localCapabilities': ['t2v', 'i2v', 'flf2v']})
    reference = input_rules({**base, 'localCapabilities': ['t2v', 'r2v']})
    assert frames['videoModes'] == ['first_frame'] and frames['maxImages'] == 2
    assert reference['videoModes'] == ['first_frame', 'reference'] and reference['maxImages'] == 9


def test_local_h3_api_catalog_and_hardware(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        catalog = client.get('/api/local-h3/catalog')
        assert catalog.status_code == 200
        assert [item['id'] for item in catalog.json()['models'][0]['capabilities']] == ['t2v', 'i2v', 'flf2v', 'r2v']
        hardware = client.get('/api/local-h3/hardware?capabilities=t2v,i2v')
        assert hardware.status_code == 200
        assert {row['id'] for row in hardware.json()['checks']} >= {'os', 'gpu', 'vram', 'ram', 'disk', 'driver'}


def test_model_list_reports_stopped_local_runtime(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        saved = client.post('/api/model-configs', json={
            'kind': 'video', 'url': 'http://127.0.0.1:18999', 'modelId': 'minimax-h3-lite',
            'connectionType': 'self_hosted', 'protocol': 'comfyui', 'authMode': 'none'})
        assert saved.status_code == 200
        rows = client.get('/api/model-configs').json()
        local = next(item for item in rows if item['protocol'] == 'comfyui')
        assert local['localRuntimeRunning'] is False


def test_supervisor_adopts_running_service_without_state(tmp_path, monkeypatch):
    from opendirector.local_h3 import supervisor as module
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    installer.layout.ensure()
    supervisor = module.Supervisor(installer, port=18188)
    monkeypatch.setattr(supervisor, 'healthy', lambda port, timeout=2: True)
    monkeypatch.setattr(supervisor, '_ours', lambda port: True)
    monkeypatch.setattr(module, '_pid_on_port', lambda port: 4242)
    running = supervisor.running()
    assert running is not None and running.pid == 4242 and running.port == 18188
    assert '18188' in installer.layout.runtime_state.read_text(encoding='utf-8')

    other = module.Supervisor(installer, port=18188)
    monkeypatch.setattr(other, 'healthy', lambda port, timeout=2: True)
    monkeypatch.setattr(other, '_ours', lambda port: False)
    installer.layout.runtime_state.unlink()
    assert other.running() is None


def test_model_payload_accepts_local_capabilities(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    body = {'kind': 'video', 'url': 'http://127.0.0.1:18999', 'modelId': 'minimax-h3-lite',
            'connectionType': 'self_hosted', 'protocol': 'comfyui', 'authMode': 'none',
            'localCapabilities': ['t2v', 'i2v', 'flf2v'], 'localRuntimeRunning': False}
    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        saved = client.post('/api/model-configs', json=body)
        assert saved.status_code == 200, saved.text
        check = client.post('/api/model-configs/availability/check',
                            json={**body, 'configId': saved.json()['id']})
        assert check.status_code == 200, check.text


def test_public_model_ignores_private_capability_fields():
    import uuid

    from opendirector.domain.creation.models import ModelConfigPublic
    from opendirector.domain.input_rules import input_rules

    config = {'id': str(uuid.uuid4()), 'kind': 'video', 'protocol': 'comfyui',
              'modelId': 'minimax-h3-lite', 'url': 'http://127.0.0.1:18188', 'apiKey': '',
              'connectionType': 'self_hosted', 'authMode': 'none', 'proxyMode': 'system',
              'videoAdapter': 'auto', 'localCapabilities': ['t2v', 'i2v'],
              'localRuntimeRunning': False}
    public = ModelConfigPublic.from_service(config, input_rules(config))
    assert public.modelId == 'minimax-h3-lite' and public.inputRules.profile == 'comfyui-h3'


def test_reference_workflow_uses_dotted_autogrow_keys():
    from opendirector.local_h3.workflow import build_h3_reference_workflow

    workflow = build_h3_reference_workflow(
        prompt='fox', width=640, height=384, frames=124, seed=7, steps=4,
        unet='u.safetensors', clip='c.safetensors', video_vae='v.safetensors',
        audio_vae='a.safetensors', lora=None, reference_images=['a.jpg', 'b.jpg'])
    inputs = workflow['6']['inputs']
    assert inputs['ref_images.ref_image_0'] == ['30', 0]
    assert inputs['ref_images.ref_image_1'] == ['31', 0]
    assert 'ref_image_0' not in inputs


def test_stop_all_clears_state_and_stops_orphans(tmp_path, monkeypatch):
    from opendirector.local_h3 import supervisor as module
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    installer.layout.ensure()
    installer.layout.runtime_state.write_text('{"pid": 999, "port": 18998, "startedAt": 0}',
                                              encoding='utf-8')
    supervisor = module.Supervisor(installer)
    monkeypatch.setattr(supervisor, 'healthy', lambda port, timeout=2: False)
    killed = []
    monkeypatch.setattr(supervisor, 'runtime_pids', lambda: [4242])
    monkeypatch.setattr(module, '_terminate', lambda pid: killed.append(pid))
    assert supervisor.stop_all() == 1
    assert killed == [4242]
    assert not installer.layout.runtime_state.exists()


def test_uninstall_disables_capabilities_and_keeps_shared_files(tmp_path, monkeypatch):
    import json

    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    installer.layout.ensure()
    installer.layout.state.write_text(json.dumps({
        'enabledCapabilities': ['t2v', 'i2v', 'flf2v'], 'capabilities': ['t2v', 'i2v', 'flf2v']}),
        encoding='utf-8')
    monkeypatch.setattr(installer, 'capability_ready', lambda capability, files: capability in {'t2v', 'i2v', 'flf2v'})
    status = installer.uninstall(capabilities=['i2v'])
    assert status.capabilities['i2v'] is False
    assert status.capabilities['t2v'] is True
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['enabledCapabilities'] == ['flf2v', 't2v']
    installer.uninstall(capabilities=['t2v', 'flf2v'])
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['enabledCapabilities'] == []
    status = installer.uninstall(models=True)
    assert status.weights_bytes == 0 and not any(status.capabilities.values())


def test_uninstall_framework_removes_runtime(tmp_path):
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    installer.layout.ensure()
    runtime = installer.layout.root / 'runtime'
    (runtime / 'comfyui').mkdir(parents=True)
    (runtime / 'comfyui' / 'main.py').write_text('x', encoding='utf-8')
    installer.uninstall(framework=True)
    assert not runtime.exists()


def test_local_h3_api_uninstall(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        empty = client.post('/api/local-h3/uninstall', json={})
        assert empty.status_code == 422
        result = client.post('/api/local-h3/uninstall', json={'capabilities': ['i2v']})
        assert result.status_code == 200, result.text
        assert result.json()['capabilities']['i2v'] is False


def test_shared_model_root_preserves_separate_runtime_and_weight_locations(tmp_path, monkeypatch):
    from opendirector.local_download_sources import config_root
    from opendirector.local_h3.installer import Layout, default_root, save_root
    from opendirector.local_h3.moss_runtime import MossManager

    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_DESKTOP_USER_DATA', str(tmp_path / 'desktop'))
    monkeypatch.delenv('OPENDIRECTOR_LOCAL_H3_ROOT', raising=False)
    monkeypatch.delenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', raising=False)
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path))
    runtime = tmp_path / '.opendirector' / 'local-inference'
    assert config_root(tmp_path) == runtime
    assert default_root() == runtime / 'local-h3'
    assert MossManager().root == runtime / 'local-moss-sft'
    shared = tmp_path / 'shared'
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(shared))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    assert config_root(tmp_path) == shared
    assert default_root() == shared / 'local-h3'
    assert MossManager().root == shared / 'local-moss-sft'
    assert Layout(default_root()).models == tmp_path / 'weights'
    save_root(tmp_path / 'saved')
    assert default_root() == tmp_path / 'saved'
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'explicit'))
    assert default_root() == tmp_path / 'explicit'


def test_relocate_moves_the_managed_root(tmp_path, monkeypatch):
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path / 'localapp'))
    monkeypatch.delenv('OPENDIRECTOR_LOCAL_H3_ROOT', raising=False)
    old = tmp_path / 'old-h3'
    old.mkdir()
    (old / 'marker.txt').write_text('x', encoding='utf-8')
    new = tmp_path / 'new-h3'
    from opendirector.local_h3.manager import LocalH3Manager

    manager = LocalH3Manager(root=old)
    status = manager.relocate(str(new), move=True)
    assert status['root'] == str(new.resolve())
    assert not old.exists() and (new / 'marker.txt').is_file()
    with pytest.raises(ValueError):
        manager.relocate('relative/path', move=True)


def test_local_h3_api_relocate(tmp_path, monkeypatch):
    old = tmp_path / 'old-h3'
    old.mkdir()
    (old / 'marker.txt').write_text('x', encoding='utf-8')
    new = tmp_path / 'new-h3'
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path / 'localapp'))
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(old))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    with TestClient(create_app(), headers={'x-opendirector-request': '1'}) as client:
        result = client.put('/api/local-h3/root', json={'path': str(new), 'move': True})
        assert result.status_code == 200, result.text
        assert result.json()['root'] == str(new.resolve())
        assert (new / 'marker.txt').is_file()


def test_local_h3_api_status_and_license(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector_api.main import create_app

    headers = {'x-opendirector-request': '1'}
    with TestClient(create_app(), headers=headers) as client:
        status = client.get('/api/local-h3/status')
        assert status.status_code == 200
        body = status.json()
        assert body['installed'] is False and body['root'] == str(tmp_path / 'h3')
        rejected = client.post('/api/local-h3/install', json={'acceptLicense': False})
        assert rejected.status_code == 409
        assert rejected.json()['code'] == 'local_h3_license'


def test_supervisor_detaches_runtime_from_inherited_stdin(tmp_path, monkeypatch):
    import subprocess
    from opendirector.local_h3 import supervisor as module
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    installer.layout.ensure()
    running = module.Supervisor(installer, port=18188)

    class Status:
        installed = True

    class Process:
        pid = 4242

        def poll(self):
            return None

    captured = {}
    real_popen = subprocess.Popen

    def fake_popen(args, **kwargs):
        if not any('main.py' in str(item) for item in args):
            return real_popen(args, **kwargs)
        captured.update(kwargs, args=args)
        return Process()

    monkeypatch.setattr(installer, 'status', lambda *args, **kwargs: Status())
    monkeypatch.setattr(module.Installer, 'platform_ok', True)
    monkeypatch.setattr(module, 'low_memory_args', lambda: [])
    monkeypatch.setattr(module, 'low_vram_args', lambda: [])
    monkeypatch.setattr(module, '_port_available', lambda port: True)
    monkeypatch.setattr(module, '_guard_child', lambda process: None)
    monkeypatch.setattr(module.subprocess, 'Popen', fake_popen)
    monkeypatch.setattr(running, 'healthy', lambda port, timeout=2: True)
    monkeypatch.setattr(running, '_ours', lambda port: False)
    monkeypatch.setattr(running, '_watch_exit', lambda process: None)

    started = running.start(timeout=5)

    assert started.pid == 4242 and started.port == 18188
    for key in ('TMPDIR', 'TEMP', 'TMP'):
        assert captured['env'][key] == str(tmp_path / 'runtime' / 'tmp')
    assert captured['stdin'] is subprocess.DEVNULL
    args = captured['args']
    assert args[args.index('--models-directory') + 1] == str(tmp_path / 'hub')
    assert captured['env']['HF_HUB_CACHE'] == str(tmp_path / 'hub')
    installer.layout.models = tmp_path / 'different-cache'
    assert running.running() is None


def test_installer_child_processes_detach_stdin(tmp_path, monkeypatch):
    import subprocess
    from opendirector.local_h3 import installer as module
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    python = installer.layout.python
    python.parent.mkdir(parents=True, exist_ok=True)
    python.touch()
    for name in module.MSVC_LIBRARIES:
        python.with_name(name).touch()
    import sys
    calls = []
    popen = subprocess.Popen

    def capture(args, **kwargs):
        calls.append(kwargs)
        return popen([sys.executable, '-c', 'pass'], **kwargs)

    monkeypatch.setattr(module.subprocess, 'Popen', capture)
    installer.ensure_env()
    assert installer.env_ready()
    assert len(calls) == 1
    assert all(call['stdin'] is subprocess.DEVNULL for call in calls)



@pytest.fixture(autouse=True)
def isolated_h3_cache(tmp_path, monkeypatch):
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'hub'))


def test_uninstall_cleans_scoped_partials_and_subset_completion_ignores_unselected_partials(tmp_path):
    from opendirector.local_h3 import catalog
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    layout = installer.layout
    layout.ensure()
    layout.state.write_text(json.dumps({
        'capabilities': ['t2v', 'r2v'], 'enabledCapabilities': ['t2v', 'r2v']}))
    frame = layout.models / catalog.FRAME_MODEL.path
    reference = layout.models / catalog.REFERENCE_MODEL.path
    common = layout.models / catalog.TEXT_ENCODER.path
    for destination in (frame, reference, common):
        destination.parent.mkdir(parents=True, exist_ok=True)
        part = destination.with_name(destination.name + '.part')
        part.write_bytes(b'x')
        part.with_name(part.name + '.json').write_text('{}')

    installer.uninstall(capabilities=['t2v'])
    assert not frame.exists()
    assert not frame.with_name(frame.name + '.part').exists()
    assert not frame.with_name(frame.name + '.part.json').exists()
    assert reference.with_name(reference.name + '.part').exists()
    assert common.with_name(common.name + '.part').exists()
    for destination in (common, reference):
        destination.with_name(destination.name + '.part').unlink(missing_ok=True)
        destination.with_name(destination.name + '.part.json').unlink(missing_ok=True)

    layout.state.write_text(json.dumps({
        'capabilities': ['t2v'], 'enabledCapabilities': ['t2v']}))
    assert installer.interrupted_progress() is None
    reference_part = reference.with_name(reference.name + '.part')
    reference_part.write_bytes(b'x')
    assert installer.interrupted_progress() is None
    layout.state.write_text(json.dumps({
        'capabilities': ['t2v', 'r2v'], 'enabledCapabilities': ['t2v']}))
    partial = installer.interrupted_progress()
    assert partial and partial['artifact'] == catalog.REFERENCE_MODEL.path
    layout.state.write_text(json.dumps({
        'capabilities': ['t2v'], 'enabledCapabilities': ['t2v']}))
    frame_part = frame.with_name(frame.name + '.part')
    frame_part.write_bytes(b'y')
    assert installer.interrupted_progress()['artifact'] == catalog.FRAME_MODEL.path

    installer.uninstall(models=True)
    for destination in (frame, reference, common):
        assert not destination.exists()
        assert not destination.with_name(destination.name + '.part').exists()
        assert not destination.with_name(destination.name + '.part.json').exists()
    assert installer.interrupted_progress() is None

    runtime = layout.root / 'runtime'
    package_part = runtime / 'ComfyUI_windows_portable_nvidia.7z.part'
    package_part.parent.mkdir(parents=True, exist_ok=True)
    package_part.write_bytes(b'partial')
    installer.uninstall(framework=True)
    assert not runtime.exists()


def test_download_cancel_interrupts_stalled_response_without_server_release(tmp_path):
    data = b'x' * (2 * 1024 * 1024)
    digest = hashlib.sha256(data).hexdigest()
    sent = threading.Event()
    disconnected = threading.Event()

    class StalledHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            start_header = self.headers.get('Range')
            if start_header == 'bytes=0-0':
                self.send_response(206)
                self.send_header('Content-Range', f'bytes 0-0/{len(data)}')
                self.send_header('Content-Length', '1')
                self.end_headers()
                self.wfile.write(data[:1])
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes 0-{len(data) - 1}/{len(data)}')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data[:1024 * 1024])
            self.wfile.flush()
            sent.set()
            self.connection.settimeout(5)
            try:
                self.rfile.read(1)
            except OSError:
                pass
            disconnected.set()

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), StalledHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    destination = tmp_path / 'stalled.bin'
    cancel = threading.Event()
    outcome = {}

    def run_target():
        try:
            with httpx.Client() as client:
                modelscope.download(client, f'http://127.0.0.1:{server.server_address[1]}/stalled',
                                    destination, size=len(data), sha256=digest, workers=1,
                                    chunk_bytes=len(data), cancel=cancel)
        except BaseException as error:
            outcome['error'] = error

    try:
        worker = threading.Thread(target=run_target, daemon=True)
        worker.start()
        assert sent.wait(5)
        cancel.set()
        worker.join(3)
        assert not worker.is_alive(), 'stalled response did not wake on cancellation'
        assert disconnected.wait(3), 'cancelled client did not close the stalled response'
    finally:
        server.shutdown()
    assert isinstance(outcome['error'], LocalH3Cancelled)
    assert not destination.exists()
    assert destination.with_name(destination.name + '.part').exists()


def test_verification_and_part_hash_are_cancel_aware(tmp_path, monkeypatch):
    from opendirector.local_h3 import modelscope
    from opendirector.local_h3.installer import Installer

    data = b'a' * (2 * 1024 * 1024)
    digest = hashlib.sha256(data).hexdigest()
    complete = tmp_path / 'verified.bin'
    complete.write_bytes(data)
    cancel = threading.Event()
    real_sha256 = hashlib.sha256

    class CancelAfterFirstBlock:
        def __init__(self):
            self.inner = real_sha256()

        def update(self, chunk):
            self.inner.update(chunk)
            cancel.set()

        def hexdigest(self):
            return self.inner.hexdigest()

    monkeypatch.setattr(modelscope.hashlib, 'sha256', CancelAfterFirstBlock)
    with pytest.raises(LocalH3Cancelled):
        modelscope.verify(complete, len(data), digest, cancel=cancel)
    cancel.clear()
    part_destination = tmp_path / 'partial.bin'

    def transport_handler(request):
        header = request.headers.get('range')
        if header == 'bytes=0-0':
            return httpx.Response(206, content=data[:1],
                                  headers={'content-range': f'bytes 0-0/{len(data)}'})
        return httpx.Response(206, content=data,
                              headers={'content-range': f'bytes 0-{len(data) - 1}/{len(data)}'})

    transport = httpx.MockTransport(transport_handler)
    with httpx.Client(transport=transport, follow_redirects=True) as client:
        with pytest.raises(LocalH3Cancelled):
            modelscope.download(client, 'https://example.test/partial', part_destination,
                                size=len(data), sha256=digest, workers=1, chunk_bytes=len(data),
                                cancel=cancel)
    assert not part_destination.exists()
    assert part_destination.with_name(part_destination.name + '.part').exists()

    installer = Installer(tmp_path / 'source')
    route = object()
    original_select = installer._from_source
    monkeypatch.setattr(modelscope.hashlib, 'sha256', real_sha256)

    class Route:
        name = 'test'

        async def select(self):
            return 'https://example.test'

        def failed(self):
            pass

    cancel.clear()

    def integrity(endpoint):
        cancel.set()
        raise LocalH3Error('local_h3_integrity', path='weights/model.bin')

    monkeypatch.setattr('opendirector.local_h3.installer.asyncio.run', lambda value: 'https://example.test')
    with pytest.raises(LocalH3Error) as error:
        original_select(Route(), integrity, cancel)
    assert error.value.code == 'local_h3_integrity'


def test_installer_run_cancel_stops_descendant_writer_while_peer_continues(tmp_path, monkeypatch):
    import signal
    import subprocess
    import sys
    import time
    from opendirector.local_h3.installer import Installer

    target = Installer(tmp_path / 'target')
    peer = Installer(tmp_path / 'peer')
    target.layout.ensure()
    peer.layout.ensure()
    child_pid_file = tmp_path / 'child.pid'
    target_tick = tmp_path / 'target.tick'
    target_ready = tmp_path / 'target.ready'
    peer_tick = tmp_path / 'peer.tick'
    peer_release = tmp_path / 'peer.release'
    child_code = (
        'import os, pathlib, time\n'
        f'p = pathlib.Path({str(target_tick)!r})\n'
        f'pathlib.Path({str(child_pid_file)!r}).write_text(str(os.getpid()))\n'
        'while True:\n'
        "    with p.open('a') as f:\n"
        "        f.write('x')\n"
        '        f.flush()\n'
        '    time.sleep(0.02)\n'
    )
    parent_code = (
        'import pathlib, subprocess, sys, time\n'
        f'subprocess.Popen([sys.executable, "-c", {child_code!r}])\n'
        f'pathlib.Path({str(target_ready)!r}).write_text("ready")\n'
        "print('ready', flush=True)\n"
        'time.sleep(60)\n'
    )
    peer_code = (
        'import pathlib, time\n'
        f'p = pathlib.Path({str(peer_tick)!r})\n'
        f'release = pathlib.Path({str(peer_release)!r})\n'
        'while not release.exists():\n'
        "    with p.open('a') as f:\n"
        "        f.write('y')\n"
        '        f.flush()\n'
        '    time.sleep(0.02)\n'
        "print('peer-done', flush=True)\n"
    )
    cancel = threading.Event()
    target_outcome = {}
    peer_outcome = {}

    def run_target():
        try:
            target._run([sys.executable, '-c', parent_code], cancel=cancel)
        except BaseException as error:
            target_outcome['error'] = error

    def run_peer():
        try:
            peer._run([sys.executable, '-c', peer_code])
        except BaseException as error:
            peer_outcome['error'] = error

    target_thread = threading.Thread(target=run_target, daemon=True)
    peer_thread = threading.Thread(target=run_peer, daemon=True)
    child_pid = None
    try:
        peer_thread.start()
        target_thread.start()
        deadline = time.monotonic() + 10
        while time.monotonic() < deadline and not (target_ready.exists() and child_pid_file.exists()
                                                   and target_tick.exists() and peer_tick.exists()):
            time.sleep(0.05)
        assert child_pid_file.exists() and target_tick.exists() and peer_tick.exists()
        child_pid = int(child_pid_file.read_text())
        cancel.set()
        target_thread.join(5)
        assert not target_thread.is_alive()
        assert isinstance(target_outcome.get('error'), LocalH3Cancelled)
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.kill(child_pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            pytest.fail('descendant writer survived cancellation')
        before = target_tick.stat().st_size
        time.sleep(0.15)
        assert target_tick.stat().st_size == before
        peer_before = peer_tick.stat().st_size
        time.sleep(0.15)
        assert peer_tick.stat().st_size > peer_before
        assert peer_thread.is_alive()
        peer_release.write_text('go')
        peer_thread.join(5)
        assert not peer_thread.is_alive()
        assert 'error' not in peer_outcome
    finally:
        peer_release.write_text('go')
        if child_pid:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass
        for thread in (target_thread, peer_thread):
            if thread.is_alive():
                thread.join(1)


def test_installer_run_natural_parent_exit_cleans_descendant(tmp_path):
    import signal
    import subprocess
    import sys
    import time
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path / 'natural')
    installer.layout.ensure()
    pid_file = tmp_path / 'natural-child.pid'
    tick = tmp_path / 'natural.tick'
    child_code = (
        'import os, pathlib, time\n'
        f'p = pathlib.Path({str(tick)!r})\n'
        f'pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()))\n'
        'while True:\n'
        "    with p.open('a') as f:\n"
        "        f.write('z')\n"
        '        f.flush()\n'
        '    time.sleep(0.02)\n'
    )
    parent_code = (
        'import subprocess, sys, time\n'
        f'subprocess.Popen([sys.executable, "-c", {child_code!r}])\n'
        "print('parent-ready', flush=True)\n"
        'time.sleep(0.3)\n'
    )
    child_pid = None
    try:
        detail = installer._run([sys.executable, '-c', parent_code])
        assert detail == 'parent-ready'
        child_pid = int(pid_file.read_text())
        deadline = time.monotonic() + 5
        while time.monotonic() < deadline:
            try:
                os.kill(child_pid, 0)
            except ProcessLookupError:
                break
            time.sleep(0.05)
        else:
            pytest.fail('descendant survived natural parent completion')
        before = tick.stat().st_size
        time.sleep(0.15)
        assert tick.stat().st_size == before
    finally:
        if child_pid:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass


def test_installer_run_reports_unconfirmed_cleanup_after_natural_exit(tmp_path, monkeypatch):
    import signal
    import sys
    import time
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path / 'unconfirmed')
    installer.layout.ensure()
    pid_file = tmp_path / 'unconfirmed-child.pid'
    child_code = (
        'import os, pathlib, time\n'
        f'pathlib.Path({str(pid_file)!r}).write_text(str(os.getpid()))\n'
        'time.sleep(30)\n'
    )
    parent_code = (
        'import subprocess, sys, time\n'
        f'subprocess.Popen([sys.executable, "-c", {child_code!r}])\n'
        "print('parent-ready', flush=True)\n"
        'time.sleep(0.2)\n'
    )
    monkeypatch.setattr(Installer, '_terminate_process', staticmethod(lambda *args, **kwargs: False))
    child_pid = None
    try:
        with pytest.raises(LocalH3Error) as error:
            installer._run([sys.executable, '-c', parent_code])
        assert error.value.code == 'local_model_cancel'
        child_pid = int(pid_file.read_text())
    finally:
        if child_pid:
            try:
                os.kill(child_pid, signal.SIGKILL)
            except OSError:
                pass
