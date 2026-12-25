import hashlib
import json
import os
import threading
import time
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
                                     chunk_bytes=512 * 1024, progress=lambda done, total: events.append((done, total)))
    assert status == 'downloaded'
    assert destination.read_bytes() == PAYLOAD
    assert events[1] == (256 * 1024, len(PAYLOAD))
    assert events == sorted(events)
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


def test_download_preset_cancel_skips_hashing_and_keeps_destination(tmp_path, monkeypatch):
    data = b'complete-model-bytes'
    digest = hashlib.sha256(data).hexdigest()
    destination = tmp_path / 'model.bin'
    destination.write_bytes(data)
    before = destination.stat()
    hashed = []
    monkeypatch.setattr(modelscope, 'sha256_file',
                        lambda *args, **kwargs: hashed.append(args) or digest)
    cancel = threading.Event()
    cancel.set()
    with httpx.Client(transport=httpx.MockTransport(lambda _: pytest.fail('unexpected request'))) as client:
        with pytest.raises(LocalH3Cancelled):
            modelscope.download(client, 'https://example.test/model', destination,
                                size=len(data), sha256=digest, cancel=cancel)
    assert hashed == []
    assert destination.read_bytes() == data
    assert destination.stat().st_mtime_ns == before.st_mtime_ns
    assert not destination.with_name(destination.name + '.part').exists()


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
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path / 'appdata'))


