"""Loopback package index for the installed Windows deployment smoke."""

import ensurepip
import hashlib
import shutil
from contextlib import contextmanager
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from threading import Thread
from zipfile import ZipFile

from opendirector.local_h3.installer import TORCH_VERSION, TORCHAUDIO_VERSION, TORCHVISION_VERSION


def wheel(root: Path, name: str, version: str, module: str):
    directory = root / name.replace('_', '-')
    directory.mkdir(parents=True)
    package = f'{name}-{version}'
    path = directory / f'{package}-py3-none-any.whl'
    info = package + '.dist-info'
    with ZipFile(path, 'w') as archive:
        archive.writestr(f'{name}.py', module)
        archive.writestr(f'{info}/METADATA', f'Metadata-Version: 2.1\nName: {name}\nVersion: {version}\n')
        archive.writestr(f'{info}/WHEEL', 'Wheel-Version: 1.0\nRoot-Is-Purelib: true\nTag: py3-none-any\n')
        archive.writestr(f'{info}/RECORD', ''.join(f'{file},,\n' for file in [*archive.namelist(), f'{info}/RECORD']))
    digest = hashlib.sha256(path.read_bytes()).hexdigest()
    (directory / 'index.html').write_text(
        f'<!doctype html><a href="{path.name}#sha256={digest}">{path.name}</a>', encoding='utf-8')


@contextmanager
def serve_packages(root: Path):
    bundled = next(Path(ensurepip.__file__).with_name('_bundled').glob('pip-*.whl'))
    (root / 'pip').mkdir(parents=True)
    shutil.copyfile(bundled, root / 'pip' / bundled.name)
    wheel(root, 'torch', TORCH_VERSION, 'class cuda:\n    @staticmethod\n    def is_available(): return True\n')
    wheel(root, 'torchvision', TORCHVISION_VERSION, '')
    wheel(root, 'torchaudio', TORCHAUDIO_VERSION, '')
    wheel(root, 'smoke_dependency', '1.0', "VALUE = 'installed'\n")
    handler = partial(SimpleHTTPRequestHandler, directory=str(root))
    with ThreadingHTTPServer(('127.0.0.1', 0), handler) as server:
        thread = Thread(target=server.serve_forever, daemon=True)
        thread.start()
        try:
            yield f'http://127.0.0.1:{server.server_port}'
        finally:
            server.shutdown()
            thread.join()
