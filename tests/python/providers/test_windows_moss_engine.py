import asyncio
from concurrent.futures import ThreadPoolExecutor
import errno
import hashlib
import json
import sys
import threading
import time
import zipfile
from pathlib import Path
from types import SimpleNamespace

import httpx
import pytest

from opendirector import local_download_sources, local_hardware
from opendirector.application.providers.local_engines import ComfyEngine, LocalAction, LocalEngines, MossEngine
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.local_catalog import model_library
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.local_h3 import catalog, moss
from opendirector.local_h3.errors import LocalH3Error
from opendirector.local_h3.manager import LocalH3Manager
from opendirector.local_h3.moss_runtime import MossInstaller, MossManager
from opendirector.local_h3.supervisor import Running


pytestmark = pytest.mark.cpu


def gpu(mb, uuid='GPU-A', driver='580.0'):
    return local_hardware.NvidiaGpu(uuid=uuid, name='NVIDIA', driver=driver, vram_mb=mb)


@pytest.fixture(autouse=True)
def mock_gpu(monkeypatch, tmp_path):
    monkeypatch.delenv('HF_ENDPOINT', raising=False)
    monkeypatch.setenv('LOCALAPPDATA', str(tmp_path / 'appdata'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    (tmp_path / 'download-sources.toml').write_text('[policy]\nmode="official-only"', encoding='utf-8')
    monkeypatch.delenv('CUDA_VISIBLE_DEVICES', raising=False)
    monkeypatch.setenv('HF_HOME', str(tmp_path / 'hf'))
    monkeypatch.delenv('HF_HUB_CACHE', raising=False)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (gpu(24576),))


def engine_for(tmp_path):
    host = SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'},
                           configs=ModelConfigs(tmp_path), busy=lambda _: False)
    return MossEngine(MossManager(tmp_path / 'moss'), host)


@pytest.mark.parametrize('active', ['image', 'video'])
def test_only_active_comfy_runtime_is_busy(tmp_path, active):
    configs = SimpleNamespace(list=lambda: [
        {'id': kind, 'kind': kind, 'protocol': 'comfyui'} for kind in ('video', 'image')
    ])
    host = SimpleNamespace(device={}, configs=configs, busy=lambda key: key == active)
    video = ComfyEngine(LocalH3Manager(), host)
    image = MossEngine(MossManager(tmp_path / 'moss'), host)
    busy, idle = (image, video) if active == 'image' else (video, image)
    idle.check_idle()
    with pytest.raises(ProjectError) as blocked:
        busy.check_idle()
    assert blocked.value.code == 'local_model_busy'


def test_windows_nvidia_gate_precedes_install(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    for system, arch in [('Linux', 'x86_64'), ('Darwin', 'arm64'), ('Windows', 'ARM64')]:
        engine.device.update(platform=system, arch=arch)
        assert engine.recipes() == []
    engine.device.update(platform='Windows', arch='AMD64')
    recipe, = engine.recipes()
    assert recipe.acceleration == 'available'
    monkeypatch.setattr(MossInstaller, 'platform_ok', False)
    with pytest.raises(ProjectError) as stale:
        engine.manager.client()
    assert stale.value.code == 'local_moss_cuda'
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: ())
    with pytest.raises(ProjectError) as rejected:
        asyncio.run(engine.execute(recipe, LocalAction(action='deploy')))
    assert rejected.value.code == 'local_moss_cuda'
    assert not engine.manager.root.exists()


@pytest.mark.parametrize(('mb', 'profile'), [
    (6144, 'int8-lowvram'), (8192, 'int8-lowvram'), (10236, 'int8'),
    (12288, 'int8'), (16376, 'bf16'), (24576, 'bf16'),
])
def test_moss_recipe_probes_once_and_accounts_for_variant(tmp_path, monkeypatch, mb, profile):
    probes = []
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: probes.append(1) or (gpu(mb),))
    engine = engine_for(tmp_path)
    for _ in range(3):
        recipe = model_library(engine.recipes())[0]['recipes'][0]
        assert recipe['memoryProfile'] == profile
        assert recipe['downloadBytes'] == (18_352_401_916 if profile == 'bf16' else 13_601_445_066)
        assert recipe['adapterBytes'] == moss.LORA.size
    assert len(probes) == 1


def test_moss_device_visibility_and_driver_filter(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (
        gpu(6144), gpu(24576, 'GPU-B', '570.2'), gpu(12288, 'GPU-C'),
    ))
    assert installer.check_device().uuid == 'GPU-C'
    monkeypatch.setenv('CUDA_VISIBLE_DEVICES', 'GPU-A')
    assert installer.check_device().uuid == 'GPU-A'
    monkeypatch.setenv('CUDA_VISIBLE_DEVICES', '-1')
    with pytest.raises(ProjectError):
        installer.check_device()


@pytest.mark.parametrize(('mb', 'profile', 'mirror_available'), [
    (6144, 'int8-lowvram', False), (12288, 'int8', True), (24576, 'bf16', True),
])
def test_moss_lifecycle_with_range_download_and_persisted_modes(tmp_path, monkeypatch, mb, profile, mirror_available):
    (tmp_path / 'download-sources.toml').unlink()
    monkeypatch.delenv('HF_HUB_OFFLINE', raising=False)

    async def probe(client, url, size, timeout):
        if url.startswith('https://hf-mirror.com/'):
            return 500 if mirror_available else None
        if url.startswith('https://modelscope.cn/'):
            return 100 if mirror_available else 300
        if url.startswith('https://huggingface.co/'):
            return 200
        return None

    monkeypatch.setattr(local_download_sources, 'artifact_probe', probe)
    engine = engine_for(tmp_path)
    engines = LocalEngines(engine)
    manager = engine.manager
    installer = manager.installer
    supervisor = manager.supervisor
    content = b'weight'
    digest = hashlib.sha256(content).hexdigest()
    files = tuple(catalog.Artifact(item.path, len(content), digest) for item in moss.ARTIFACTS)
    monkeypatch.setattr(moss, 'LORA', files[-1])
    monkeypatch.setattr(moss, 'ARTIFACTS', files)
    monkeypatch.setattr(moss, 'INT8', catalog.Artifact(moss.INT8.path, len(content), digest))
    files = moss.MemoryProfile(profile).artifacts
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (gpu(4096), gpu(mb, 'GPU-B')))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 ** 3)

    def source():
        installer.layout.source.mkdir(parents=True, exist_ok=True)
        (installer.layout.source / 'main.py').touch()
        (installer.layout.source / 'comfyui_version.py').write_text(f'__version__ = "{catalog.COMFYUI_VERSION}"')
        return catalog.COMFYUI_VERSION

    monkeypatch.setattr(installer, 'ensure_source', source)
    monkeypatch.setattr(installer, 'ensure_env', lambda: None)
    monkeypatch.setattr(installer, 'env_ready', lambda: True)
    monkeypatch.setattr(installer, '_run', lambda _: None)
    process = []

    def launch(*, cuda_uuid, vram_args):
        assert cuda_uuid == 'GPU-B'
        assert vram_args == (('--disable-dynamic-vram', '--lowvram', '--disable-smart-memory')
                             if profile == 'int8-lowvram' else ())
        process.append(Running(11, 18288, 0))
        return process[0]

    monkeypatch.setattr(supervisor, 'running', lambda: next(iter(process), None))
    monkeypatch.setattr(supervisor, 'start', launch)
    monkeypatch.setattr(supervisor, 'stop', lambda: bool(process and process.pop()))
    monkeypatch.setattr(supervisor, 'require_stopped', lambda: None)
    requests = []
    chosen_host = 'hf-mirror.com' if mirror_available else 'modelscope.cn'

    def fetch(request):
        assert request.url.host == chosen_host
        if request.headers['range'] == 'bytes=0-0':
            return httpx.Response(206, headers={'content-range': 'bytes 0-0/6'}, content=content[:1])
        progress = engine.progress()
        assert progress['phase'] == 'downloading_weights'
        if any(request.url.path.endswith(path.rsplit('/', 1)[-1])
               for path in moss.source_paths(moss.LORA).values()):
            assert (progress['completedBytes'], progress['totalBytes']) == (0, 6)
        else:
            assert progress['totalBytes'] == 6 * (len(files) - 1)
            assert progress['completedBytes'] == 6 * len(requests)
        requests.append(request.url.path)
        assert request.headers['range'] == 'bytes=0-5'
        return httpx.Response(206, content=content)

    def command(action, **kwargs):
        return asyncio.run(engines.execute(moss.RECIPE_ID, LocalAction(
            action=action, deployment_id=None if action == 'deploy' else moss.RECIPE_ID, **kwargs
        )))['deployment']

    with httpx.Client(transport=httpx.MockTransport(fetch)) as client:
        installer._client = client
        command('deploy', accelerated=False)
        engine.worker.join(5)
        assert not engine.installing
        record = asyncio.run(engines.deployment(moss.RECIPE_ID))
        assert record['state'] == 'ready'
        logs = asyncio.run(engines.logs(moss.RECIPE_ID, '', (), ''))
        assert [part['phase'] for part in logs['parts']] == ['environment', 'download', 'start', 'service']
        assert any(files[0].path in text for _, text in logs['parts'][1]['rows'])
        assert engine.cached_weight().inUse
        with pytest.raises(ProjectError) as busy:
            asyncio.run(engine.remove_cached_weight())
        assert busy.value.code == 'local_weights_busy'
        assert record['accelerated'] is False
        assert len(requests) == len(files) - 1
        config, = engine.connections()
        extra = [] if profile == 'bf16' else [profile]
        assert config['localCapabilities'] == ['t2i', *extra]
        assert any(path.endswith(files[0].path) for path in requests)
        assert manager.memory_profile == profile
        with monkeypatch.context() as patch:
            patch.setattr(local_hardware, 'nvidia_gpus', lambda: ())
            assert MossManager(manager.root).memory_profile == profile
        assert engines.job_metadata(config) == {'localEngine': 'comfyui', 'localRecipeId': moss.RECIPE_ID}
        assert command('stop')['state'] == 'stopped'
        assert not MossManager(manager.root).accelerated
        assert command('start', accelerated=True)['state'] == 'ready'
        assert 'moss_sft_4step_rank_64_lora' in requests[-1]
        assert MossManager(manager.root).accelerated
        updated, = engine.connections()
        assert updated['id'] == config['id']
        assert updated['localCapabilities'] == ['t2i', 'accelerated', *extra]
        assert command('remove') is None
        assert not engine.connections()
        assert all((manager.layout.models / item.path).exists() for item in files)
        monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 1024 ** 3)
        command('deploy')
        engine.worker.join(5)
        assert asyncio.run(engines.deployment(moss.RECIPE_ID))['state'] == 'ready'
        assert len(requests) == len(files)
        assert command('remove') is None
        assert not engine.cached_weight().inUse
        asyncio.run(engine.remove_cached_weight())
        assert engine.cached_weight() is None
        assert not any((manager.layout.models / item.path).exists() for item in files)