def test_space_plan_deduplicates_shared_weights_and_reports_runtime(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan

    root, models = tmp_path / 'root', tmp_path / 'models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 200 << 30)
    runtime_download = sum(item.size for item in catalog.RUNTIME_ARTIFACTS)
    frame = catalog.artifacts_for(['t2v'])
    all_files = catalog.artifacts_for(catalog.CAPABILITY_IDS)
    frame_plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    shared_plan = space_plan(root, models, ['t2v', 'i2v', 'flf2v'], runtime_ready=False)
    full_plan = space_plan(root, models, catalog.CAPABILITY_IDS, runtime_ready=False)
    frame_bytes = catalog.artifact_bytes(frame)
    all_bytes = catalog.artifact_bytes(all_files)
    assert frame_plan['totals']['newDownloadBytes'] == frame_bytes + runtime_download
    assert shared_plan['totals']['newDownloadBytes'] == frame_bytes + runtime_download
    assert shared_plan['totals']['installPeakBytes'] == frame_bytes + catalog.EXTRA_BYTES
    assert full_plan['totals']['newDownloadBytes'] == all_bytes + runtime_download
    assert full_plan['totals']['longTermBytes'] == all_bytes + catalog.EXTRA_BYTES
    assert full_plan['totals']['installPeakBytes'] == all_bytes + catalog.EXTRA_BYTES
    assert full_plan['totals']['longTermBytes'] < sum(
        item['totalBytes'] for item in catalog.catalog()['models'][0]['capabilities'])
    assert full_plan['runtime']['state'] == 'missing'
    assert full_plan['runtime']['remainingDownloadBytes'] == runtime_download
    assert full_plan['volumes'][0]['cachedBytes'] == 0
    assert full_plan['ok'] is True


def test_space_plan_append_reference_deducts_cache_and_partial_chunk(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import (
        installation_space, remember_verified_weight, space_plan,
    )

    monkeypatch.setattr(modelscope, 'CHUNK_BYTES', 1024 * 1024)
    root, models = tmp_path / 'root', tmp_path / 'models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 200 << 30)
    installed = ['t2v', 'i2v', 'flf2v']
    installed_files = catalog.artifacts_for(installed)
    for item in installed_files:
        target = models / item.path
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open('wb') as handle:
            handle.truncate(item.size)
        remember_verified_weight(target, item)
    part = models / catalog.REFERENCE_MODEL.path
    part.parent.mkdir(parents=True, exist_ok=True)
    with part.with_name(part.name + '.part').open('wb') as handle:
        handle.truncate(catalog.REFERENCE_MODEL.size)
    done = [[0, 0, modelscope.CHUNK_BYTES - 1]]
    part.with_name(part.name + '.part.json').write_text(json.dumps({
        'size': catalog.REFERENCE_MODEL.size, 'sha256': catalog.REFERENCE_MODEL.sha256,
        'done': done}), encoding='utf-8')
    plan = space_plan(root, models, ['r2v'], runtime_ready=True, installed=installed)
    common_bytes = catalog.artifact_bytes(catalog.COMMON_ARTIFACTS)
    reference_remaining = (catalog.REFERENCE_MODEL.size - modelscope.CHUNK_BYTES
                           + catalog.REFERENCE_LORA.size)
    retained = catalog.artifact_bytes(catalog.artifacts_for(catalog.CAPABILITY_IDS))
    assert plan['capabilities'] == ['r2v']
    assert plan['installedCapabilities'] == installed
    assert set(plan['verifiedArtifacts']) == {item.path for item in installed_files}
    assert plan['totals']['newDownloadBytes'] == reference_remaining
    assert plan['totals']['installPeakBytes'] == reference_remaining
    assert plan['totals']['longTermBytes'] == retained
    assert plan['totals']['cachedBytes'] == common_bytes + modelscope.CHUNK_BYTES
    assert plan['runtime']['state'] == 'ready'
    volume = plan['volumes'][0]
    assert volume['newDownloadBytes'] == reference_remaining
    assert volume['deficitBytes'] == 0
    files = catalog.artifacts_for(['r2v'])
    _, _, expected_peak = installation_space(root, models, files, True, runtime_cached=0)
    assert plan['volumes'][0]['installPeakBytes'] == expected_peak


def test_space_plan_runtime_partial_cache_and_ready_state(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import installation_space, space_plan

    chunk = 1024 * 1024
    monkeypatch.setattr(modelscope, 'CHUNK_BYTES', chunk)
    portable_payload = b'p' * (3 * chunk)
    portable = catalog.Artifact(catalog.PORTABLE.filename, len(portable_payload),
                                hashlib.sha256(portable_payload).hexdigest())
    extractor = catalog.Artifact('7zr.exe', chunk, hashlib.sha256(b'e' * chunk).hexdigest())
    msvc = catalog.Artifact('msvc.whl', chunk, hashlib.sha256(b'm' * chunk).hexdigest())
    monkeypatch.setattr(catalog, 'RUNTIME_ARTIFACTS', (portable, extractor, msvc))
    monkeypatch.setattr(catalog, 'EXTRA_BYTES', 4 * chunk)
    root, models = tmp_path / 'root', tmp_path / 'models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 200 << 30)
    runtime_dir = root / 'runtime'
    part = runtime_dir / (portable.filename + '.part')
    runtime_dir.mkdir(parents=True)
    with part.open('wb') as handle:
        handle.truncate(portable.size)
    part.with_name(part.name + '.json').write_text(json.dumps({
        'size': portable.size, 'sha256': portable.sha256,
        'done': [[0, 0, chunk - 1]]}), encoding='utf-8')
    weights = catalog.artifact_bytes(catalog.artifacts_for(['t2v']))
    partial = space_plan(root, models, ['t2v'], runtime_ready=False)
    remaining_runtime = sum(item.size for item in catalog.RUNTIME_ARTIFACTS) - chunk
    assert partial['runtime']['state'] == 'partial'
    assert partial['runtime']['cachedBytes'] == chunk
    assert partial['runtime']['remainingDownloadBytes'] == remaining_runtime
    assert partial['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - chunk
    assert partial['runtime']['longTermBytes'] == catalog.EXTRA_BYTES
    assert partial['totals']['newDownloadBytes'] == weights + remaining_runtime
    assert partial['totals']['installPeakBytes'] == weights + catalog.EXTRA_BYTES - chunk
    files = catalog.artifacts_for(['t2v'])
    _, _, peak = installation_space(root, models, files, False,
                                    runtime_cached=partial['runtime']['cachedBytes'])
    assert partial['totals']['installPeakBytes'] == peak
    package = runtime_dir / portable.filename
    part.unlink()
    part.with_name(part.name + '.json').unlink()
    package.write_bytes(portable_payload)
    cached_package = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert cached_package['runtime']['state'] == 'partial'
    assert cached_package['runtime']['cachedBytes'] == portable.size
    assert cached_package['runtime']['remainingDownloadBytes'] == extractor.size + msvc.size
    assert cached_package['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - portable.size
    package.unlink()
    ready_dir = root / 'runtime' / f'portable-{catalog.COMFYUI_VERSION}'
    ready_dir.mkdir(parents=True, exist_ok=True)
    (ready_dir / 'marker.bin').write_bytes(b'x' * 128)
    ready = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert ready['runtime'] == {'ready': True, 'state': 'ready', 'cachedBytes': 128,
                                'remainingDownloadBytes': 0, 'reserveBytes': 0, 'longTermBytes': 128}
    assert ready['totals']['newDownloadBytes'] == weights
    assert ready['totals']['installPeakBytes'] == weights
    assert ready['totals']['longTermBytes'] == weights + 128


def test_h3_corrupt_runtime_archive_is_not_reusable_cache(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import installation_space, require_space, space_plan
    from opendirector.local_h3.installer import Installer

    payload = b'good' * 16
    portable = catalog.Artifact(catalog.PORTABLE.filename, len(payload),
                                hashlib.sha256(payload).hexdigest())
    monkeypatch.setattr(catalog, 'RUNTIME_ARTIFACTS', (portable,))
    monkeypatch.setattr(catalog, 'EXTRA_BYTES', 1024)
    root, models = tmp_path / 'root', tmp_path / 'models'
    installer = Installer(root)
    installer.layout.models = models
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    runtime_dir = root / 'runtime'
    runtime_dir.mkdir(parents=True)
    package = runtime_dir / portable.filename
    package.write_bytes(b'x' * len(payload))
    weights = catalog.artifact_bytes(catalog.artifacts_for(['t2v']))
    fresh_needed = weights + catalog.EXTRA_BYTES
    free = fresh_needed - 1
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert plan['runtime']['cachedBytes'] == 0
    assert plan['runtime']['remainingDownloadBytes'] == portable.size
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES
    assert plan['totals']['installPeakBytes'] == fresh_needed
    assert plan['totals']['deficitBytes'] == 1
    assert plan['ok'] is False
    files = catalog.artifacts_for(['t2v'])
    path, free_seen, needed = installation_space(root, models, files, False, verify=False,
                                                  runtime_cached=plan['runtime']['cachedBytes'])
    assert (free_seen, needed) == (free, fresh_needed)
    with pytest.raises(LocalH3Error) as rejected:
        require_space(path, free_seen, needed)
    assert rejected.value.code == 'local_h3_space'
    item = catalog.Artifact('weight', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(AssertionError('source should not start')))
    runtime_needed = catalog.EXTRA_BYTES + item.size
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: runtime_needed - 1)
    with pytest.raises(LocalH3Error) as error:
        installer.install(accept_license=True)
    assert error.value.code == 'local_h3_space'
    assert error.value.params['requiredBytes'] == runtime_needed
    package.write_bytes(payload)
    legal = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert legal['runtime']['cachedBytes'] == portable.size
    assert legal['runtime']['remainingDownloadBytes'] == 0
    assert legal['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - portable.size
    assert legal['totals']['newDownloadBytes'] == weights
    assert legal['totals']['installPeakBytes'] == weights + catalog.EXTRA_BYTES - portable.size
    expected = catalog.EXTRA_BYTES - portable.size + item.size
    _, free_value, legal_needed = installation_space(root, models, [item], False, verify=False,
                                                      runtime_cached=legal['runtime']['cachedBytes'])
    assert legal_needed == expected
    require_space(root, legal_needed, legal_needed)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: expected - 1)
    _, free_value, legal_needed = installation_space(root, models, [item], False, verify=False,
                                                      runtime_cached=legal['runtime']['cachedBytes'])
    assert free_value == expected - 1 and legal_needed == expected
    with pytest.raises(LocalH3Error):
        require_space(root, free_value, legal_needed)


def test_h3_verifies_same_size_weight_once_and_invalidates_on_change(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan

    payload = b'valid-weight'
    item = catalog.Artifact('diffusion_models/verified.safetensors', len(payload),
                            hashlib.sha256(payload).hexdigest())
    capability = catalog.Capability('t2v', (item,))
    monkeypatch.setattr(catalog, 'COMMON_ARTIFACTS', ())
    monkeypatch.setattr(catalog, 'CAPABILITIES', (capability,))
    root, models = tmp_path / 'root', tmp_path / 'models'
    target = models / item.path
    target.parent.mkdir(parents=True)
    target.write_bytes(payload)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 << 30)
    hashes = []
    verify_calls = []
    original_sha = modelscope.sha256_file
    original_verify = modelscope.verify

    def counting_sha(path):
        hashes.append(Path(path))
        return original_sha(Path(path))

    def counting_verify(path, size, sha):
        verify_calls.append(Path(path))
        return original_verify(path, size, sha)

    monkeypatch.setattr(modelscope, 'sha256_file', counting_sha)
    monkeypatch.setattr(modelscope, 'verify', counting_verify)
    first = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert first['totals']['newDownloadBytes'] == 0
    assert first['verifiedArtifacts'] == [item.path]
    assert len(verify_calls) == 1 and len(hashes) == 1
    credential = tmp_path / 'appdata' / 'OpenDirector' / 'verified-weights.json'
    assert credential.is_file()
    assert not root.exists()
    records = json.loads(credential.read_text(encoding='utf-8'))['files']
    resolved = str(target.resolve())
    assert records[resolved] == {
        'path': resolved,
        'size': len(payload),
        'mtime_ns': target.stat().st_mtime_ns,
        'sha256': item.sha256,
        'verified': True,
    }
    second = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert second['totals']['newDownloadBytes'] == 0
    assert second['verifiedArtifacts'] == [item.path]
    assert len(verify_calls) == 1 and len(hashes) == 1
    target.write_bytes(b'wrong-weight')
    changed = target.stat()
    os.utime(target, ns=(changed.st_atime_ns, changed.st_mtime_ns + 1_000_000))
    corrupt = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert corrupt['totals']['newDownloadBytes'] == item.size
    assert corrupt['verifiedArtifacts'] == []
    assert len(verify_calls) == 2 and len(hashes) == 2
    records = json.loads(credential.read_text(encoding='utf-8'))['files']
    assert records[resolved] == {
        'path': resolved,
        'size': len(payload),
        'mtime_ns': target.stat().st_mtime_ns,
        'sha256': item.sha256,
        'verified': False,
    }
    repeat_corrupt = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert repeat_corrupt['totals']['newDownloadBytes'] == item.size
    assert repeat_corrupt['verifiedArtifacts'] == []
    assert len(verify_calls) == 2 and len(hashes) == 2
    target.write_bytes(payload)
    restored = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert restored['totals']['newDownloadBytes'] == 0
    assert restored['verifiedArtifacts'] == [item.path]
    assert len(verify_calls) == 3 and len(hashes) == 3
    touched = target.stat()
    os.utime(target, ns=(touched.st_atime_ns, touched.st_mtime_ns + 2_000_000))
    retouched = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert retouched['totals']['newDownloadBytes'] == 0
    assert retouched['verifiedArtifacts'] == [item.path]
    assert len(verify_calls) == 4 and len(hashes) == 4
    cached_again = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert cached_again['totals']['newDownloadBytes'] == 0
    assert cached_again['verifiedArtifacts'] == [item.path]
    assert len(verify_calls) == 4 and len(hashes) == 4


def test_h3_checks_oserror_fallback_keeps_plan_shape_and_ready_long_term(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import checks

    root, models = tmp_path / 'root', tmp_path / 'models'
    ready_dir = root / 'runtime' / f'portable-{catalog.COMFYUI_VERSION}'
    ready_dir.mkdir(parents=True)
    (ready_dir / 'marker.bin').write_bytes(b'x' * 256)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes',
                        lambda _: (_ for _ in ()).throw(OSError('drive unavailable')))
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: ())
    monkeypatch.setattr(local_hardware, 'host', lambda: local_hardware.Host(
        system='Windows', arch='AMD64', memory_bytes=64 << 30))
    weights = catalog.artifact_bytes(catalog.artifacts_for(['t2v']))
    report = checks(['t2v'], root, models, runtime_ready=True)
    fallback = report['space']
    assert fallback['verifiedArtifacts'] == []
    assert fallback['runtime']['state'] == 'ready'
    assert fallback['runtime']['longTermBytes'] == 256
    assert fallback['totals']['newDownloadBytes'] == weights
    assert fallback['totals']['installPeakBytes'] == weights
    assert fallback['totals']['longTermBytes'] == weights + 256
    assert fallback['volumes'][0]['longTermBytes'] == weights + 256
    assert fallback['totals']['cachedBytes'] == 256
    assert fallback['ok'] is False

    runtime_download = sum(item.size for item in catalog.RUNTIME_ARTIFACTS)
    missing = checks(['t2v'], root, models, runtime_ready=False)['space']
    assert missing['verifiedArtifacts'] == []
    assert missing['runtime']['state'] == 'missing'
    assert missing['totals']['newDownloadBytes'] == weights + runtime_download
    assert missing['volumes'][0]['newDownloadBytes'] == weights + runtime_download
    assert missing['totals']['installPeakBytes'] == weights + catalog.EXTRA_BYTES
    assert missing['volumes'][0]['installPeakBytes'] == weights + catalog.EXTRA_BYTES
    assert missing['totals']['longTermBytes'] == weights + catalog.EXTRA_BYTES
    assert missing['volumes'][0]['longTermBytes'] == weights + catalog.EXTRA_BYTES

    retained = catalog.artifact_bytes(catalog.artifacts_for(['t2v', 'r2v']))
    retained_ready = checks(['t2v'], root, models, runtime_ready=True, installed=['r2v'])['space']
    assert retained_ready['capabilities'] == ['t2v']
    assert retained_ready['installedCapabilities'] == ['r2v']
    assert retained_ready['totals']['newDownloadBytes'] == weights
    assert retained_ready['totals']['installPeakBytes'] == weights
    assert retained_ready['totals']['longTermBytes'] == retained + 256
    assert retained_ready['volumes'][0]['longTermBytes'] == retained + 256

    all_weights = catalog.artifact_bytes(catalog.artifacts_for(catalog.CAPABILITY_IDS))
    empty = checks([], root, models, runtime_ready=False, installed=catalog.CAPABILITY_IDS)['space']
    assert empty['capabilities'] == []
    assert empty['installedCapabilities'] == list(catalog.CAPABILITY_IDS)
    assert empty['totals']['newDownloadBytes'] == 0
    assert empty['totals']['installPeakBytes'] == 0
    assert empty['totals']['longTermBytes'] == all_weights + catalog.EXTRA_BYTES
    assert empty['volumes'][0]['longTermBytes'] == all_weights + catalog.EXTRA_BYTES
    assert empty['totals']['deficitBytes'] == 0

    empty_ready = checks([], root, models, runtime_ready=True,
                         installed=catalog.CAPABILITY_IDS)['space']
    assert empty_ready['totals']['longTermBytes'] == all_weights + 256
    assert empty_ready['volumes'][0]['longTermBytes'] == all_weights + 256
    assert empty_ready['totals']['cachedBytes'] == 256


def test_h3_probe_with_cached_weight_keeps_missing_root_untouched(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import checks, space_plan

    payload = b'valid-weight'
    item = catalog.Artifact('diffusion_models/verified.safetensors', len(payload),
                            hashlib.sha256(payload).hexdigest())
    capability = catalog.Capability('t2v', (item,))
    monkeypatch.setattr(catalog, 'COMMON_ARTIFACTS', ())
    monkeypatch.setattr(catalog, 'CAPABILITIES', (capability,))
    root, models = tmp_path / 'missing-root', tmp_path / 'models'
    target = models / item.path
    target.parent.mkdir(parents=True)
    target.write_bytes(payload)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 << 30)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: ())
    plan = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert plan['verifiedArtifacts'] == [item.path]
    assert not root.exists()
    credential = tmp_path / 'appdata' / 'OpenDirector' / 'verified-weights.json'
    assert credential.is_file()
    assert not (root / 'verified-weights.json').exists()
    report = checks(['t2v'], root, models, runtime_ready=True)
    assert report['space']['verifiedArtifacts'] == [item.path]
    assert not root.exists()


def test_h3_read_only_probe_creates_no_directories(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3.hardware import checks, space_plan

    root, models = tmp_path / 'missing-root', tmp_path / 'missing-models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 200 << 30)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: ())
    plan = space_plan(root, models, ['t2v'], runtime_ready=True)
    assert plan['ok'] is True
    assert not root.exists() and not models.exists()
    assert not (tmp_path / 'appdata' / 'OpenDirector').exists()
    checks(['t2v'], root, models, runtime_ready=True)
    assert not root.exists() and not models.exists()
    assert not (tmp_path / 'appdata' / 'OpenDirector').exists()


def test_h3_corrupt_same_size_weight_excluded_from_plan_and_install(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import installation_space, require_space, space_plan
    from opendirector.local_h3.installer import Installer

    payload = b'valid-weight'
    corrupt = b'wrong-weight'
    assert len(payload) == len(corrupt)
    item = catalog.Artifact('diffusion_models/weighted.safetensors', len(payload),
                            hashlib.sha256(payload).hexdigest())
    capability = catalog.Capability('t2v', (item,))
    monkeypatch.setattr(catalog, 'COMMON_ARTIFACTS', ())
    monkeypatch.setattr(catalog, 'CAPABILITIES', (capability,))
    root, models = tmp_path / 'root', tmp_path / 'models'
    target = models / item.path
    target.parent.mkdir(parents=True)
    target.write_bytes(corrupt)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    fresh_needed = item.size + catalog.EXTRA_BYTES
    free = fresh_needed - 1
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    runtime_download = sum(artifact.size for artifact in catalog.RUNTIME_ARTIFACTS)
    assert plan['verifiedArtifacts'] == []
    assert plan['totals']['cachedBytes'] == 0
    assert plan['totals']['newDownloadBytes'] == item.size + runtime_download
    assert plan['totals']['installPeakBytes'] == fresh_needed
    assert plan['totals']['deficitBytes'] == 1
    assert plan['ok'] is False
    files = catalog.artifacts_for(['t2v'])
    path, free_seen, needed = installation_space(
        root, models, files, False, verify=False,
        runtime_cached=plan['runtime']['cachedBytes'])
    assert (free_seen, needed) == (free, fresh_needed)
    installer = Installer(root)
    installer.layout.models = models
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(AssertionError('source should not start')))
    with pytest.raises(LocalH3Error) as error:
        installer.install(accept_license=True)
    assert error.value.code == 'local_h3_space'
    assert error.value.params['requiredBytes'] == fresh_needed
    assert not installer.layout.state.exists()
    target.write_bytes(payload)
    valid = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert valid['verifiedArtifacts'] == [item.path]
    assert valid['totals']['cachedBytes'] == item.size
    assert valid['totals']['installPeakBytes'] == catalog.EXTRA_BYTES
    assert valid['totals']['deficitBytes'] == 0
    assert valid['ok'] is True
    _, _, valid_needed = installation_space(
        root, models, files, False, verify=False,
        runtime_cached=valid['runtime']['cachedBytes'])
    assert valid_needed == catalog.EXTRA_BYTES
    with pytest.raises(LocalH3Error):
        require_space(path, catalog.EXTRA_BYTES - 1, valid_needed)


def test_h3_install_strong_verification_rejects_changed_cache_and_refreshes_credential(
        tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan
    from opendirector.local_h3.installer import Installer

    payload = b'valid-weight'
    corrupt = b'wrong-weight'
    assert len(payload) == len(corrupt)
    item = catalog.Artifact('diffusion_models/verified.safetensors', len(payload),
                            hashlib.sha256(payload).hexdigest())
    capability = catalog.Capability('t2v', (item,))
    monkeypatch.setattr(catalog, 'COMMON_ARTIFACTS', ())
    monkeypatch.setattr(catalog, 'CAPABILITIES', (capability,))
    root, models = tmp_path / 'missing-root', tmp_path / 'models'
    target = models / item.path
    target.parent.mkdir(parents=True)
    target.write_bytes(payload)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: catalog.EXTRA_BYTES)
    credential = tmp_path / 'appdata' / 'OpenDirector' / 'verified-weights.json'
    resolved = str(target.resolve())
    verified_plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert verified_plan['verifiedArtifacts'] == [item.path]
    assert verified_plan['totals']['installPeakBytes'] == catalog.EXTRA_BYTES
    assert verified_plan['ok'] is True
    assert json.loads(credential.read_text(encoding='utf-8'))['files'][resolved]['verified'] is True
    original = target.stat()
    target.write_bytes(corrupt)
    os.utime(target, ns=(original.st_atime_ns, original.st_mtime_ns))
    replaced = target.stat()
    assert replaced.st_size == original.st_size
    assert replaced.st_mtime_ns == original.st_mtime_ns
    stale_plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert stale_plan['verifiedArtifacts'] == [item.path]
    assert stale_plan['ok'] is True
    installer = Installer(root)
    installer.layout.models = models
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(Installer, 'platform_ok', True)
    called = []

    def fail_phase(name):
        def fail(*args, **kwargs):
            called.append(name)
            raise AssertionError(name)
        return fail

    monkeypatch.setattr(installer, 'ensure_source', fail_phase('source'))
    monkeypatch.setattr(installer, 'ensure_env', fail_phase('env'))
    monkeypatch.setattr(installer, 'ensure_models', fail_phase('models'))
    with pytest.raises(LocalH3Error) as rejected:
        installer.install(accept_license=True)
    assert rejected.value.code == 'local_h3_space'
    assert rejected.value.params['requiredBytes'] == catalog.EXTRA_BYTES + item.size
    assert called == []
    assert not root.exists()
    assert not installer.layout.state.exists()
    assert not installer.layout.source.exists()
    assert not (installer.layout.portable / 'ready').exists()
    records = json.loads(credential.read_text(encoding='utf-8'))['files']
    assert records[resolved] == {
        'path': resolved,
        'size': item.size,
        'mtime_ns': replaced.st_mtime_ns,
        'sha256': item.sha256,
        'verified': False,
    }
    negative_plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert negative_plan['verifiedArtifacts'] == []
    assert negative_plan['totals']['installPeakBytes'] == catalog.EXTRA_BYTES + item.size
    assert negative_plan['totals']['deficitBytes'] == item.size
    assert negative_plan['ok'] is False
    target.write_bytes(payload)
    restored = target.stat()
    os.utime(target, ns=(restored.st_atime_ns, restored.st_mtime_ns + 1_000_000))
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(RuntimeError('source reached')))
    with pytest.raises(RuntimeError, match='source reached'):
        installer.install(accept_license=True)
    assert called == []
    records = json.loads(credential.read_text(encoding='utf-8'))['files']
    assert records[resolved]['verified'] is True
    assert records[resolved]['size'] == item.size
    assert records[resolved]['mtime_ns'] == target.stat().st_mtime_ns
    assert records[resolved]['sha256'] == item.sha256


def test_h3_ensure_models_records_and_reuses_weight_credential(tmp_path, monkeypatch):
    from opendirector import local_download_sources as sources
    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import installation_space
    from opendirector.local_h3.installer import Installer

    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    (tmp_path / 'download-sources.toml').write_text(
        '[sources.modelscope]\nmirrors=["https://model.test"]', encoding='utf-8')
    payload = b'abc'
    item = catalog.Artifact('model.bin', len(payload), hashlib.sha256(payload).hexdigest())
    installer = Installer(tmp_path / 'windows')
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    target = installer.layout.models / item.path

    async def probe(*args, **kwargs):
        return 0.1

    def transfer(client, url, destination, **kwargs):
        destination.write_bytes(payload)
        return 'downloaded'

    monkeypatch.setattr(sources, 'endpoint_probe', probe)
    monkeypatch.setattr(modelscope, 'download', transfer)
    assert installer.ensure_models() == {item.path: 'downloaded'}
    assert target.is_file()
    credential = tmp_path / 'appdata' / 'OpenDirector' / 'verified-weights.json'
    assert credential.is_file()
    records = json.loads(credential.read_text(encoding='utf-8'))['files']
    assert records[str(target.resolve())]['verified'] is True
    original_sha = modelscope.sha256_file
    monkeypatch.setattr(modelscope, 'sha256_file',
                        lambda path: (_ for _ in ()).throw(AssertionError('cached weight was hashed')))
    _, _, cached = installation_space(installer.layout.root, installer.layout.models, [item], True)
    assert cached == 0
    monkeypatch.setattr(modelscope, 'sha256_file', original_sha)
    target.write_bytes(b'bad')
    changed = target.stat()
    os.utime(target, ns=(changed.st_atime_ns, changed.st_mtime_ns + 1_000_000))
    _, _, corrupt = installation_space(installer.layout.root, installer.layout.models, [item], True)
    assert corrupt == item.size


def test_space_plan_explicit_empty_selection_differs_from_default(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan

    root, models = tmp_path / 'root', tmp_path / 'models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 200 << 30)
    empty = space_plan(root, models, [], runtime_ready=False)
    default = space_plan(root, models, None, runtime_ready=False)
    assert empty['capabilities'] == []
    assert all(value == 0 for value in empty['totals'].values())
    assert all(value == 0 for key, value in empty['volumes'][0].items()
               if key not in ('volume', 'freeBytes'))
    assert empty['volumes'][0]['installPeakBytes'] == 0
    assert empty['ok'] is True
    assert default['capabilities'] == list(catalog.DEFAULT_CAPABILITIES)
    assert default['totals']['newDownloadBytes'] > 0
    assert default['totals']['installPeakBytes'] == (
        catalog.artifact_bytes(catalog.artifacts_for(None)) + catalog.EXTRA_BYTES)
    runtime_dir = root / 'runtime' / f'portable-{catalog.COMFYUI_VERSION}'
    runtime_dir.mkdir(parents=True)
    (runtime_dir / 'marker.bin').write_bytes(b'x' * 256)
    ready_empty = space_plan(root, models, [], runtime_ready=True)
    assert ready_empty['runtime'] == {'ready': True, 'state': 'ready', 'cachedBytes': 256,
                                      'remainingDownloadBytes': 0, 'reserveBytes': 0,
                                      'longTermBytes': 256}
    assert all(value == 0 for value in ready_empty['totals'].values())
    assert all(value == 0 for key, value in ready_empty['volumes'][0].items()
               if key not in ('volume', 'freeBytes'))


def test_h3_install_does_not_deduct_stale_runtime_tree(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan
    from opendirector.local_h3.installer import Installer

    root, models = tmp_path / 'root', tmp_path / 'models'
    installer = Installer(root)
    installer.layout.models = models
    old_tree = installer.layout.portable
    old_tree.mkdir(parents=True)
    with (old_tree / 'old.bin').open('wb') as handle:
        handle.truncate(6 << 30)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    free = 7 << 30
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    item = catalog.Artifact('weight', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(AssertionError('source should not start')))
    plan = space_plan(root, models, ['t2v'], runtime_ready=False)
    assert plan['runtime']['cachedBytes'] == 0
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES
    assert plan['runtime']['longTermBytes'] == catalog.EXTRA_BYTES
    assert plan['totals']['installPeakBytes'] == (
        catalog.EXTRA_BYTES + catalog.artifact_bytes(catalog.artifacts_for(['t2v'])))
    with pytest.raises(LocalH3Error) as error:
        installer.install(accept_license=True)
    assert error.value.code == 'local_h3_space'
    assert error.value.params['requiredBytes'] == catalog.EXTRA_BYTES + item.size


def test_space_plan_splits_volumes_and_reports_deficit(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.hardware import space_plan

    root, models = tmp_path / 'root', tmp_path / 'models'
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=2 if path == models else 1)))
    free_root = 10 << 30
    free_models = 100 << 30
    monkeypatch.setattr(local_hardware, 'disk_free_bytes',
                        lambda path: free_root if path == root else free_models)
    plan = space_plan(root, models, ['t2v', 'r2v'], runtime_ready=False)
    assert len(plan['volumes']) == 2
    runtime_row, weights_row = plan['volumes']
    weights = catalog.artifact_bytes(catalog.artifacts_for(['t2v', 'r2v']))
    runtime_download = sum(item.size for item in catalog.RUNTIME_ARTIFACTS)
    for row in plan['volumes']:
        assert set(row) >= {'volume', 'freeBytes', 'newDownloadBytes', 'longTermBytes',
                            'installPeakBytes', 'cachedBytes', 'deficitBytes'}
    assert runtime_row['freeBytes'] == free_root
    assert runtime_row['installPeakBytes'] == catalog.EXTRA_BYTES
    assert runtime_row['newDownloadBytes'] == runtime_download
    assert runtime_row['longTermBytes'] == catalog.EXTRA_BYTES
    assert runtime_row['deficitBytes'] == catalog.EXTRA_BYTES - free_root
    assert weights_row['freeBytes'] == free_models
    assert weights_row['installPeakBytes'] == weights
    assert weights_row['newDownloadBytes'] == weights
    assert weights_row['longTermBytes'] == weights
    assert weights_row['deficitBytes'] == 0
    assert plan['totals']['deficitBytes'] == catalog.EXTRA_BYTES - free_root
    assert plan['ok'] is False


def test_hardware_checks_disk_judgement_follows_space_plan(monkeypatch, tmp_path):
    root, models = tmp_path / 'root', tmp_path / 'models'
    card = local_hardware.NvidiaGpu(uuid='GPU-A', name='NVIDIA GeForce RTX 5060', vram_mb=8151, driver='616.56')
    host = local_hardware.Host(system='Windows', arch='AMD64', memory_bytes=32 << 30)
    monkeypatch.setattr(local_hardware, 'host', lambda: host)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (card,))
    from opendirector.local_h3 import catalog
    all_weights = catalog.artifact_bytes(catalog.artifacts_for(catalog.CAPABILITY_IDS))
    peak = all_weights + catalog.EXTRA_BYTES
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: peak - 1)
    tight = hardware.checks(list(catalog.CAPABILITY_IDS), root, models)
    disk_row = next(row for row in tight['checks'] if row['id'] == 'disk')
    assert disk_row['ok'] is False
    assert tight['space']['totals']['deficitBytes'] == 1
    assert tight['ok'] is False
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: peak)
    enough = hardware.checks(list(catalog.CAPABILITY_IDS), root, models)
    disk_row = next(row for row in enough['checks'] if row['id'] == 'disk')
    assert disk_row['ok'] is True
    assert enough['space']['totals']['deficitBytes'] == 0
    assert enough['space']['totals']['installPeakBytes'] == peak


