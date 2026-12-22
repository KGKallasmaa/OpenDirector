import subprocess
import sys
from pathlib import Path
from tempfile import TemporaryDirectory

from opendirector.local_h3.moss_runtime import MossInstaller


with TemporaryDirectory() as directory:
    root = Path(directory)
    fresh = MossInstaller(root / 'fresh')
    fresh.ensure_venv()
    subprocess.run([fresh.layout.python, '-I', '-m', 'pip', '--version'], check=True)

    retry = MossInstaller(root / 'retry')
    subprocess.run([sys.executable, '-I', '-m', 'venv', '--without-pip', retry.layout.venv], check=True)
    pip = [retry.layout.python, '-I', '-m', 'pip', '--version']
    if subprocess.run(pip, capture_output=True).returncode == 0:
        raise RuntimeError('Expected an incomplete environment without pip')
    marker = retry.layout.venv / 'preserve.txt'
    marker.write_text('keep', encoding='utf-8')
    retry.ensure_venv()
    subprocess.run(pip, check=True)
    if marker.read_text(encoding='utf-8') != 'keep':
        raise RuntimeError('Repair discarded existing environment files')