@pytest.mark.parametrize(('step', 'state'), [('source', 'preparing'), ('weights', 'downloading'), ('installed', 'starting')])
def test_moss_deployment_progress(tmp_path, step, state):
    engine = engine_for(tmp_path)
    engine.worker = SimpleNamespace(is_alive=lambda: True)
    engine.progress = lambda: {'step': step, 'downloaded': 12, 'total': 24}
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == state
    if step == 'weights':
        assert record['progress']['completedBytes'] == 12
        assert record['progress']['totalBytes'] == 24


def test_portable_transfer_reports_current_file_and_resets_on_retry(tmp_path, monkeypatch):
    from opendirector.local_h3 import installer as module

    engine = engine_for(tmp_path)
    engine.worker = SimpleNamespace(is_alive=lambda: True)
    installer = engine.manager.installer
    attempts = []

    def transfer(client, url, target, *, size, sha256, progress):
        progress(0, size)
        progress(100, size)
        current = asyncio.run(engine.deployment(moss.RECIPE_ID))['progress']
        assert current['artifact'] == module.PORTABLE.filename
        assert current['completedBytes'] == 100 and current['totalBytes'] == size
        assert current['phase'] == 'downloading_package' and 'secret' not in str(current)
        attempts.append(current['sourceHost'])
        if len(attempts) == 1:
            raise LocalH3Error('local_h3_download', path=target.name)

    monkeypatch.setattr(module.modelscope, 'download', transfer)
    with pytest.raises(LocalH3Error):
        installer._package(None, 'https://secret@mirror.test/', module.PORTABLE, tmp_path)
    assert installer.transfer is None
    installer._package(None, 'https://official.test/', module.PORTABLE, tmp_path)
    assert attempts == ['mirror.test', 'official.test']
    assert installer.transfer is None


def test_moss_space_error_identifies_weight_volume_and_missing_bytes(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    models = installer.layout.models
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=2 if path == models else 1)))
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda path: 100 if path == models else 50 << 30)
    cached = catalog.Artifact('cached', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args: [cached, moss.VAE])
    models.mkdir(parents=True)
    (models / cached.path).write_bytes(b'data')
    plan = installer.space_plan([cached, moss.VAE])
    runtime_download = sum(item.size for item in catalog.RUNTIME_ARTIFACTS)
    assert plan['runtime']['state'] == 'missing'
    assert plan['runtime']['remainingDownloadBytes'] == runtime_download
    runtime_volume, weight_volume = plan['volumes']
    assert runtime_volume['newDownloadBytes'] == runtime_download
    assert runtime_volume['installPeakBytes'] == catalog.EXTRA_BYTES
    assert runtime_volume['deficitBytes'] == 0
    assert weight_volume['newDownloadBytes'] == moss.VAE.size
    assert weight_volume['cachedBytes'] == cached.size
    assert weight_volume['installPeakBytes'] == moss.VAE.size
    assert weight_volume['deficitBytes'] == moss.VAE.size - 100
    assert plan['totals']['newDownloadBytes'] == moss.VAE.size + runtime_download
    assert plan['totals']['longTermBytes'] == cached.size + moss.VAE.size + catalog.EXTRA_BYTES
    assert plan['ok'] is False
    with pytest.raises(LocalH3Error) as raised:
        installer.install(accept_license=True)
    assert raised.value.code == 'local_h3_space'
    assert raised.value.params['volume'] == models.resolve().anchor
    assert raised.value.params['freeBytes'] == 100
    assert raised.value.params['requiredBytes'] == moss.VAE.size


def test_moss_space_plan_deducts_partial_runtime_cache(tmp_path, monkeypatch):
    import json

    from opendirector.local_h3 import modelscope

    monkeypatch.setattr(modelscope, 'CHUNK_BYTES', 1024 * 1024)
    installer = MossInstaller(tmp_path)
    item = catalog.Artifact('weight', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args: [item])
    root = installer.layout.root
    runtime_dir = root / 'runtime'
    portable = catalog.PORTABLE
    part = runtime_dir / (portable.filename + '.part')
    runtime_dir.mkdir(parents=True)
    with part.open('wb') as handle:
        handle.truncate(portable.size)
    part.with_name(part.name + '.json').write_text(json.dumps({
        'size': portable.size, 'sha256': portable.sha256,
        'done': [[0, 0, modelscope.CHUNK_BYTES - 1]]}), encoding='utf-8')
    free = 40 << 30
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    expected_required = 4 + catalog.EXTRA_BYTES - modelscope.CHUNK_BYTES
    remaining_runtime = sum(artifact.size for artifact in catalog.RUNTIME_ARTIFACTS) - modelscope.CHUNK_BYTES
    plan = installer.space_plan([item])
    assert plan['runtime']['state'] == 'partial'
    assert plan['runtime']['cachedBytes'] == modelscope.CHUNK_BYTES
    assert plan['runtime']['remainingDownloadBytes'] == remaining_runtime
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - modelscope.CHUNK_BYTES
    assert plan['runtime']['longTermBytes'] == catalog.EXTRA_BYTES
    assert plan['volumes'][0]['installPeakBytes'] == expected_required
    assert plan['volumes'][0]['newDownloadBytes'] == 4 + remaining_runtime
    assert plan['volumes'][0]['deficitBytes'] == 0
    assert plan['totals']['longTermBytes'] == 4 + catalog.EXTRA_BYTES
    assert plan['ok'] is True
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: expected_required - 1)
    plan = installer.space_plan([item])
    assert plan['volumes'][0]['deficitBytes'] == 1
    assert plan['ok'] is False