def test_local_h3_api_hardware_space_plan_and_empty_selection(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'h3'))
    from fastapi.testclient import TestClient
    from opendirector.local_h3 import catalog
    from opendirector_api.main import create_app

    headers = {'x-opendirector-request': '1'}
    with TestClient(create_app(), headers=headers) as client:
        default = client.get('/api/local-h3/hardware')
        assert default.status_code == 200
        plan = default.json()['space']
        assert plan['capabilities'] == list(catalog.DEFAULT_CAPABILITIES)
        assert plan['volumes'] and plan['totals']['installPeakBytes'] > 0
        assert set(plan['runtime']) >= {'ready', 'state', 'cachedBytes', 'remainingDownloadBytes'}
        empty = client.get('/api/local-h3/hardware?capabilities=')
        assert empty.status_code == 200
        empty_plan = empty.json()['space']
        assert empty_plan['capabilities'] == []
        assert all(value == 0 for value in empty_plan['totals'].values())
        selected = client.get('/api/local-h3/hardware?capabilities=t2v,r2v')
        assert selected.status_code == 200
        assert selected.json()['space']['capabilities'] == ['t2v', 'r2v']
        invalid = client.get('/api/local-h3/hardware?capabilities=unknown')
        assert invalid.status_code == 422
        catalog_body = client.get('/api/local-h3/catalog').json()['models'][0]
        assert catalog_body['commonBytes'] == catalog.artifact_bytes(catalog.COMMON_ARTIFACTS)
        assert set(catalog_body['artifactBytes']) == {
            item.path for item in catalog.artifacts_for(catalog.CAPABILITY_IDS)}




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


