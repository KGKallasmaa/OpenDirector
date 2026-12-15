import asyncio
import hashlib
import importlib.metadata
import json
from pathlib import Path
import sys
import tomllib
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from opendirector.domain.providers.local_models import load_catalog
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure import local_inference, local_model_worker
from opendirector.infrastructure.cuda_inference import CATALOG, CUDA_PROJECT


pytestmark = pytest.mark.cpu


def test_runtime_lock_matches_manifest_and_pins_upstream_omni_with_matching_metal_artifacts():
    spec = load_catalog()['runtime']
    project = local_inference.RUNTIME_PROJECT
    for filename, field in [('pyproject.toml', 'projectSha256'), ('uv.lock', 'lockSha256')]:
        assert hashlib.sha256((project / filename).read_bytes()).hexdigest() == spec[field]
    lock = tomllib.loads((project / 'uv.lock').read_text())
    packages = {item['name']: item for item in lock['package']}
    for name, version in spec['versions'].items():
        assert packages[name]['version'] == version
    assert packages['vllm-omni']['source']['url'] == (
        'https://github.com/vllm-project/vllm-omni/archive/'
        'bd7b9d822abb74bca2c407d983368967762521e7.zip')
    assert packages['torch']['version'] == '2.16.0.dev20261130'
    assert packages['mlx']['version'] == '0.32.5'
    for name in ['torch', 'torchvision', 'torchaudio']:
        assert packages[name]['source']['url'].startswith('https://download-r2.pytorch.org/whl/nightly/cpu/')
        assert packages[name]['wheels'][0]['hash'].startswith('sha256:')
    assert all('git' not in item['source'] for item in lock['package'])
    for item in lock['package']:
        if item['source'].get('virtual') is not None:
            continue
        assert any(artifact.get('hash', '').startswith('sha256:')
                   for artifact in ([item['sdist']] if item.get('sdist') else []) + item.get('wheels', [])), item['name']