def test_moss_install_does_not_deduct_stale_runtime_tree(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    old_tree = installer.layout.portable
    old_tree.mkdir(parents=True)
    with (old_tree / 'old.bin').open('wb') as handle:
        handle.truncate(6 << 30)
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    free = 7 << 30
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    item = catalog.Artifact('weight', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(AssertionError('source should not start')))
    plan = installer.space_plan([item])
    assert plan['runtime']['state'] == 'missing'
    assert plan['runtime']['cachedBytes'] == 0
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES
    assert plan['volumes'][0]['installPeakBytes'] == catalog.EXTRA_BYTES + item.size
    assert plan['volumes'][0]['deficitBytes'] == catalog.EXTRA_BYTES + item.size - free
    assert plan['totals']['newDownloadBytes'] == (
        item.size + sum(artifact.size for artifact in catalog.RUNTIME_ARTIFACTS))
    with pytest.raises(LocalH3Error) as error:
        installer.install(accept_license=True)
    assert error.value.code == 'local_h3_space'
    assert error.value.params['requiredBytes'] == catalog.EXTRA_BYTES + item.size


def test_moss_shared_volume_counts_corrupt_cache_before_setup(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    item = catalog.Artifact('weight', 4, hashlib.sha256(b'data').hexdigest())
    models = installer.layout.models
    models.mkdir(parents=True)
    (models / item.path).write_bytes(b'xxxx')
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(installer, 'model_files', lambda *args: [item])
    free = (12 << 30) + 4
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    plan = installer.space_plan([item])
    assert plan['volumes'][0]['installPeakBytes'] == free
    assert plan['volumes'][0]['deficitBytes'] == 0
    assert plan['volumes'][0]['cachedBytes'] == 0
    free -= 1
    assert installer.space_plan([item])['volumes'][0]['deficitBytes'] == 1
    with pytest.raises(LocalH3Error) as error:
        installer.install(accept_license=True)
    assert error.value.code == 'local_h3_space'
    assert not installer.layout.source.exists()
    assert (models / item.path).read_bytes() == b'xxxx'
    (models / item.path).write_bytes(b'data')
    monkeypatch.setattr(installer, 'runtime_ready', lambda: True)
    ready = installer.space_plan([item])
    assert ready['volumes'][0]['installPeakBytes'] == 0
    assert ready['totals']['newDownloadBytes'] == 0
    assert item.path in ready['verifiedArtifacts']


def test_moss_install_failure_keeps_child_output(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer

    def fail(**kwargs):
        installer._run([sys.executable, '-c', 'import sys; sys.exit("ERROR: missing wheel")'])

    monkeypatch.setattr(installer, 'install', fail)
    engine.install(False)
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_runtime'
    assert logs['parts'][0]['rows'] == [
        ['error', 'ERROR: missing wheel'], ['error', 'ERROR [local_h3_python]']]


def test_moss_corrupt_cached_weight_requires_replacement_space(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    item = catalog.Artifact('cached', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(moss, 'LORA', item)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 3)
    installer.layout.models.mkdir(parents=True)
    destination = installer.layout.models / item.path
    destination.write_bytes(b'xxxx')
    with pytest.raises(LocalH3Error) as error:
        installer.ensure_models(capabilities=['accelerated'])
    assert error.value.code == 'local_h3_space'
    assert error.value.params['requiredBytes'] == 4
    assert destination.read_bytes() == b'xxxx'


def test_moss_bad_hash_does_not_publish_weights(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    bad = catalog.Artifact(moss.LORA.path, 3, '0' * 64)
    monkeypatch.setattr(moss, 'LORA', bad)

    async def probe(client, url, size, timeout):
        return 0.01

    def serve(request):
        if request.headers['range'] == 'bytes=0-0':
            return httpx.Response(206, headers={'content-range': 'bytes 0-0/3'}, content=b'0')
        return httpx.Response(206, content=b'bad')

    monkeypatch.setattr(local_download_sources, 'artifact_probe', probe)
    with httpx.Client(transport=httpx.MockTransport(serve)) as client:
        installer._client = client
        with pytest.raises(LocalH3Error) as error:
            installer.ensure_models(capabilities=['accelerated'])
    assert error.value.code == 'local_h3_integrity'
    assert not (installer.layout.models / bad.path).exists()


def test_moss_install_phases_persist_timestamps_and_milestones(tmp_path, monkeypatch):
    from opendirector.local_h3 import installer as module
    from opendirector.local_h3 import modelscope

    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'nvidia_gpus', lambda: (gpu(24576),))
    item = catalog.Artifact('weights/model.bin', 4, hashlib.sha256(b'data').hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [item])
    monkeypatch.setattr(module, 'installation_space', lambda *args, **kwargs: ())
    monkeypatch.setattr(module, 'require_space', lambda *args, **kwargs: None)
    monkeypatch.setattr(installer, 'runtime_ready', lambda: False)
    monkeypatch.setattr(installer, '_from_source', lambda route, transfer: transfer('https://example.test/'))
    snapshots = []

    def download(client, url, target, *, size, sha256, progress):
        progress(0, size)
        progress(size, size)
        if target.name == module.MSVC.filename:
            with zipfile.ZipFile(target, 'w') as archive:
                for name in module.MSVC_LIBRARIES:
                    archive.writestr('msvc_runtime-14.51.36231.data/data/' + name, b'library')
        else:
            target.write_bytes(b'package')
        return 'downloaded'

    monkeypatch.setattr(modelscope, 'download', download)

    def run(args, cwd=None):
        if 'x' in args:
            stage = next(Path(str(arg)[2:]) for arg in args if str(arg).startswith('-o'))
            bundle = stage / 'ComfyUI_windows_portable'
            (bundle / 'ComfyUI').mkdir(parents=True)
            (bundle / 'ComfyUI' / 'main.py').write_text('', encoding='utf-8')
            (bundle / 'ComfyUI' / 'comfyui_version.py').write_text(
                f'__version__ = "{catalog.COMFYUI_VERSION}"', encoding='utf-8')
            (bundle / 'python_embeded').mkdir()
            (bundle / 'python_embeded' / 'python.exe').write_text('', encoding='utf-8')
        return ''

    monkeypatch.setattr(installer, '_run', run)

    def ensure_models(*, capabilities=None, reference=False, progress=None):
        if progress:
            progress(item.path, 2, 4)
            progress(item.path, 4, 4)
        return {}

    monkeypatch.setattr(installer, 'ensure_models', ensure_models)
    installer.install(accept_license=True, capabilities=['t2i'],
                      progress=lambda event: snapshots.append(dict(event)))
    download_snapshot = next(snapshot for snapshot in snapshots
                             if snapshot.get('phase') == 'downloading_package'
                             and snapshot.get('artifact') == module.PORTABLE.filename)
    assert isinstance(download_snapshot['phaseStartedAt'], int)
    assert isinstance(download_snapshot['lastProgressAt'], int)
    assert download_snapshot['milestone'] == 'downloading_package'
    extracted = next(snapshot for snapshot in snapshots
                     if snapshot.get('phase') == 'extracting_environment')
    assert extracted['milestone'] == 'package_downloaded'
    assert extracted['artifact'] == module.PORTABLE.filename
    assert 'percent' not in extracted
    assert isinstance(extracted['phaseStartedAt'], int)
    assert any(snapshot.get('milestone') == 'environment_extracted' for snapshot in snapshots)
    assert any(snapshot.get('phase') == 'installing_dependencies' for snapshot in snapshots)
    assert any(snapshot.get('phase') == 'checking_environment'
               and snapshot.get('milestone') == 'environment_ready' for snapshot in snapshots)
    weights = [snapshot for snapshot in snapshots if snapshot.get('phase') == 'downloading_weights']
    assert any(snapshot.get('downloaded') == 2 and snapshot.get('percent') == 50 for snapshot in weights)
    assert all(isinstance(snapshot['phaseStartedAt'], int) for snapshot in weights)
    final = snapshots[-1]
    assert final['phase'] == 'finalizing_download'
    assert final['milestone'] == 'installation_complete'
    assert final['step'] == 'installed'
    persisted = installer.progress_snapshot()
    assert persisted['phase'] == 'finalizing_download'
    assert persisted['lastProgressAt'] >= persisted['phaseStartedAt']
    assert 'errorCode' not in json.loads(installer.layout.state.read_text(encoding='utf-8'))


def test_moss_startup_reports_launch_wait_and_register_phases(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    seen = []

    def install(**kwargs):
        installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')

    monkeypatch.setattr(installer, 'install', install)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 ** 3)

    def start(accelerated=None):
        seen.append(('launch', engine.progress()))
        installer.record_phase('waiting_service', milestone='process_launched')
        seen.append(('wait', engine.progress()))
        return Running(11, 18288, int(time.time()))

    def connect(capabilities, allow_stopped):
        seen.append(('register', engine.progress()))
        return {}

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine, 'register_connection', connect)
    engine.install(False)
    assert engine.failure is None
    launch, wait, register = (snapshot for _, snapshot in seen)
    assert launch['phase'] == 'launching_process'
    assert wait['phase'] == 'waiting_service'
    assert wait['milestone'] == 'process_launched'
    assert register['phase'] == 'registering_model'
    assert register['milestone'] == 'registering_model'
    for snapshot in (launch, wait, register):
        assert isinstance(snapshot['phaseStartedAt'], int)
        assert isinstance(snapshot['lastProgressAt'], int)
    assert installer.progress_snapshot()['milestone'] == 'model_registered'


@pytest.mark.parametrize(('scenario', 'expected', 'stage'), [
    ('disk', 'local_model_disk', 'downloading_package'),
    ('environment', 'local_model_runtime', 'checking_environment'),
    ('integrity', 'local_model_integrity', 'downloading_weights'),
    ('startup', 'local_model_start', 'launching_process'),
    ('registration', 'local_model_register', 'registering_model'),
])
def test_moss_failure_classes_are_distinct_and_persisted(tmp_path, monkeypatch, scenario, expected, stage):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer

    def install(**kwargs):
        if scenario == 'disk':
            installer.record_phase('downloading_package', step='source', milestone='downloading_package',
                                   artifact='portable.7z')
            raise LocalH3Error('local_h3_space', needed=4)
        if scenario == 'environment':
            installer.record_phase('checking_environment', step='environment', milestone='checking_environment')
            raise LocalH3Error('local_h3_python', detail='missing wheel')
        if scenario == 'integrity':
            installer.record_phase('downloading_weights', step='weights', milestone='downloading_weights')
            raise LocalH3Error('local_h3_integrity', path='weights.bin')
        installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')

    monkeypatch.setattr(installer, 'install', install)

    def start(accelerated=None):
        if scenario == 'startup':
            raise LocalH3Error('local_h3_timeout', seconds=1)
        return Running(11, 18288, int(time.time()))

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: (
        (_ for _ in ()).throw(LookupError('not running')) if scenario == 'registration'
        else {'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
              'localCapabilities': ['t2i']}))
    monkeypatch.setattr(engine.manager, 'stop', lambda: True)
    engine.install(False)
    assert engine.failure == expected
    assert engine.failure_stage == stage
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'failed'
    assert record['errorCode'] == expected
    assert record['failureStage'] == stage
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == expected
    assert logs['parts']
    fresh = MossEngine(MossManager(installer.layout.root), engine_host(tmp_path))
    reopened = asyncio.run(fresh.deployment(moss.RECIPE_ID))
    assert reopened['state'] == 'failed'
    assert reopened['errorCode'] == expected
    assert reopened['failureStage'] == stage
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['errorCode'] == expected and state['failureStage'] == stage


def engine_host(tmp_path):
    return SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'},
                           configs=ModelConfigs(tmp_path), busy=lambda _: False)


@pytest.mark.parametrize(('scenario', 'expected', 'stage'), [
    ('disk', 'local_model_disk', 'checking_environment'),
    ('registration', 'local_model_register', 'registering_model'),
])
def test_comfy_failure_classes_match_moss(tmp_path, monkeypatch, scenario, expected, stage):
    host = engine_host(tmp_path)
    engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), host)
    installer = engine.manager.installer
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: {
        'installed': False, 'env_ready': False, 'weights_bytes': 0,
        'capabilities': {}, 'running': False})

    def install(**kwargs):
        if scenario == 'disk':
            installer.record_phase('checking_environment', step='source', milestone='checking_environment')
            raise LocalH3Error('local_h3_space', needed=4)
        installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')

    monkeypatch.setattr(installer, 'install', install)
    if scenario == 'registration':
        monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: (
            _ for _ in ()).throw(LookupError('not running')))
    engine.begin_install(True, ['t2v'])
    engine.worker.join(5)
    assert engine.failure == expected
    assert engine.failure_stage == stage
    record = asyncio.run(engine.deployment('comfyui-h3-lite'))
    assert record['state'] == 'failed'
    assert record['errorCode'] == expected
    assert record['failureStage'] == stage
    logs = asyncio.run(LocalEngines(engine).logs('comfyui-h3-lite', '', (), ''))
    assert logs['options'][0]['error'] == expected
    assert logs['parts']
    fresh = ComfyEngine(LocalH3Manager(installer.layout.root), host)
    reopened = asyncio.run(fresh.deployment('comfyui-h3-lite'))
    assert reopened['state'] == 'failed'
    assert reopened['errorCode'] == expected
    assert reopened['failureStage'] == stage