def test_uninstall_keeps_partials_outside_selected_scope(tmp_path):
    from opendirector.local_h3 import catalog
    from opendirector.local_h3.installer import Installer

    installer = Installer(tmp_path)
    layout = installer.layout
    layout.ensure()
    frame = layout.models / catalog.FRAME_MODEL.path
    reference = layout.models / catalog.REFERENCE_MODEL.path
    runtime_package = layout.portable.parent / catalog.RUNTIME_ARTIFACTS[0].filename

    def write_partial(destination):
        destination.parent.mkdir(parents=True, exist_ok=True)
        part = destination.with_name(destination.name + '.part')
        part.write_bytes(b'partial')
        meta = part.with_name(part.name + '.json')
        meta.write_text('{}')
        return part, meta

    def clear_all():
        for destination in (frame, reference, runtime_package):
            installer._remove_partial(destination)

    layout.state.write_text(json.dumps({
        'capabilities': ['t2v', 'r2v'], 'enabledCapabilities': ['t2v', 'r2v']}))
    frame_part, frame_meta = write_partial(frame)
    reference_part, reference_meta = write_partial(reference)
    runtime_part, runtime_meta = write_partial(runtime_package)
    installer.uninstall(capabilities=['t2v'])
    assert not frame_part.exists() and not frame_meta.exists()
    assert reference_part.exists() and reference_meta.exists()
    assert runtime_part.exists() and runtime_meta.exists()
    clear_all()

    frame_part, frame_meta = write_partial(frame)
    reference_part, reference_meta = write_partial(reference)
    runtime_part, runtime_meta = write_partial(runtime_package)
    installer.uninstall(models=True)
    assert not frame_part.exists() and not frame_meta.exists()
    assert not reference_part.exists() and not reference_meta.exists()
    assert runtime_part.exists() and runtime_meta.exists()
    clear_all()

    frame_part, frame_meta = write_partial(frame)
    reference_part, reference_meta = write_partial(reference)
    runtime_part, runtime_meta = write_partial(runtime_package)
    installer.uninstall(framework=True)
    assert frame_part.exists() and frame_meta.exists()
    assert reference_part.exists() and reference_meta.exists()
    assert not runtime_part.exists() and not runtime_meta.exists()
    clear_all()

    frame_part, frame_meta = write_partial(frame)
    runtime_part, runtime_meta = write_partial(runtime_package)
    installer.uninstall()
    assert not frame_part.exists() and not frame_meta.exists()
    assert not runtime_part.exists() and not runtime_meta.exists()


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

        async def select(self, cancel=None):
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


