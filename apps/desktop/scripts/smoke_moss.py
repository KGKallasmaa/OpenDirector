"""Exercise the installed deployment API with miniature weights and simulated GPU and ComfyUI."""
import hashlib
import os
import shutil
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
from opendirector_api.main import create_app


def deploy(root: Path, index: str):
    files = {item.path: item.path.encode() for item in moss.ARTIFACTS}
    artifacts = tuple(catalog.Artifact(name, len(data), hashlib.sha256(data).hexdigest())
                      for name, data in files.items())
    received = []

    class Weights(BaseHTTPRequestHandler):
        def do_GET(self):
            path = self.path.partition('/resolve/' + moss.REVISION + '/')[2]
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
    with ThreadingHTTPServer(('127.0.0.1', 0), Weights) as server, patch.dict(
        os.environ, OPENDIRECTOR_DESKTOP_DATA=str(root), OPENDIRECTOR_ROOT=str(workspace),
        HF_HOME=str(root / 'weights'), HF_ENDPOINT=f'http://127.0.0.1:{server.server_port}'
    ), patch.object(local_hardware, 'nvidia_gpus', return_value=(gpu,)), patch.object(moss, 'ARTIFACTS', artifacts):
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            exercise(workspace, index, artifacts[:-1], received)
        finally:
            server.shutdown()
            thread.join()


def exercise(workspace, index, weights, received):
    url = '/api/local-models/recipes/' + moss.RECIPE_ID
    headers = {'X-OpenDirector-Request': '1'}
    app = create_app()
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        listener.listen()
        base = f'http://127.0.0.1:{listener.getsockname()[1]}'
        engine, _ = app.state.local_engines.resolve(moss.RECIPE_ID)
        installer = engine.manager.installer
        installer._package_index = lambda name: index
        layout = installer.layout
        assert layout.root == workspace.resolve() / '.opendirector/local-inference/local-moss-sft'
        layout.source.mkdir(parents=True)
        shutil.copyfile(Path(__file__).with_name('smoke_comfy.py'), layout.source / 'main.py')
        (layout.source / 'comfyui_version.py').write_text(f'__version__ = "{catalog.COMFYUI_VERSION}"')
        (layout.source / 'requirements.txt').write_text('smoke_dependency==1.0\n')
        server = uvicorn.Server(uvicorn.Config(app, log_level='warning'))
        thread = Thread(target=server.run, kwargs={'sockets': [listener]}, daemon=True)
        thread.start()
        try:
            subprocess.run(['node', Path(__file__).with_name('smoke-moss.mjs'), base], check=True, timeout=300)
            record = httpx.get(base + url, headers=headers).raise_for_status().json()['deployment']
        finally:
            server.should_exit = True
            thread.join(30)
        assert record['state'] == 'ready' and record['configId'], record
        subprocess.run([layout.python, '-I', '-X', 'utf8', '-m', 'pip', '--version'], check=True)
        assert sorted(received) == sorted(item.path for item in weights), received
        assert all((layout.models / item.path).read_bytes() == item.path.encode() for item in weights)
        print('MOSS fresh deployment reached ready with installed packages and verified fixture weights')

    with TestClient(create_app(), headers=headers) as client:
        command = {'action': 'start', 'deploymentId': moss.RECIPE_ID, 'accelerated': False}
        restarted = client.post(url + '/actions', json=command).raise_for_status().json()['deployment']
        assert restarted['state'] == 'ready' and restarted['configId'] == record['configId'], restarted
        assert len(received) == len(weights)
        stopped = client.post(url + '/actions', json={'deploymentId': moss.RECIPE_ID, 'action': 'stop'}).raise_for_status()
        assert stopped.json()['deployment']['state'] == 'stopped'
        print('MOSS restart retained the connection and reused weights')