def test_comfy_space_preflight_resets_stale_phase_and_progress(tmp_path, monkeypatch):
    from opendirector.local_h3 import installer as installer_module

    host = engine_host(tmp_path)
    engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), host)
    installer = engine.manager.installer
    installer.layout.root.mkdir(parents=True, exist_ok=True)
    stale = {
        'phase': 'registering_model',
        'phaseStartedAt': 1000000,
        'lastProgressAt': 1000010,
        'milestone': 'model_registered',
        'milestoneAt': 1000015,
        'step': 'installed',
        'artifact': 'stale.pt',
        'sourceHost': 'stale-host',
        'fileHost': 'stale-file-host',
        'downloaded': 123,
        'total': 456,
        'percent': 100,
        'completedBytes': 123,
        'totalBytes': 456,
        'bytesPerSecond': 7,
        'sampledAt': 1000020,
        'completed': 1,
        'unit': 'files',
        'enabledCapabilities': ['t2v'],
    }
    installer.layout.state.write_text(json.dumps(stale), encoding='utf-8')
    observed = []
    original_require_space = installer_module.require_space

    def check_space(*args, **kwargs):
        observed.append(installer.progress_snapshot())
        return original_require_space(*args, **kwargs)

    monkeypatch.setattr(installer_module, 'require_space', check_space)
    monkeypatch.setattr(installer_module, 'installation_space',
                        lambda *args, **kwargs: (installer.layout.root, 0, 1))
    monkeypatch.setattr(installer_module, 'runtime_space',
                        lambda *args, **kwargs: {'cachedBytes': 0})
    monkeypatch.setattr(installer_module.Installer, 'platform_ok', True)
    monkeypatch.setattr(installer, 'ensure_source',
                        lambda: (_ for _ in ()).throw(AssertionError('source should not start')))
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: {
        'installed': False, 'env_ready': False, 'weights_bytes': 0,
        'capabilities': {}, 'running': False})

    engine.begin_install(True, ['t2v'])
    engine.worker.join(5)
    assert not engine.worker.is_alive()
    assert engine.failure == 'local_model_disk'
    assert engine.failure_stage == 'checking_environment'
    assert observed and observed[0]['phase'] == 'checking_environment'
    assert observed[0]['milestone'] == 'checking_environment'
    for key in installer.phase_scoped:
        assert key not in observed[0]
    record = asyncio.run(engine.deployment('comfyui-h3-lite'))
    assert record['state'] == 'failed'
    assert record['errorCode'] == 'local_model_disk'
    assert record['failureStage'] == 'checking_environment'
    progress = engine.progress()
    assert progress['phase'] == 'checking_environment'
    assert progress['milestone'] == 'checking_environment'
    for key in ('step', 'artifact', 'sourceHost', 'fileHost', 'downloaded', 'total',
                'percent', 'completedBytes', 'totalBytes', 'bytesPerSecond', 'sampledAt',
                'completed', 'unit'):
        assert key not in progress
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['errorCode'] == 'local_model_disk'
    assert state['failureStage'] == 'checking_environment'
    assert state['phase'] == 'checking_environment'
    assert state['milestone'] == 'checking_environment'
    assert state['enabledCapabilities'] == ['t2v']
    for key in installer.phase_scoped:
        assert key not in state


@pytest.mark.parametrize('action', ['start', 'restart'])
def test_explicit_moss_start_exposes_progress_in_deployment(tmp_path, monkeypatch, action):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    recipe = engine.recipes()[0]
    entered, release = threading.Event(), threading.Event()

    def start(accelerated=None):
        installer.record_phase('waiting_service', milestone='process_launched')
        entered.set()
        assert release.wait(3)
        return Running(11, 18288, 0)

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'stop', lambda: True)
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: {
        'installed': True, 'running': False, 'env_ready': True, 'weights_bytes': 1,
        'capabilities': {'t2i': True}})
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: {
        'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
        'localCapabilities': ['t2i']})
    installer.record_phase('checking_environment', step='environment', milestone='checking_environment')
    installer.record_failure('local_model_start', 'checking_environment')
    assert engine.failure_code() == 'local_model_start'
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(asyncio.run, engine.execute(
            recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=False)))
        try:
            assert entered.wait(3)
            record = asyncio.run(engine.deployment(moss.RECIPE_ID))
            assert record['state'] == 'starting'
            assert record['progress']['phase'] == 'waiting_service'
            assert record['progress']['milestone'] == 'process_launched'
            assert isinstance(record['progress']['phaseStartedAt'], int)
            assert isinstance(record['progress']['lastProgressAt'], int)
            assert record.get('errorCode') is None
            assert record.get('failureStage') is None
            assert engine.failure_code() is None
            assert installer.failure_info() == (None, None)
        finally:
            release.set()
        task.result(3)
    assert not engine.starting
    assert engine.failure is None
    assert installer.failure_info() == (None, None)


@pytest.mark.parametrize('action', ['start', 'restart'])
def test_explicit_comfy_start_exposes_progress_in_deployment(tmp_path, monkeypatch, action):
    engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), engine_host(tmp_path))
    installer = engine.manager.installer
    recipe = engine.recipes()[0]
    entered, release = threading.Event(), threading.Event()

    def start():
        installer.record_phase('waiting_service', milestone='process_launched')
        entered.set()
        assert release.wait(3)
        return Running(11, 18288, 0)

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'stop', lambda: True)
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: {
        'installed': True, 'running': False, 'env_ready': True, 'weights_bytes': 1,
        'capabilities': {'t2v': True}})
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: {
        'kind': 'video', 'url': 'http://127.0.0.1:18288', 'modelId': catalog.MODEL_ID,
        'localCapabilities': ['t2v']})
    installer.record_phase('checking_environment', step='environment', milestone='checking_environment')
    installer.record_failure('local_model_start', 'checking_environment')
    assert engine.failure_code() == 'local_model_start'
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(asyncio.run, engine.perform(LocalAction(action=action)))
        try:
            assert entered.wait(3)
            record = asyncio.run(engine.deployment(recipe.id))
            assert record['state'] == 'starting'
            assert record['progress']['phase'] == 'waiting_service'
            assert record['progress']['milestone'] == 'process_launched'
            assert isinstance(record['progress']['phaseStartedAt'], int)
            assert isinstance(record['progress']['lastProgressAt'], int)
            assert record.get('errorCode') is None
            assert record.get('failureStage') is None
            assert engine.failure_code() is None
            assert installer.failure_info() == (None, None)
        finally:
            release.set()
        task.result(3)
    assert not engine.starting
    assert engine.failure is None
    assert installer.failure_info() == (None, None)


@pytest.mark.parametrize('engine_kind', ['moss', 'comfy'])
@pytest.mark.parametrize('action', ['start', 'restart'])
def test_retry_start_resets_same_phase_timestamps(tmp_path, monkeypatch, engine_kind, action):
    if engine_kind == 'moss':
        engine = engine_for(tmp_path)
        recipe = engine.recipes()[0]
        status = {'installed': True, 'running': False, 'env_ready': True, 'weights_bytes': 1,
                  'capabilities': {'t2i': True}}
        connection = {'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
                      'localCapabilities': ['t2i']}
        run = lambda: engine.execute(
            recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=False))
    else:
        engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), engine_host(tmp_path))
        recipe = engine.recipes()[0]
        status = {'installed': True, 'running': False, 'env_ready': True, 'weights_bytes': 1,
                  'capabilities': {'t2v': True}}
        connection = {'kind': 'video', 'url': 'http://127.0.0.1:18288', 'modelId': catalog.MODEL_ID,
                      'localCapabilities': ['t2v']}
        run = lambda: engine.perform(LocalAction(action=action))
    installer = engine.manager.installer
    installer.record_phase('launching_process', milestone='launching_process')
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    old = 1_000_000
    state.update({'phaseStartedAt': old, 'milestoneAt': old, 'lastProgressAt': old})
    installer.layout.state.write_text(json.dumps(state), encoding='utf-8')
    installer.record_failure('local_model_start', 'launching_process')
    assert installer.failure_info() == ('local_model_start', 'launching_process')
    entered, release = threading.Event(), threading.Event()

    def start(*args, **kwargs):
        entered.set()
        assert release.wait(3)
        return Running(11, 18288, 0)

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'stop', lambda: True)
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: status)
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: connection)
    attempt_start = round(time.time() * 1000)
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(asyncio.run, run())
        try:
            assert entered.wait(3)
            record = asyncio.run(engine.deployment(recipe.id))
            assert record['state'] == 'starting'
            progress = record['progress']
            assert progress['phase'] == 'launching_process'
            assert progress['milestone'] == 'launching_process'
            assert progress['phaseStartedAt'] >= attempt_start
            assert progress['milestoneAt'] >= attempt_start
            assert progress['lastProgressAt'] >= attempt_start
            assert progress['phaseStartedAt'] > old and progress['milestoneAt'] > old
            assert record.get('errorCode') is None
            assert record.get('failureStage') is None
            assert engine.failure_code() is None
        finally:
            release.set()
        task.result(3)
    assert engine.failure is None
    assert installer.failure_info() == (None, None)


def registration_start_engine(tmp_path, monkeypatch, engine_kind):
    if engine_kind == 'moss':
        engine = engine_for(tmp_path)
        connection = {'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
                      'localCapabilities': ['t2i']}
        capabilities = {'t2i': True}
    else:
        engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), engine_host(tmp_path))
        connection = {'kind': 'video', 'url': 'http://127.0.0.1:18288', 'modelId': catalog.MODEL_ID,
                      'localCapabilities': ['t2v']}
        capabilities = {'t2v': True}
    installer = engine.manager.installer
    installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')
    state = {'running': False, 'stops': 0}

    def status(*args, **kwargs):
        return {'installed': True, 'running': state['running'],
                'pid': 11 if state['running'] else None,
                'port': 18288 if state['running'] else None,
                'env_ready': True, 'weights_bytes': 1, 'capabilities': capabilities}

    def start(*args, **kwargs):
        state['running'] = True
        return Running(11, 18288, 0)

    def stop(*args, **kwargs):
        state['stops'] += 1
        state['running'] = False
        return True

    monkeypatch.setattr(engine.manager, 'status', status)
    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'stop', stop)
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: connection)
    save = {'fail': True}
    original_save = engine.configs.save

    def guarded_save(*args, **kwargs):
        if save['fail']:
            raise RuntimeError('cannot write model config')
        return original_save(*args, **kwargs)

    monkeypatch.setattr(engine.configs, 'save', guarded_save)
    return engine, engine.recipes()[0], state, save


