import hashlib
import os
import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from opendirector.local_h3.errors import LocalH3Error
from opendirector.local_h3.moss_runtime import MossInstaller

sys.path.insert(0, str(Path(__file__).resolve().parent))
from smoke_moss import deploy
from smoke_packages import serve_packages


def recover(root: Path, index: str, dependency: Path):
    retry = MossInstaller(root)
    retry._package_index = lambda name: index
    output = []
    retry.on_output = output.append
    layout = retry.layout
    layout.source.mkdir(parents=True)
    (layout.source / 'requirements.txt').write_text('smoke_dependency==1.0\n', encoding='utf-8')
    subprocess.run([sys.executable, '-I', '-m', 'venv', '--without-pip', layout.venv], check=True)
    pip = [layout.python, '-I', '-X', 'utf8', '-m', 'pip', '--version']
    if subprocess.run(pip, capture_output=True).returncode == 0:
        raise RuntimeError('Expected an incomplete environment without pip')
    marker = layout.venv / 'preserve.txt'
    marker.write_text('keep', encoding='utf-8')
    blocked = dict.fromkeys(('TMPDIR', 'TEMP', 'TMP'), str(marker))
    os.environ.update(blocked)
    original = dependency.read_bytes()
    dependency.write_bytes(original[:100])
    try:
        retry.ensure_env()
    except LocalH3Error as error:
        if error.code != 'local_h3_python' or retry.env_ready() or not any(
                hashlib.sha256(original).hexdigest() in line for line in output):
            print('\n'.join(output))
            raise
        print('Rejected truncated dependency before marking the environment ready')
    else:
        raise RuntimeError('A truncated dependency passed installation')
    subprocess.run(pip, check=True)
    subprocess.run([layout.python, '-I', '-c', 'import torch, torchaudio, torchvision'], check=True)

    subprocess.run([layout.python, '-I', '-c', """
import pip
from pathlib import Path
Path(pip.__file__).with_name('__main__.py').unlink()
"""], check=True)
    subprocess.run([layout.python, '-I', '-c', 'import pip'], check=True)
    assert subprocess.run(pip, capture_output=True).returncode != 0
    dependency.write_bytes(original)
    retry.on_output = print
    retry.ensure_env()
    subprocess.run(pip, check=True)
    retry._run([layout.python, '-I', '-c', """
import sys, tempfile
from pathlib import Path
import smoke_dependency
assert smoke_dependency.VALUE == 'installed'
with tempfile.TemporaryDirectory() as tmp:
    assert Path(tmp).parent.samefile(sys.argv[1])
""", root / 'runtime' / 'tmp'])
    if not retry.env_ready() or marker.read_text(encoding='utf-8') != 'keep':
        raise RuntimeError('Repair did not preserve and complete the environment')
    if not blocked.items() <= os.environ.items():
        raise RuntimeError('App changed the parent temporary directory')


sys.stdout.reconfigure(encoding='utf-8')
with TemporaryDirectory() as directory:
    root = Path(directory)
    os.environ.update(PIP_CONFIG_FILE=os.devnull, PIP_CACHE_DIR=str(root / 'pip-cache'),
                      UV_CACHE_DIR=str(root / 'uv-cache'), NO_PROXY='127.0.0.1,localhost')
    for key in ('PIP_EXTRA_INDEX_URL', 'PIP_FIND_LINKS', 'PIP_NO_INDEX'):
        os.environ.pop(key, None)
    with serve_packages(root / 'index') as index:
        deploy(root / 'fresh', index)
        recover(root / '恢复 retry', index, next((root / 'index/smoke-dependency').glob('*.whl')))