def backend_at(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    backend = local_inference.LocalInferenceBackend(tmp_path)
    monkeypatch.setattr(backend, 'device', lambda: {'supported': True})
    monkeypatch.setattr(backend, 'disk_space', lambda: {
        'runtimeFreeBytes': 20 * local_inference.GIB, 'weightsFreeBytes': 20 * local_inference.GIB})
    return backend


def test_existing_manifest_does_not_skip_frozen_sync_and_repairs_drift(tmp_path, monkeypatch):
    backend = backend_at(tmp_path, monkeypatch)
    spec = load_catalog()['runtime']
    backend.runtime.mkdir()
    (backend.runtime / 'bin').mkdir()
    (backend.runtime / 'bin/python').touch()
    marker = backend.runtime / 'manifest.json'
    marker.write_text(json.dumps(spec))
    commands = []

    async def run(arguments, **options):
        commands.append((list(map(str, arguments)), options))

    monkeypatch.setattr(backend, '_run', run)
    asyncio.run(backend.prepare(spec))
    command, options = commands[0]
    assert command[1:6] == ['-I', '-B', '-m', 'uv', 'sync']
    assert '--frozen' in command and '--no-managed-python' in command
    assert options['env']['UV_PROJECT_ENVIRONMENT'] == str(backend.runtime)
    assert options['env']['UV_PYTHON_DOWNLOADS'] == 'never'
    assert options['env']['UV_CACHE_DIR'] == str(tmp_path / 'cache/uv')
    assert commands[-1][0][0] == str(backend.runtime / 'bin/python')
    assert json.loads(marker.read_text()) == spec


def test_corrupt_lock_is_rejected_before_any_installer_runs(tmp_path, monkeypatch):
    backend = backend_at(tmp_path / 'root', monkeypatch)
    project = tmp_path / 'tampered-project'
    project.mkdir()
    (project / 'pyproject.toml').write_bytes((local_inference.RUNTIME_PROJECT / 'pyproject.toml').read_bytes())
    (project / 'uv.lock').write_text('tampered')
    monkeypatch.setattr(local_inference, 'RUNTIME_PROJECT', project)

    async def forbidden(*_, **__):
        pytest.fail('Installer ran with a corrupt lock')

    monkeypatch.setattr(backend, '_run', forbidden)
    with pytest.raises(ProjectError) as failure:
        asyncio.run(backend.prepare(load_catalog()['runtime']))
    assert failure.value.code == 'local_model_runtime'


def test_failed_sync_never_writes_a_ready_manifest(tmp_path, monkeypatch):
    backend = backend_at(tmp_path, monkeypatch)

    async def failed(*_, **__):
        backend.runtime.mkdir()
        raise RuntimeError('Package artifact unavailable')

    monkeypatch.setattr(backend, '_run', failed)
    with pytest.raises(RuntimeError, match='artifact unavailable'):
        asyncio.run(backend.prepare(load_catalog()['runtime']))
    assert not (backend.runtime / 'manifest.json').exists()


@pytest.mark.parametrize('package,built', [
    ('torch', '2.14.0'), ('torch', '2.16.0.dev20261130'),
    ('mlx', '0.32.4'), ('mlx', '0.32.5'),
])
def test_native_metal_abi_is_checked_before_readiness(tmp_path, monkeypatch, package, built):

    expected = {'torch': '2.16.0.dev20261130', 'mlx': '0.32.5'}
    paths = {'vllm_metal/pytorch_backend/_mps_ops.torch-version': 'torch',
             'vllm_metal/metal/_paged_ops.mlx-version': 'mlx'}
    for name, required in expected.items():
        (tmp_path / name).write_text((built if name == package else required) + '\n')
    monkeypatch.setattr(importlib.metadata, 'version', expected.__getitem__)
    class Metadata:
        def locate_file(self, name):
            return tmp_path / paths[name]
    monkeypatch.setattr(importlib.metadata, 'distribution', lambda _: Metadata())
    if built == expected[package]:
        local_model_worker.verify_runtime(expected)
    else:
        with pytest.raises(RuntimeError, match='native (MPS|MLX) extension'):
            local_model_worker.verify_runtime(expected)


def test_cuda_lock_matches_packaged_manifest() -> None:
    spec = CATALOG['runtime']
    for filename, field in [('pyproject.toml', 'projectSha256'), ('uv.lock', 'lockSha256')]:
        assert hashlib.sha256((CUDA_PROJECT / filename).read_bytes()).hexdigest() == spec[field]
    lock = tomllib.loads((CUDA_PROJECT / 'uv.lock').read_text())
    versions = {item['name']: item['version'] for item in lock['package']}
    assert 'vllm-metal' not in versions
    assert {'vllm', 'vllm-omni', 'torch', 'huggingface-hub'} <= spec['versions'].keys()
    for package, required in spec['versions'].items():
        assert versions[package] == required


def test_cuda_verification_rejects_unusable_driver(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(importlib.metadata, 'version', lambda name: '1')
    monkeypatch.setitem(sys.modules, 'torch', SimpleNamespace(cuda=SimpleNamespace(is_available=lambda: False)))
    with pytest.raises(RuntimeError, match='CUDA'):
        local_model_worker.verify_runtime({'vllm': '1', 'torch': '1'})


@pytest.mark.parametrize(('recipe_id', 'override', 'seconds'), [
    ('breeze-tts-2-cuda', None, 1800),
    ('breeze-tts-2-cuda', 5, 5),
    ('breeze-tts-2', None, 600),
    ('moss-image-sft-cuda-4step', None, 600),
])
def test_cold_breeze_cuda_warmup_budget(
    monkeypatch: pytest.MonkeyPatch, recipe_id: str, override: int | None, seconds: int,
) -> None:
    recipe = next(x for x in CATALOG['models'] + load_catalog()['models'] if x['id'] == recipe_id)
    deadline = Mock(wraps=asyncio.timeout)
    monkeypatch.setattr(asyncio, 'timeout', deadline)
    options = {} if override is None else {'timeout': override}
    with pytest.raises(ProjectError):
        asyncio.run(local_inference.LocalInferenceBackend.ready(None, SimpleNamespace(alive=False), recipe, **options))
    deadline.assert_called_once_with(seconds)