def registration_action(engine, recipe, engine_kind, action):
    if engine_kind == 'moss':
        return engine.execute(recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=False))
    return engine.perform(LocalAction(action=action))


@pytest.mark.parametrize('engine_kind', ['comfy', 'moss'])
@pytest.mark.parametrize('action', ['start', 'restart'])
def test_registration_failure_after_start_stops_new_service_and_recovers(
        tmp_path, monkeypatch, engine_kind, action):
    engine, recipe, state, save = registration_start_engine(tmp_path, monkeypatch, engine_kind)
    with pytest.raises(ProjectError) as raised:
        asyncio.run(registration_action(engine, recipe, engine_kind, action))
    assert raised.value.code == 'local_model_register'
    assert state['stops'] == (2 if action == 'restart' else 1)
    assert state['running'] is False
    assert engine.failure == 'local_model_register'
    assert engine.failure_stage == 'registering_model'
    state['running'] = True
    record = asyncio.run(engine.deployment(recipe.id))
    assert record['state'] == 'failed'
    assert record['errorCode'] == 'local_model_register'
    assert record['failureStage'] == 'registering_model'
    logs = asyncio.run(LocalEngines(engine).logs(recipe.id, '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_register'
    assert logs['parts']
    save['fail'] = False
    asyncio.run(registration_action(engine, recipe, engine_kind, action))
    record = asyncio.run(engine.deployment(recipe.id))
    assert record['state'] == ('ready' if engine_kind == 'moss' else 'running')
    assert record.get('errorCode') is None
    assert record.get('failureStage') is None
    assert engine.failure_code() is None


@pytest.mark.parametrize('engine_kind', ['comfy', 'moss'])
def test_registration_failure_keeps_preexisting_running_service(
        tmp_path, monkeypatch, engine_kind):
    engine, recipe, state, save = registration_start_engine(tmp_path, monkeypatch, engine_kind)
    state['running'] = True
    with pytest.raises(ProjectError) as raised:
        asyncio.run(registration_action(engine, recipe, engine_kind, 'start'))
    assert raised.value.code == 'local_model_register'
    assert state['stops'] == 0
    assert state['running'] is True
    assert engine.failure == 'local_model_register'
    assert engine.failure_stage == 'registering_model'
    record = asyncio.run(engine.deployment(recipe.id))
    assert record['state'] == 'failed'
    assert record['errorCode'] == 'local_model_register'
    assert record['failureStage'] == 'registering_model'
    logs = asyncio.run(LocalEngines(engine).logs(recipe.id, '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_register'
    assert logs['parts']
    save['fail'] = False
    asyncio.run(registration_action(engine, recipe, engine_kind, 'start'))
    assert state['stops'] == 0
    record = asyncio.run(engine.deployment(recipe.id))
    assert record['state'] == ('ready' if engine_kind == 'moss' else 'running')
    assert record.get('errorCode') is None
    assert record.get('failureStage') is None
    assert engine.failure_code() is None


def test_moss_busy_start_does_not_poison_running_deployment(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    recipe = engine.recipes()[0]
    installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')
    installer.clear_failure()

    def start(accelerated=None):
        raise ProjectError('busy', 409, code='local_model_busy')

    status = {'installed': True, 'running': True, 'env_ready': True, 'weights_bytes': 1,
              'capabilities': {'t2i': True}}
    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: status)
    monkeypatch.setattr(engine.manager, 'connection', lambda *args, **kwargs: {
        'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
        'localCapabilities': ['t2i']})
    with pytest.raises(ProjectError) as raised:
        asyncio.run(engine.execute(
            recipe, LocalAction(action='start', deployment_id=moss.RECIPE_ID, accelerated=True)))
    assert raised.value.code == 'local_model_busy'
    assert engine.failure is None
    assert installer.failure_info() == (None, None)
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'ready'
    assert not record.get('errorCode')
    fresh = MossEngine(MossManager(installer.layout.root), engine_host(tmp_path))
    monkeypatch.setattr(fresh.manager, 'status', lambda *args, **kwargs: status)
    reopened = asyncio.run(fresh.deployment(moss.RECIPE_ID))
    assert reopened['state'] == 'ready'
    assert not reopened.get('errorCode')
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_busy'
    assert logs['options'][0]['finished'] is not None


def test_comfy_busy_start_does_not_poison_or_leave_open_log(tmp_path, monkeypatch):
    engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), engine_host(tmp_path))
    installer = engine.manager.installer
    installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')

    def start():
        raise ProjectError('busy', 409, code='local_model_busy')

    monkeypatch.setattr(engine.manager, 'start', start)
    monkeypatch.setattr(engine.manager, 'status', lambda *args, **kwargs: {
        'installed': True, 'running': True, 'env_ready': True, 'weights_bytes': 1,
        'capabilities': {'t2v': True}})
    with pytest.raises(ProjectError) as raised:
        asyncio.run(engine.perform(LocalAction(action='start')))
    assert raised.value.code == 'local_model_busy'
    assert engine.failure is None
    assert installer.failure_info() == (None, None)
    record = asyncio.run(engine.deployment('comfyui-h3-lite'))
    assert record['state'] == 'running'
    logs = asyncio.run(LocalEngines(engine).logs('comfyui-h3-lite', '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_busy'
    assert logs['options'][0]['finished'] is not None


@pytest.mark.parametrize('engine_kind', ['moss', 'comfy'])
@pytest.mark.parametrize(('scenario', 'expected', 'stage'), [
    ('download', 'local_model_download', 'downloading_package'),
    ('extraction-disk', 'local_model_disk', 'extracting_environment'),
    ('extraction-child-disk', 'local_model_disk', 'extracting_environment'),
])
def test_runtime_package_download_and_extraction_failures_keep_their_cause(
    tmp_path, monkeypatch, engine_kind, scenario, expected, stage,
):
    from opendirector.local_h3 import installer as installer_module
    from opendirector.local_h3 import modelscope

    if engine_kind == 'moss':
        engine = engine_for(tmp_path)
        recipe_id = moss.RECIPE_ID
    else:
        engine = ComfyEngine(LocalH3Manager(tmp_path / 'h3'), engine_host(tmp_path))
        recipe_id = engine.recipes()[0].id
    installer = engine.manager.installer
    monkeypatch.setattr(type(installer), 'platform_ok', True)
    monkeypatch.setattr(installer_module, 'installation_space', lambda *args, **kwargs: ())
    monkeypatch.setattr(installer_module, 'require_space', lambda *args, **kwargs: None)

    def download(client, url, target, *, size, sha256, progress):
        progress(0, size)
        if scenario == 'download':
            raise httpx.ConnectError('offline', request=httpx.Request('GET', url))
        target.parent.mkdir(parents=True, exist_ok=True)
        if scenario == 'extraction-child-disk' and target.name == installer_module.EXTRACTOR.filename:
            if sys.platform == 'win32':
                pytest.skip('POSIX executable fixture script')
            target.write_text('#!/bin/sh\necho "ERROR: No space left on device" >&2\nexit 1\n',
                              encoding='utf-8')
            target.chmod(0o755)
        else:
            target.write_bytes(b'x')
        progress(size, size)
        return 'downloaded'

    monkeypatch.setattr(modelscope, 'download', download)
    if scenario == 'extraction-disk':
        def extract(args, cwd=None):
            if 'x' in args:
                raise OSError(errno.ENOSPC, 'No space left on device')
            return ''

        monkeypatch.setattr(installer, '_run', extract)
    if engine_kind == 'moss':
        engine.install(False)
    else:
        engine.begin_install(True, ['t2v'])
        engine.worker.join(5)
        assert not engine.worker.is_alive()
    assert engine.failure == expected
    assert engine.failure_stage == stage
    record = asyncio.run(engine.deployment(recipe_id))
    assert record['state'] == 'failed'
    assert record['errorCode'] == expected
    assert record['failureStage'] == stage
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['errorCode'] == expected and state['failureStage'] == stage
    logs = asyncio.run(LocalEngines(engine).logs(recipe_id, '', (), ''))
    assert logs['options'][0]['error'] == expected
    assert logs['parts']


def moss_start_engine(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    manager = engine.manager
    installer = manager.installer
    launches = []
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(installer, 'status', lambda *args, **kwargs: SimpleNamespace(installed=True))
    monkeypatch.setattr(manager, 'status', lambda *args, **kwargs: {
        'installed': True, 'running': bool(launches), 'env_ready': True, 'weights_bytes': 1,
        'capabilities': {'t2i': True}})
    monkeypatch.setattr(manager, 'check_cuda', lambda: None)
    monkeypatch.setattr(manager, 'stop', lambda: True)
    monkeypatch.setattr(manager.supervisor, 'running', lambda: launches[-1] if launches else None)
    monkeypatch.setattr(manager.supervisor, 'start', lambda **kwargs: launches.append(Running(11, 18288, 0)) or launches[-1])
    monkeypatch.setattr(manager, 'connection', lambda *args, **kwargs: {
        'kind': 'image', 'url': 'http://127.0.0.1:18288', 'modelId': moss.MODEL_ID,
        'localCapabilities': ['t2i', 'accelerated']})
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 ** 3)
    installer.record_phase('finalizing_download', step='installed', milestone='installation_complete')
    return engine, installer, launches


@pytest.mark.parametrize('action', ['start', 'restart'])
def test_moss_explicit_start_downloads_missing_adapter_with_measured_progress(tmp_path, monkeypatch, action):
    from opendirector.local_h3 import modelscope

    adapter_bytes = b'0123456789'
    adapter = catalog.Artifact('loras/test-adapter.safetensors', len(adapter_bytes),
                               hashlib.sha256(adapter_bytes).hexdigest())
    monkeypatch.setattr(moss, 'LORA', adapter)
    engine, installer, launches = moss_start_engine(tmp_path, monkeypatch)
    recipe = engine.recipes()[0]
    order = []
    downloads = []
    started, release = threading.Event(), threading.Event()
    entered, launch_release = [threading.Event(), threading.Event()], [threading.Event(), threading.Event()]

    def download(client, url, target, *, size, sha256, progress):
        downloads.append(target.name)
        order.append('download-start')
        progress(0, size)
        progress(4, size)
        started.set()
        assert release.wait(3)
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(adapter_bytes)
        progress(size, size)
        order.append('download-end')
        return 'downloaded'

    monkeypatch.setattr(modelscope, 'download', download)
    original_start = engine.manager.supervisor.start
    start_count = 0

    def start(**kwargs):
        nonlocal start_count
        index = start_count
        start_count += 1
        order.append(f'supervisor-start-{index + 1}')
        installer.record_phase('waiting_service', milestone='process_launched')
        entered[index].set()
        assert launch_release[index].wait(3)
        return original_start(**kwargs)

    monkeypatch.setattr(engine.manager.supervisor, 'start', start)
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(asyncio.run, engine.execute(
            recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=True)))
        try:
            assert started.wait(3)
            record = asyncio.run(engine.deployment(moss.RECIPE_ID))
            progress = record['progress']
            assert record['state'] == 'downloading'
            assert progress['phase'] == 'downloading_weights'
            assert progress['milestone'] == 'downloading_weights'
            assert progress['artifact'] == adapter.path
            assert progress['downloaded'] == 4 and progress['total'] == 10
            assert progress['completedBytes'] == 4 and progress['totalBytes'] == 10
            assert progress['percent'] == 40
            assert isinstance(progress['phaseStartedAt'], int)
            assert isinstance(progress['lastProgressAt'], int)
            assert order == ['download-start'] and not launches
        finally:
            release.set()
        assert entered[0].wait(3)
        record = asyncio.run(engine.deployment(moss.RECIPE_ID))
        assert record['state'] == 'starting'
        assert record['progress']['phase'] == 'waiting_service'
        assert record['progress']['milestone'] == 'process_launched'
        assert record['progress'].get('step') != 'weights'
        assert 'step' not in installer.progress_snapshot()
        launch_release[0].set()
        task.result(5)
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'ready'
    assert record['errorCode'] is None
    assert record.get('progress') is None
    assert order == ['download-start', 'download-end', 'supervisor-start-1']
    assert len(launches) == 1 and engine.failure is None
    snapshot = installer.progress_snapshot()
    assert snapshot['phase'] == 'registering_model'
    assert 'step' not in snapshot

    launches.clear()
    with ThreadPoolExecutor(max_workers=1) as pool:
        task = pool.submit(asyncio.run, engine.execute(
            recipe, LocalAction(action='start', deployment_id=moss.RECIPE_ID, accelerated=True)))
        try:
            assert entered[1].wait(3)
            record = asyncio.run(engine.deployment(moss.RECIPE_ID))
            assert record['state'] == 'starting'
            assert record['progress']['phase'] == 'waiting_service'
            assert record['progress'].get('step') != 'weights'
            assert downloads == [adapter.filename]
        finally:
            launch_release[1].set()
        task.result(5)
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'ready'
    assert order == ['download-start', 'download-end', 'supervisor-start-1', 'supervisor-start-2']
    assert len(launches) == 1 and engine.failure is None


@pytest.mark.parametrize('action', ['start', 'restart'])
@pytest.mark.parametrize(('failure', 'expected'), [
    ('network', 'local_model_download'),
    ('disk', 'local_model_disk'),
])
def test_moss_corrupt_same_size_adapter_failure_before_progress_reports_download_stage(
    tmp_path, monkeypatch, action, failure, expected,
):
    from opendirector.local_h3 import modelscope

    adapter_bytes = b'0123456789'
    adapter = catalog.Artifact('loras/test-adapter.safetensors', len(adapter_bytes),
                               hashlib.sha256(adapter_bytes).hexdigest())
    monkeypatch.setattr(moss, 'LORA', adapter)
    engine, installer, launches = moss_start_engine(tmp_path, monkeypatch)
    recipe = engine.recipes()[0]
    destination = installer.layout.models / adapter.path
    destination.parent.mkdir(parents=True, exist_ok=True)
    destination.write_bytes(b'012345678X')
    if failure == 'disk':
        monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 0)
    attempts = []

    def download(client, url, target, *, size, sha256, progress):
        attempts.append(target.name)
        raise httpx.ConnectError('offline', request=httpx.Request('GET', url))

    monkeypatch.setattr(modelscope, 'download', download)
    with pytest.raises(ProjectError) as raised:
        asyncio.run(engine.execute(
            recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=True)))
    assert raised.value.code == expected
    assert engine.failure == expected
    assert engine.failure_stage == 'downloading_weights'
    assert not launches
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'failed'
    assert record['errorCode'] == expected
    assert record['failureStage'] == 'downloading_weights'
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['phase'] == 'downloading_weights'
    assert state['errorCode'] == expected
    assert state['failureStage'] == 'downloading_weights'
    assert attempts == ([] if failure == 'disk' else [adapter.filename, adapter.filename])
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == expected
    assert logs['parts']


@pytest.mark.parametrize('action', ['start', 'restart'])
@pytest.mark.parametrize(('failure', 'expected'), [
    ('network', 'local_model_download'),
    ('disk', 'local_model_disk'),
])
def test_moss_explicit_start_missing_adapter_failure_reports_download_stage(
    tmp_path, monkeypatch, action, failure, expected,
):
    from opendirector.local_h3 import modelscope

    adapter_bytes = b'0123456789'
    adapter = catalog.Artifact('loras/test-adapter.safetensors', len(adapter_bytes),
                               hashlib.sha256(adapter_bytes).hexdigest())
    monkeypatch.setattr(moss, 'LORA', adapter)
    engine, installer, launches = moss_start_engine(tmp_path, monkeypatch)
    recipe = engine.recipes()[0]

    def download(client, url, target, *, size, sha256, progress):
        progress(0, size)
        progress(4, size)
        if failure == 'network':
            raise httpx.ConnectError('offline', request=httpx.Request('GET', url))
        raise OSError(errno.ENOSPC, 'No space left on device')

    monkeypatch.setattr(modelscope, 'download', download)
    with pytest.raises(ProjectError) as raised:
        asyncio.run(engine.execute(
            recipe, LocalAction(action=action, deployment_id=moss.RECIPE_ID, accelerated=True)))
    assert raised.value.code == expected
    assert engine.failure == expected
    assert engine.failure_stage == 'downloading_weights'
    assert not launches
    record = asyncio.run(engine.deployment(moss.RECIPE_ID))
    assert record['state'] == 'failed'
    assert record['errorCode'] == expected
    assert record['failureStage'] == 'downloading_weights'
    state = json.loads(installer.layout.state.read_text(encoding='utf-8'))
    assert state['phase'] == 'downloading_weights'
    assert state['errorCode'] == expected
    assert state['failureStage'] == 'downloading_weights'
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == expected
    assert logs['parts']


def test_moss_start_adapter_disk_error_remains_disk(tmp_path, monkeypatch):
    manager = MossManager(tmp_path / 'moss')
    installer = manager.installer
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(installer, 'check_device', lambda: gpu(24576))
    monkeypatch.setattr(installer, 'profile', moss.MemoryProfile.BF16)
    monkeypatch.setattr(installer, 'status', lambda *args, **kwargs: SimpleNamespace(installed=True))
    monkeypatch.setattr(manager.supervisor, 'running', lambda: None)
    monkeypatch.setattr(manager, 'check_cuda', lambda: None)

    def ensure_models(**kwargs):
        raise LocalH3Error('local_h3_space', needed=1)

    monkeypatch.setattr(installer, 'ensure_models', ensure_models)
    with pytest.raises(ProjectError) as error:
        manager.start(True)
    assert error.value.code == 'local_model_disk'

def _small_runtime(monkeypatch, extra_bytes=8 * 1024 * 1024):
    chunk = 1024 * 1024
    portable_payload = b'p' * (3 * chunk)
    portable = catalog.Artifact(catalog.PORTABLE.filename, len(portable_payload),
                                hashlib.sha256(portable_payload).hexdigest())
    extractor = catalog.Artifact('7zr.exe', chunk, hashlib.sha256(b'e' * chunk).hexdigest())
    msvc = catalog.Artifact('msvc.whl', chunk, hashlib.sha256(b'm' * chunk).hexdigest())
    monkeypatch.setattr(catalog, 'RUNTIME_ARTIFACTS', (portable, extractor, msvc))
    monkeypatch.setattr(catalog, 'EXTRA_BYTES', extra_bytes)
    return portable, extractor, msvc


def test_moss_space_plan_cold_install_separates_traffic_long_term_and_peak(tmp_path, monkeypatch):
    from opendirector.local_h3 import hardware
    from opendirector.local_h3.hardware import installation_space

    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    weight = catalog.Artifact('weight', 100, hashlib.sha256(b'w' * 100).hexdigest())
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=1)))
    free = 100 * 1024 * 1024
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: free)
    runtime_download = portable.size + extractor.size + msvc.size
    plan = installer.space_plan([weight], capabilities=['t2i'])
    assert plan['runtime'] == {
        'ready': False, 'state': 'missing', 'cachedBytes': 0,
        'remainingDownloadBytes': runtime_download,
        'reserveBytes': catalog.EXTRA_BYTES,
        'longTermBytes': catalog.EXTRA_BYTES,
    }
    assert plan['totals']['newDownloadBytes'] == weight.size + runtime_download
    assert plan['totals']['newDownloadBytes'] != weight.size
    assert plan['totals']['newDownloadBytes'] != plan['totals']['installPeakBytes']
    assert plan['totals']['longTermBytes'] == weight.size + catalog.EXTRA_BYTES
    assert plan['totals']['installPeakBytes'] == weight.size + catalog.EXTRA_BYTES
    volume = plan['volumes'][0]
    assert volume['newDownloadBytes'] == weight.size + runtime_download
    assert volume['longTermBytes'] == weight.size + catalog.EXTRA_BYTES
    assert volume['installPeakBytes'] == weight.size + catalog.EXTRA_BYTES
    assert volume['freeBytes'] == free and volume['deficitBytes'] == 0
    assert plan['capabilities'] == ['t2i'] and plan['ok'] is True
    _path, _free, peak = installation_space(
        installer.layout.root, installer.layout.models, [weight], False, runtime_cached=0)
    assert peak == plan['totals']['installPeakBytes']


