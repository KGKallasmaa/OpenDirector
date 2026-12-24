"""Exercise the installed deployment API with miniature weights and simulated GPU and real CPU ComfyUI."""
import hashlib
import json
import os
import sys
from tempfile import TemporaryDirectory
import socket
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from unittest.mock import patch

import httpx
import uvicorn
from fastapi.testclient import TestClient

from opendirector import local_hardware
from opendirector.local_h3 import catalog, moss
from opendirector.local_h3.moss_runtime import MossManager
from opendirector_api.main import create_app


def configure_download_sources(workspace: Path) -> Path:
    path = workspace / '.opendirector' / 'local-inference' / 'download-sources.toml'
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text('[policy]\nmode = "official-only"\n', encoding='utf-8')
    return path


def _part_diagnostics(directory: Path) -> dict:
    try:
        parts = [path for path in directory.glob('*.part') if path.is_file()]
    except OSError:
        return {}
    if not parts:
        return {}
    try:
        part = max(parts, key=lambda path: path.stat().st_mtime_ns)
    except OSError:
        return {}
    sidecar = part.with_name(part.name + '.json')
    meta = {}
    try:
        meta = json.loads(sidecar.read_text(encoding='utf-8'))
    except (OSError, ValueError):
        meta = {}
    completed = 0
    done = meta.get('done') if isinstance(meta, dict) else None
    if isinstance(done, list):
        for item in done:
            if (isinstance(item, list) and len(item) == 3
                    and all(type(value) is int for value in item) and item[2] >= item[1]):
                completed += item[2] - item[1] + 1
    size = meta.get('size') if isinstance(meta, dict) else None
    try:
        total = size if type(size) is int else part.stat().st_size
        mtime = part.stat().st_mtime
        if sidecar.exists():
            mtime = max(mtime, sidecar.stat().st_mtime)
    except OSError:
        total, mtime = size if type(size) is int else None, None
    return {'artifact': part.name.removesuffix('.part'), 'completed': completed,
            'total': total, 'sampledAt': round(mtime * 1000) if mtime is not None else None}


def _runtime_source(directory: Path) -> str:
    try:
        with (directory / 'runtime.log').open('rb') as stream:
            stream.seek(0, os.SEEK_END)
            size = stream.tell()
            stream.seek(max(0, size - 65536))
            text = stream.read().decode('utf-8', errors='replace')
    except OSError:
        return ''
    source = ''
    for line in text.splitlines():
        _, separator, host = line.rpartition(' · ')
        host = host.strip()
        if separator and host and all(char.isalnum() or char in '.:-' for char in host):
            source = host
    return source


def failure_diagnostics(installer) -> str:
    try:
        layout = installer.layout
        transfer = installer.transfer
        snapshot = (transfer.snapshot if transfer else None) or {}
        part = _part_diagnostics(layout.portable.parent)
        try:
            state = json.loads(layout.state.read_text(encoding='utf-8'))
        except (OSError, ValueError):
            state = {}
        if not isinstance(state, dict):
            state = {}
        source = (snapshot.get('sourceHost') or installer.source_host
                  or _runtime_source(layout.logs) or state.get('sourceHost') or '')
        artifact = snapshot.get('artifact') or part.get('artifact') or state.get('artifact') or ''
        completed = snapshot.get('completedBytes')
        if completed is None:
            completed = part.get('completed')
        if completed is None:
            completed = state.get('downloaded')
        total = snapshot.get('totalBytes')
        if total is None:
            total = part.get('total')
        if total is None:
            total = state.get('total')
        sampled = snapshot.get('sampledAt')
        if sampled is None:
            sampled = part.get('sampledAt')
        if sampled is None:
            sampled = state.get('sampledAt') or state.get('lastProgressAt')
        return (f'Download diagnostics: source={source} artifact={artifact} '
                f'completed={completed} total={total} lastProgressAt={sampled}')
    except Exception as error:
        return f'Download diagnostics unavailable: {type(error).__name__}'