def test_download_cancel_interrupts_pre_header_stall_without_server_release(tmp_path):
    data = b'x' * 4096
    digest = hashlib.sha256(data).hexdigest()
    accepted = threading.Event()
    released = threading.Event()

    class PreHeaderHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.headers.get('Range') == 'bytes=0-0':
                self.send_response(206)
                self.send_header('Content-Range', f'bytes 0-0/{len(data)}')
                self.send_header('Content-Length', '1')
                self.end_headers()
                self.wfile.write(data[:1])
                return
            accepted.set()
            released.wait(5)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), PreHeaderHandler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    destination = tmp_path / 'preheader.bin'
    cancel = threading.Event()
    outcome = {}

    def run_target():
        try:
            with httpx.Client(timeout=httpx.Timeout(120, connect=5)) as client:
                modelscope.download(client, f'http://127.0.0.1:{server.server_address[1]}/preheader',
                                    destination, size=len(data), sha256=digest, workers=1,
                                    chunk_bytes=len(data), cancel=cancel)
        except BaseException as error:
            outcome['error'] = error

    worker = threading.Thread(target=run_target, daemon=True)
    try:
        worker.start()
        assert accepted.wait(5)
        cancel.set()
        worker.join(2)
        assert not worker.is_alive(), 'pre-header stalled request did not wake on cancellation'
    finally:
        released.set()
        server.shutdown()
        worker.join(2)
    assert isinstance(outcome.get('error'), LocalH3Cancelled)
    assert not destination.exists()
    assert destination.with_name(destination.name + '.part').exists()