def test_moss_space_plan_full_runtime_cache_deducts_archive_download(tmp_path, monkeypatch):
    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    runtime_dir = installer.layout.root / 'runtime'
    runtime_dir.mkdir(parents=True)
    for item in (portable, extractor, msvc):
        target = runtime_dir / item.filename
        if item is portable:
            target.write_bytes(b'p' * portable.size)
        elif item is extractor:
            target.write_bytes(b'e' * extractor.size)
        else:
            target.write_bytes(b'm' * msvc.size)
    weight = catalog.Artifact('weight', 100, hashlib.sha256(b'w' * 100).hexdigest())
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    plan = installer.space_plan([weight], capabilities=['t2i'])
    cached = portable.size + extractor.size + msvc.size
    assert plan['runtime']['state'] == 'partial'
    assert plan['runtime']['cachedBytes'] == cached
    assert plan['runtime']['remainingDownloadBytes'] == 0
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - cached
    assert plan['runtime']['longTermBytes'] == catalog.EXTRA_BYTES
    assert plan['totals']['newDownloadBytes'] == weight.size
    assert plan['totals']['longTermBytes'] == weight.size + catalog.EXTRA_BYTES
    assert plan['totals']['installPeakBytes'] == weight.size + catalog.EXTRA_BYTES - cached
    assert plan['totals']['cachedBytes'] == cached