def deploy(root: Path, desktop: Path):
    files = {item.path: item.path.encode() for item in moss.ARTIFACTS}
    artifacts = tuple(catalog.Artifact(name, len(data), hashlib.sha256(data).hexdigest())
                      for name, data in files.items())
    received = []

    class FixtureServer(BaseHTTPRequestHandler):
        def do_GET(self):
            if self.path == '/v1/models':
                self.send_response(200)
                self.send_header('Content-Type', 'application/json')
                self.end_headers()
                self.wfile.write(b'{"object":"list","data":[{"id":"smoke-chat","object":"model"}]}')
                return
            path = self.path.partition('/resolve/' + moss.REVISION + '/')[2]
            if self.path.startswith('/lvladikov/MOSS-SFT-Distill-4step-LoRA/resolve/') and self.path.endswith('/' + moss.LORA.filename):
                path = moss.LORA.path
            data = files.get(path)
            probe = self.headers.get('Range') == 'bytes=0-0'
            if not data or not probe and self.headers.get('Range') != f'bytes=0-{len(data)-1}':
                self.send_error(404)
                return
            size = len(data)
            if probe:
                data = data[:1]
            self.send_response(206)
            self.send_header('Content-Length', str(len(data)))
            self.send_header('Content-Range', f'bytes 0-{len(data)-1}/{size}')
            self.end_headers()
            if not probe:
                received.append(path)
            self.wfile.write(data)

    gpu = local_hardware.NvidiaGpu(uuid='GPU-smoke', name='NVIDIA', vram_mb=24576, driver='580.0')
    workspace = root / '工程 data'
    configure_download_sources(workspace)
    with ThreadingHTTPServer(('127.0.0.1', 0), FixtureServer) as server, patch.dict(
        os.environ, OPENDIRECTOR_DESKTOP_DATA=str(root), OPENDIRECTOR_ROOT=str(workspace),
        OPENDIRECTOR_DESKTOP_EXECUTABLE=str(desktop),
        OPENDIRECTOR_LOCAL_MOSS_ARGS='--cpu', HF_HOME=str(root / 'weights'),
        HF_ENDPOINT=f'http://127.0.0.1:{server.server_port}'
    ), patch.object(MossManager, 'check_cuda'), patch.object(local_hardware, 'nvidia_gpus', return_value=(gpu,)), patch.multiple(moss, ARTIFACTS=artifacts, LORA=artifacts[-1]):
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise(workspace, artifacts, received)
        finally:
            server.shutdown()
            thread.join()


def exercise(workspace, weights, received):
    url = '/api/local-models/recipes/' + moss.RECIPE_ID
    headers = {'X-OpenDirector-Request': '1'}
    app = create_app()
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        base = f'http://127.0.0.1:{listener.getsockname()[1]}'
        engine, _ = app.state.local_engines.resolve(moss.RECIPE_ID)
        installer = engine.manager.installer
        layout = installer.layout
        assert layout.root == workspace.resolve() / '.opendirector/local-inference/local-moss-sft'
        assert not layout.source.exists() and not layout.python.exists()
        server = uvicorn.Server(uvicorn.Config(app, log_level='warning'))
        thread = Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            subprocess.run(['node', Path(__file__).with_name('smoke-moss.mjs'), base,
                            os.environ['HF_ENDPOINT'] + '/v1'], check=True, timeout=960)
            record = httpx.get(base + url, headers=headers).raise_for_status().json()['deployment']
            supervisor = engine.manager.supervisor
            port = supervisor.running().port
            nodes = httpx.get(f'http://127.0.0.1:{port}/object_info', timeout=60).raise_for_status().json()
            for family in ('moss_image', 'minimax_h3'):
                assert any(family in node.get('python_module', '') for node in nodes.values()), family
            stopped = httpx.post(base + url + '/actions', headers=headers, timeout=60,
                                 json={'deploymentId': moss.RECIPE_ID, 'action': 'stop'}).raise_for_status()
            assert stopped.json()['deployment']['state'] == 'stopped'
            supervisor.require_stopped()
        except Exception:
            try:
                print(failure_diagnostics(installer))
            except Exception:
                print('Download diagnostics unavailable')
            try:
                print(engine.manager.supervisor.log_tail())
            except Exception:
                pass
            raise
        finally:
            server.should_exit = True
            thread.join(30)
        assert record['state'] == 'ready' and record['configId'] and record['accelerated'], record
        subprocess.run([layout.python, '-s', '-X', 'utf8', '-c', '''
import ctypes, sys, torch, torchvision, torchaudio
from pathlib import Path
for dll in ('msvcp140.dll', 'msvcp140_atomic_wait.dll', 'vcruntime140_threads.dll'):
    name = ctypes.create_unicode_buffer(32768)
    handle = ctypes.c_void_p(ctypes.WinDLL(dll)._handle)
    assert ctypes.windll.kernel32.GetModuleFileNameW(handle, name, len(name))
    assert Path(name.value).samefile(Path(sys.executable).with_name(dll)), name.value
    print('App-local runtime:', dll)
print(sys.version, torch.__version__, torch.version.cuda)
assert sys.version_info[:2] == (3, 13) and torch.version.cuda == '13.0'
'''], check=True)
        assert sorted(received) == sorted(item.path for item in weights), received
        assert all((layout.models / item.path).read_bytes() == item.path.encode() for item in weights)
        print('MOSS fresh deployment reached ready with installed packages and verified fixture weights')

    with TestClient(create_app(), headers=headers) as client:
        command = {'action': 'start', 'deploymentId': moss.RECIPE_ID, 'accelerated': True}
        restarted = client.post(url + '/actions', json=command).raise_for_status().json()['deployment']
        assert restarted['state'] == 'ready' and restarted['configId'] == record['configId'], restarted
        assert len(received) == len(weights)
        stopped = client.post(url + '/actions', json={'deploymentId': moss.RECIPE_ID, 'action': 'stop'}).raise_for_status()
        assert stopped.json()['deployment']['state'] == 'stopped'
        supervisor.require_stopped()
        print('MOSS restart retained the connection and reused weights')


def main(desktop: Path) -> None:
    with TemporaryDirectory(ignore_cleanup_errors=True) as directory:
        deploy(Path(directory), desktop)


if __name__ == '__main__':
    sys.stdout.reconfigure(encoding='utf-8')
    main(Path(sys.argv[1]).resolve(strict=True))