def test_install_preflight_verification_honors_cancel_on_resume(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import catalog
    from opendirector.local_h3.installer import Installer

    payload = b'cached-weight'
    item = catalog.Artifact('diffusion_models/cached.safetensors', len(payload),
                            hashlib.sha256(payload).hexdigest())
    installer = Installer(tmp_path / 'root')
    installer.layout.models = tmp_path / 'models'
    target = installer.layout.models / item.path
    target.parent.mkdir(parents=True)
    target.write_bytes(payload)
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 << 30)
    started = threading.Event()
    real_sha = modelscope.sha256_file

    def slow_sha(path, block=8 * 1024 ** 2, cancel=None):
        started.set()
        deadline = time.monotonic() + 5
        while not (cancel is not None and cancel.is_set()):
            if time.monotonic() > deadline:
                raise AssertionError('preflight verification ignored cancellation')
            time.sleep(0.01)
        return real_sha(path, block=block, cancel=cancel)

    monkeypatch.setattr(modelscope, 'sha256_file', slow_sha)
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda *args, **kwargs: (_ for _ in ()).throw(AssertionError('source reached')))
    cancel = threading.Event()
    outcome = {}

    def run_install():
        try:
            installer.install(accept_license=True, cancel=cancel)
        except BaseException as error:
            outcome['error'] = error

    worker = threading.Thread(target=run_install, daemon=True)
    worker.start()
    assert started.wait(5)
    cancel.set()
    worker.join(3)
    assert not worker.is_alive(), 'preflight verification blocked cancellation'
    assert isinstance(outcome.get('error'), LocalH3Cancelled)
    assert not (installer.layout.root / 'state.json').exists()