def test_moss_space_plan_partial_runtime_cache_counts_remaining_archives(tmp_path, monkeypatch):
    import json

    from opendirector.local_h3 import modelscope

    portable, extractor, msvc = _small_runtime(monkeypatch)
    chunk = 1024 * 1024
    monkeypatch.setattr(modelscope, 'CHUNK_BYTES', chunk)
    installer = MossInstaller(tmp_path)
    runtime_dir = installer.layout.root / 'runtime'
    part = runtime_dir / (portable.filename + '.part')
    runtime_dir.mkdir(parents=True)
    with part.open('wb') as handle:
        handle.truncate(portable.size)
    part.with_name(part.name + '.json').write_text(json.dumps({
        'size': portable.size, 'sha256': portable.sha256,
        'done': [[0, 0, chunk - 1]]}), encoding='utf-8')
    weight = catalog.Artifact('weight', 100, hashlib.sha256(b'w' * 100).hexdigest())
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    plan = installer.space_plan([weight], capabilities=['t2i'])
    remaining_runtime = portable.size - chunk + extractor.size + msvc.size
    assert plan['runtime']['state'] == 'partial'
    assert plan['runtime']['cachedBytes'] == chunk
    assert plan['runtime']['remainingDownloadBytes'] == remaining_runtime
    assert plan['runtime']['reserveBytes'] == catalog.EXTRA_BYTES - chunk
    assert plan['totals']['newDownloadBytes'] == weight.size + remaining_runtime
    assert plan['totals']['installPeakBytes'] == weight.size + catalog.EXTRA_BYTES - chunk
    assert plan['totals']['longTermBytes'] == weight.size + catalog.EXTRA_BYTES


def test_moss_space_plan_runtime_ready_uses_actual_environment_occupancy(tmp_path, monkeypatch):
    installer = MossInstaller(tmp_path)
    ready_dir = installer.layout.root / 'runtime' / f'portable-{catalog.COMFYUI_VERSION}'
    ready_dir.mkdir(parents=True)
    (ready_dir / 'marker.bin').write_bytes(b'x' * 128)
    monkeypatch.setattr(installer, 'runtime_ready', lambda: True)
    weight = catalog.Artifact('weight', 100, hashlib.sha256(b'w' * 100).hexdigest())
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    plan = installer.space_plan([weight], capabilities=['t2i'])
    assert plan['runtime'] == {
        'ready': True, 'state': 'ready', 'cachedBytes': 128,
        'remainingDownloadBytes': 0, 'reserveBytes': 0, 'longTermBytes': 128,
    }
    assert plan['totals']['newDownloadBytes'] == weight.size
    assert plan['totals']['installPeakBytes'] == weight.size
    assert plan['totals']['longTermBytes'] == weight.size + 128


def test_moss_space_plan_deducts_verified_weight_cache(tmp_path, monkeypatch):
    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    weight = catalog.Artifact('cached', 100, hashlib.sha256(b'w' * 100).hexdigest())
    models = installer.layout.models
    (models / 'cached').parent.mkdir(parents=True, exist_ok=True)
    (models / weight.path).write_bytes(b'w' * 100)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    plan = installer.space_plan([weight], capabilities=['t2i'])
    runtime_download = portable.size + extractor.size + msvc.size
    assert weight.path in plan['verifiedArtifacts']
    assert plan['totals']['cachedBytes'] == weight.size
    assert plan['totals']['newDownloadBytes'] == runtime_download
    assert plan['totals']['longTermBytes'] == weight.size + catalog.EXTRA_BYTES
    assert plan['volumes'][0]['newDownloadBytes'] == runtime_download
    assert plan['volumes'][0]['longTermBytes'] == weight.size + catalog.EXTRA_BYTES


def test_moss_space_plan_low_space_split_volumes_reports_deficit(tmp_path, monkeypatch):
    from opendirector.local_h3 import hardware

    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    models = installer.layout.models
    monkeypatch.setattr(MossInstaller, 'platform_ok', True)
    monkeypatch.setattr(local_hardware, 'existing_parent', lambda path: SimpleNamespace(
        stat=lambda: SimpleNamespace(st_dev=2 if path == models else 1)))
    free_root = 100 * 1024 * 1024
    free_models = 50
    monkeypatch.setattr(local_hardware, 'disk_free_bytes',
                        lambda path: free_models if path == models else free_root)
    monkeypatch.setattr(hardware, 'volume_label',
                        lambda path: 'D:' if path == models else 'C:')
    weight = catalog.Artifact('weight', 100, hashlib.sha256(b'w' * 100).hexdigest())
    monkeypatch.setattr(installer, 'model_files', lambda *args, **kwargs: [weight])
    runtime_download = portable.size + extractor.size + msvc.size
    plan = installer.space_plan([weight], capabilities=['t2i'])
    root_volume, models_volume = plan['volumes']
    assert root_volume['volume'] == 'C:' and models_volume['volume'] == 'D:'
    assert root_volume['newDownloadBytes'] == runtime_download
    assert root_volume['installPeakBytes'] == catalog.EXTRA_BYTES
    assert root_volume['deficitBytes'] == 0
    assert models_volume['newDownloadBytes'] == weight.size
    assert models_volume['installPeakBytes'] == weight.size
    assert models_volume['deficitBytes'] == weight.size - free_models
    assert plan['totals']['deficitBytes'] == weight.size - free_models
    assert plan['ok'] is False
    with pytest.raises(LocalH3Error) as raised:
        installer.install(accept_license=True)
    assert raised.value.code == 'local_h3_space'
    assert raised.value.params['volume'] == 'D:'
    assert raised.value.params['requiredBytes'] == weight.size
    assert raised.value.params['freeBytes'] == free_models


def test_moss_space_plan_accelerated_toggle_and_api_shape(tmp_path, monkeypatch):
    from fastapi import FastAPI
    from fastapi.testclient import TestClient

    from opendirector_api.local_models import local_model_routes

    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    base = catalog.Artifact('base', 100, hashlib.sha256(b'b' * 100).hexdigest())
    lora = catalog.Artifact('lora', 25, hashlib.sha256(b'l' * 25).hexdigest())

    def model_files(capabilities=None, reference=False):
        return [base, lora] if capabilities and 'accelerated' in capabilities else [base]

    monkeypatch.setattr(installer, 'model_files', model_files)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    windows = SimpleNamespace(manager=SimpleNamespace(installer=installer))

    class Engines:
        @staticmethod
        def resolve(recipe_id):
            return windows, SimpleNamespace(capabilities=('t2i',), acceleration='available')

    app = FastAPI()
    app.include_router(local_model_routes(None, Engines(), windows))
    runtime_download = portable.size + extractor.size + msvc.size
    with TestClient(app) as client:
        plain = client.get('/api/local-models/recipes/moss-image-sft-comfyui/space',
                           params={'accelerated': 'false'})
        accelerated = client.get('/api/local-models/recipes/moss-image-sft-comfyui/space',
                                 params={'accelerated': 'true'})
    assert plain.status_code == accelerated.status_code == 200
    plain_plan = plain.json()
    accelerated_plan = accelerated.json()
    for plan in (plain_plan, accelerated_plan):
        assert set(plan) >= {
            'capabilities', 'installedCapabilities', 'verifiedArtifacts', 'runtime',
            'volumes', 'totals', 'ok',
        }
        assert set(plan['runtime']) == {
            'ready', 'state', 'cachedBytes', 'remainingDownloadBytes',
            'reserveBytes', 'longTermBytes',
        }
        assert set(plan['volumes'][0]) == {
            'volume', 'freeBytes', 'newDownloadBytes', 'longTermBytes',
            'installPeakBytes', 'cachedBytes', 'deficitBytes',
        }
        assert set(plan['totals']) == {
            'newDownloadBytes', 'longTermBytes', 'installPeakBytes',
            'cachedBytes', 'deficitBytes',
        }
        assert plan['ok'] is True
    assert plain_plan['capabilities'] == ['t2i']
    assert accelerated_plan['capabilities'] == ['t2i', 'accelerated']
    assert plain_plan['totals']['newDownloadBytes'] == base.size + runtime_download
    assert accelerated_plan['totals']['newDownloadBytes'] == base.size + lora.size + runtime_download
    assert accelerated_plan['totals']['longTermBytes'] == base.size + lora.size + catalog.EXTRA_BYTES
    assert plain_plan['totals']['longTermBytes'] == base.size + catalog.EXTRA_BYTES


def test_moss_space_plan_keeps_installed_lora_weights_in_long_term_usage(tmp_path, monkeypatch):
    import json

    portable, extractor, msvc = _small_runtime(monkeypatch)
    installer = MossInstaller(tmp_path)
    weight = catalog.Artifact('base', 100, hashlib.sha256(b'b' * 100).hexdigest())
    lora = catalog.Artifact('lora', 25, hashlib.sha256(b'l' * 25).hexdigest())
    monkeypatch.setattr(moss, 'LORA', lora)
    monkeypatch.setattr(installer, 'model_files', lambda capabilities=None, reference=False: (
        [weight, lora] if capabilities and 'accelerated' in capabilities else [weight]))
    models = installer.layout.models
    models.mkdir(parents=True)
    (models / weight.path).write_bytes(b'b' * weight.size)
    (models / lora.path).write_bytes(b'l' * lora.size)
    installer.layout.state.write_text(json.dumps({
        'enabledCapabilities': ['accelerated', 't2i'],
        'memoryProfile': 'int8',
    }), encoding='utf-8')
    monkeypatch.setattr(installer, 'runtime_ready', lambda: True)
    monkeypatch.setattr(local_hardware, 'disk_free_bytes', lambda _: 100 * 1024 * 1024)
    plan = installer.space_plan([weight], capabilities=['t2i'])
    assert plan['installedCapabilities'] == ['t2i', 'accelerated']
    assert plan['totals']['newDownloadBytes'] == 0
    assert plan['totals']['longTermBytes'] == weight.size + lora.size
    assert plan['volumes'][0]['cachedBytes'] == weight.size

def test_moss_download_falls_back_to_other_source_after_transfer_failure(tmp_path, monkeypatch):
    from opendirector.local_h3 import modelscope

    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    (tmp_path / 'download-sources.toml').write_text('[policy]\nmode="official-only"', encoding='utf-8')
    artifact = catalog.Artifact('vae/source-race.bin', 6, hashlib.sha256(b'weight').hexdigest())
    installer = MossInstaller(tmp_path / 'moss')
    monkeypatch.setattr(installer, 'model_files', lambda *args: [artifact])
    monkeypatch.setattr(installer, 'artifact_url', lambda item: moss.url(item))

    async def probe(client, url, size, timeout):
        return 300 if 'modelscope.cn' in url else 100

    attempts = []

    def transfer(client, url, destination, **kwargs):
        attempts.append(url)
        if 'modelscope.cn' in url:
            raise LocalH3Error('local_h3_download', path=artifact.path)
        destination.parent.mkdir(parents=True, exist_ok=True)
        destination.write_bytes(b'weight')
        return 'downloaded'

    monkeypatch.setattr(local_download_sources, 'artifact_probe', probe)
    monkeypatch.setattr(modelscope, 'download', transfer)
    result = installer.ensure_models()
    assert result[artifact.path] == 'downloaded'
    assert len(attempts) == 2
    assert 'modelscope.cn' in attempts[0]
    assert attempts[1].startswith('https://huggingface.co/')
    assert attempts[0] in local_download_sources.read_health(tmp_path / 'source-health.json')[0]


def test_comfy_framework_install_and_remove_are_independent_of_model_weights(tmp_path, monkeypatch):
    import time
    engine = engine_for(tmp_path)
    engines = LocalEngines(engine)
    installer = engine.manager.installer
    runtime = installer.layout.runtime
    runtime.mkdir(parents=True, exist_ok=True)
    ready = runtime / 'portable-ready'
    calls = []

    def ensure_runtime(progress=None):
        calls.append('install')
        ready.write_text('ready', encoding='utf-8')
        if progress:
            progress('installed')
        return catalog.COMFYUI_VERSION

    monkeypatch.setattr(installer, 'runtime_ready', lambda: ready.exists())
    monkeypatch.setattr(installer, 'ensure_runtime', ensure_runtime)
    installer.layout.models.mkdir(parents=True, exist_ok=True)
    sentinel = installer.layout.models / 'keep-weights.bin'
    sentinel.write_bytes(b'weights')
    readonly = runtime / 'readonly.bin'
    readonly.write_bytes(b'runtime')
    readonly.chmod(0o444)

    before = engines.frameworks()[0]
    assert before['id'] == 'comfyui-cuda' and before['supported']
    assert not before['installed']
    asyncio.run(engines.install_framework('comfyui-cuda'))
    deadline = time.monotonic() + 5
    while (engine.runtime_installing or not engines.frameworks()[0]['installed']) and time.monotonic() < deadline:
        time.sleep(0.01)
    installed = engines.frameworks()[0]
    assert installed['installed'] and not installed['installing']
    assert calls == ['install']
    asyncio.run(engines.install_framework('comfyui-cuda'))
    assert calls == ['install']

    after_remove = asyncio.run(engines.remove_framework('comfyui-cuda'))
    assert not after_remove['installed']
    assert not runtime.exists()
    assert sentinel.read_bytes() == b'weights'


def test_comfy_framework_install_reports_phase_progress_and_canonical_failure(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    marker = installer.layout.runtime / 'ready'
    started, release = threading.Event(), threading.Event()

    def ensure_source():
        installer.record_phase('extracting_environment', step='source',
                               milestone='package_downloaded', artifact='ComfyUI.7z')
        started.set()
        assert release.wait(3)
        raise LocalH3Error('local_h3_space', needed=4)

    monkeypatch.setattr(installer, 'runtime_ready', lambda: marker.exists())
    monkeypatch.setattr(installer, 'ensure_source', ensure_source)
    monkeypatch.setattr(installer, 'env_ready', lambda: True)
    asyncio.run(LocalEngines(engine).install_framework('comfyui-cuda'))
    try:
        assert started.wait(3)
        framework = LocalEngines(engine).frameworks()[0]
        assert framework['installing']
        progress = framework['progress']
        assert progress['phase'] == 'extracting_environment'
        assert progress['milestone'] == 'package_downloaded'
        assert progress['artifact'] == 'ComfyUI.7z'
        assert isinstance(progress['phaseStartedAt'], int)
        assert isinstance(progress['lastProgressAt'], int)
    finally:
        release.set()
    engine.runtime_worker.join(5)
    failed = LocalEngines(engine).frameworks()[0]
    assert failed['state'] == 'failed'
    assert failed['error'] == 'local_model_disk'
    assert failed['failureStage'] == 'extracting_environment'
    logs = asyncio.run(LocalEngines(engine).logs(moss.RECIPE_ID, '', (), ''))
    assert logs['options'][0]['error'] == 'local_model_disk'
    assert logs['parts']


def test_comfy_framework_remove_is_blocked_while_model_is_deploying(tmp_path, monkeypatch):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    runtime = installer.layout.runtime
    runtime.mkdir(parents=True, exist_ok=True)
    marker = runtime / 'marker'
    marker.write_bytes(b'in use')
    monkeypatch.setattr(installer, 'runtime_ready', lambda: True)
    engine.worker = SimpleNamespace(is_alive=lambda: True)
    with pytest.raises(ProjectError) as blocked:
        asyncio.run(LocalEngines(engine).remove_framework('comfyui-cuda'))
    assert blocked.value.code == 'local_framework_busy'
    assert marker.read_bytes() == b'in use'


@pytest.mark.parametrize('pids', ([4242], None))
def test_comfy_framework_remove_rejects_undetected_or_orphaned_processes(tmp_path, monkeypatch, pids):
    engine = engine_for(tmp_path)
    installer = engine.manager.installer
    runtime = installer.layout.runtime
    runtime.mkdir(parents=True, exist_ok=True)
    marker = runtime / 'marker'
    marker.write_bytes(b'in use')
    monkeypatch.setattr(installer, 'runtime_ready', lambda: True)
    monkeypatch.setattr(engine.manager.supervisor, 'running', lambda: None)
    monkeypatch.setattr(engine.manager.supervisor, 'pids_in', lambda path: pids)
    with pytest.raises(ProjectError) as blocked:
        asyncio.run(LocalEngines(engine).remove_framework('comfyui-cuda'))
    assert blocked.value.code == 'local_framework_busy'
    assert marker.read_bytes() == b'in use'


def test_comfy_framework_remove_clears_mixed_legacy_and_shared_runtimes(tmp_path, monkeypatch):
    from opendirector.application.providers.local_engines import H3ImageEngine
    from opendirector.local_h3.installer import shared_runtime
    from opendirector.local_h3.manager import LocalH3Manager
    from opendirector.local_h3.moss_runtime import H3ImageManager

    monkeypatch.delenv('OPENDIRECTOR_LOCAL_H3_ROOT', raising=False)
    legacy = tmp_path / 'local-h3' / 'runtime'
    (legacy / f'portable-{catalog.COMFYUI_VERSION}').mkdir(parents=True)
    managers = [LocalH3Manager(), MossManager(), H3ImageManager()]
    h3, moss, image = managers
    assert h3.layout.runtime == legacy
    assert moss.layout.runtime == image.layout.runtime == shared_runtime()
    for manager, runtime in ((h3, legacy), (moss, shared_runtime()), (image, shared_runtime())):
        runtime.mkdir(parents=True, exist_ok=True)
        (runtime / 'marker').write_text('runtime', encoding='utf-8')
        monkeypatch.setattr(manager.installer, 'runtime_ready',
                            lambda runtime=runtime: (runtime / 'marker').exists())
    host = SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'},
                           configs=ModelConfigs(tmp_path), busy=lambda _: False)
    engines = LocalEngines(ComfyEngine(h3, host), MossEngine(moss, host), H3ImageEngine(image, host))
    assert engines.frameworks()[0]['installed'] is True
    result = asyncio.run(engines.remove_framework('comfyui-cuda'))
    assert result['installed'] is False
    assert not legacy.exists() and not shared_runtime().exists()