def test_source_selection_cancel_aborts_stalled_mirror_probe(tmp_path, monkeypatch):
    import asyncio

    from opendirector import local_download_sources as sources
    from opendirector.local_h3.installer import Installer

    (tmp_path / 'download-sources.toml').write_text(
        '[policy]\nmode="custom"\nprobe_timeout_ms=15000\n'
        '[sources.modelscope]\nmirrors=["https://stalled.test"]', encoding='utf-8')
    started = threading.Event()
    interrupted = threading.Event()

    async def probe(*args, **kwargs):
        started.set()
        try:
            await asyncio.sleep(5)
        except asyncio.CancelledError:
            interrupted.set()
            raise
        return 0.1

    monkeypatch.setattr(sources, 'endpoint_probe', probe)
    cancel = threading.Event()

    def trigger():
        assert started.wait(5)
        time.sleep(0.1)
        cancel.set()

    trigger_thread = threading.Thread(target=trigger, daemon=True)
    trigger_thread.start()
    route = sources.SourceRoute(tmp_path, 'modelscope', '/weight.bin')
    installer = Installer(tmp_path / 'h3')

    def transfer(endpoint):
        raise AssertionError('transfer must not start after cancellation')

    began = time.monotonic()
    with pytest.raises(LocalH3Cancelled):
        installer._from_source(route, transfer, cancel)
    elapsed = time.monotonic() - began
    trigger_thread.join(2)
    assert elapsed < 2
    assert interrupted.wait(1)


def test_windows_no_job_cleanup_requires_descendant_verification(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import installer as module, process_tree
    from opendirector.local_h3.installer import Installer

    monkeypatch.setattr(module, 'os', SimpleNamespace(name='nt', environ=os.environ))

    class Process:
        pid = 4242

        def poll(self):
            return 0

    process = Process()
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: {99})
    assert Installer._cleanup_confirmed(process) is False
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: set())
    assert Installer._cleanup_confirmed(process) is True
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: None)
    assert Installer._cleanup_confirmed(process) is False

    calls = []

    def taskkill(args, **kwargs):
        calls.append(args)
        return SimpleNamespace(returncode=1)

    monkeypatch.setattr(module.subprocess, 'run', taskkill)
    results = iter([{99}, {99}, None])
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: next(results))
    assert Installer._terminate_process(process) is False
    assert calls == [['taskkill', '/PID', '99', '/T', '/F']]

    installer = Installer(tmp_path / 'no-job')
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: None)
    assert installer._terminate_record(process) is False
    assert installer._cancel_cleanup_failed is True


def test_windows_no_job_termination_verifies_descendants_are_cleared(tmp_path, monkeypatch):
    from types import SimpleNamespace

    from opendirector.local_h3 import installer as module, process_tree
    from opendirector.local_h3.installer import Installer

    monkeypatch.setattr(module, 'os', SimpleNamespace(name='nt', environ=os.environ))

    class Process:
        pid = 4242

        def poll(self):
            return 0

    process = Process()
    calls = []

    def taskkill(args, **kwargs):
        calls.append(args)
        return SimpleNamespace(returncode=0)

    monkeypatch.setattr(module.subprocess, 'run', taskkill)
    results = iter([{99}, {99}, set()])
    monkeypatch.setattr(process_tree, 'descendant_processes', lambda pid: next(results))
    assert Installer._terminate_process(process) is True
    assert calls == [['taskkill', '/PID', '99', '/T', '/F']]


def test_verify_and_directory_size_honor_already_set_cancel(tmp_path, monkeypatch):
    from opendirector.local_h3 import catalog

    data = b'cached' * 1024
    digest = hashlib.sha256(data).hexdigest()
    complete = tmp_path / 'complete.bin'
    complete.write_bytes(data)
    cancel = threading.Event()
    cancel.set()
    hashed = []
    monkeypatch.setattr(modelscope, 'sha256_file',
                        lambda *args, **kwargs: hashed.append(args) or '')
    with pytest.raises(LocalH3Cancelled):
        modelscope.verify(complete, len(data), digest, cancel=cancel)
    assert hashed == []
    runtime = tmp_path / 'runtime' / f'portable-{catalog.COMFYUI_VERSION}'
    runtime.mkdir(parents=True)
    (runtime / 'marker.bin').write_bytes(b'x')
    with pytest.raises(LocalH3Cancelled):
        hardware.runtime_space(tmp_path, True, cancel=cancel)


def test_cancellable_clone_preserves_config_and_custom_mounts():
    requests = []

    def handler(request):
        requests.append(request)
        return httpx.Response(200, content=b'ok')

    client = httpx.Client(
        trust_env=False, auth=('user', 'pass'), params={'token': 'secret'},
        headers={'X-Test': '1'}, follow_redirects=True, max_redirects=9,
        timeout=httpx.Timeout(12, connect=3),
        mounts={'http://models.test': httpx.MockTransport(handler)},
    )
    clone = modelscope._cancellable_client(client)
    try:
        assert clone._trust_env is False
        assert clone._params['token'] == 'secret'
        assert clone.headers['X-Test'] == '1'
        assert clone.follow_redirects is True and clone.max_redirects == 9
        assert clone._auth is client._auth
        assert [pattern.pattern for pattern in clone._mounts] == [
            pattern.pattern for pattern in client._mounts]
        with clone.stream('GET', 'http://models.test/file') as response:
            assert response.read() == b'ok'
        request = requests[0]
        assert request.url.params['token'] == 'secret'
        assert request.headers['X-Test'] == '1'
        assert request.headers['Authorization'].startswith('Basic ')
    finally:
        clone.close()


def test_cancel_enabled_download_preserves_env_proxy_mounts_and_cancels_target_only(
        tmp_path, monkeypatch):
    data = b'proxy-data-' * 512
    digest = hashlib.sha256(data).hexdigest()
    stalled = threading.Event()
    release = threading.Event()
    seen = []

    class ProxyHandler(BaseHTTPRequestHandler):
        def do_GET(self):
            target = self.path.split('?', 1)[0].rstrip('/').rsplit('/', 1)[-1]
            rng = self.headers.get('Range')
            seen.append((target, rng))
            if target == 'a' and rng != 'bytes=0-0':
                stalled.set()
                release.wait(5)
                return
            if rng == 'bytes=0-0':
                self.send_response(206)
                self.send_header('Content-Range', f'bytes 0-0/{len(data)}')
                self.send_header('Content-Length', '1')
                self.end_headers()
                self.wfile.write(data[:1])
                return
            if rng is None:
                self.send_response(200)
                self.send_header('Content-Length', str(len(data)))
                self.end_headers()
                self.wfile.write(data)
                return
            self.send_response(206)
            self.send_header('Content-Range', f'bytes 0-{len(data) - 1}/{len(data)}')
            self.send_header('Content-Length', str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def log_message(self, *args):
            pass

    server = ThreadingHTTPServer(('127.0.0.1', 0), ProxyHandler)
    server.daemon_threads = True
    threading.Thread(target=server.serve_forever, daemon=True).start()
    proxy = f'http://127.0.0.1:{server.server_address[1]}'
    monkeypatch.setenv('HTTP_PROXY', proxy)
    monkeypatch.setenv('http_proxy', proxy)
    for name in ('NO_PROXY', 'no_proxy', 'HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy'):
        monkeypatch.delenv(name, raising=False)
    client = httpx.Client(trust_env=True, timeout=httpx.Timeout(120, connect=5))
    target_destination = tmp_path / 'target.bin'
    peer_destination = tmp_path / 'peer.bin'
    cancel = threading.Event()
    peer_cancel = threading.Event()
    target_error = {}
    peer_error = {}

    def run_target():
        try:
            modelscope.download(client, 'http://models.test/a', target_destination,
                                size=len(data), sha256=digest, workers=1,
                                chunk_bytes=len(data), cancel=cancel)
        except BaseException as error:
            target_error['error'] = error

    def run_peer():
        try:
            modelscope.download(client, 'http://models.test/b', peer_destination,
                                size=len(data), sha256=digest, workers=1,
                                chunk_bytes=len(data), cancel=peer_cancel)
        except BaseException as error:
            peer_error['error'] = error

    target_thread = threading.Thread(target=run_target, daemon=True)
    peer_thread = threading.Thread(target=run_peer, daemon=True)
    try:
        assert client._mounts
        target_thread.start()
        assert stalled.wait(5)
        peer_thread.start()
        peer_thread.join(3)
        assert not peer_thread.is_alive()
        assert 'error' not in peer_error
        assert peer_destination.read_bytes() == data
        assert target_thread.is_alive()
        cancel.set()
        target_thread.join(2)
        assert not target_thread.is_alive()
    finally:
        release.set()
        server.shutdown()
        target_thread.join(2)
        peer_thread.join(2)
        client.close()
    assert isinstance(target_error.get('error'), LocalH3Cancelled)
    assert not target_destination.exists()
    assert {name for name, _ in seen} >= {'a', 'b'}
    assert all(name in {'a', 'b'} for name, _ in seen)
