import asyncio
import json
import threading
import time
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from io import BytesIO
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from filelock import FileLock
from PIL import Image

from generation_helpers import command, new_project, settled
from test_creation_canvas_service import image_material
from test_creation_generation_service import anyio_backend  # noqa: F401
from opendirector.agent.tools import AgentTools
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.providers.local_engines import ComfyEngine, H3ImageEngine, LocalEngines, MossEngine
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.local_h3 import catalog, h3_image, modelscope
from opendirector.local_h3.client import ComfyUIClient
from opendirector.local_h3.errors import LocalH3Cancelled, LocalH3Error
from opendirector.domain.projects import ProjectError
from opendirector.local_h3.supervisor import Supervisor
from opendirector.local_h3.installer import Installer, MSVC_LIBRARIES, runtime_lock_path
from opendirector.local_h3.manager import LocalH3Manager
from opendirector.local_h3.moss_runtime import H3ImageManager, MossManager


pytestmark = pytest.mark.cpu


def test_concurrent_comfy_preparation_and_independent_removal(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    managers = [LocalH3Manager(), MossManager(), H3ImageManager()]
    calls = []

    def source(self):
        calls.append('checkout')
        self.layout.source.mkdir(parents=True, exist_ok=True)
        (self.layout.source / 'main.py').touch()
        (self.layout.source / 'comfyui_version.py').write_text(f'__version__ = "{catalog.COMFYUI_VERSION}"')
        return catalog.COMFYUI_VERSION

    def env(self):
        calls.append('env')
        self.layout.python.parent.mkdir(parents=True, exist_ok=True)
        self.layout.python.touch()
        for name in MSVC_LIBRARIES:
            self.layout.python.with_name(name).touch()
        (self.layout.portable / 'ready').touch()

    monkeypatch.setattr(Installer, 'ensure_source', source)
    monkeypatch.setattr(Installer, 'ensure_env', env)
    monkeypatch.setattr(Installer, 'ensure_models', lambda *a, **kw: None)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    with ThreadPoolExecutor(max_workers=3) as pool:
        jobs = [pool.submit(manager.installer.install, accept_license=True, capabilities=[cap])
                for manager, cap in zip(managers, ['t2v', 't2i', 'i2i'])]
        assert all(job.result().env_ready for job in jobs)
    assert calls == ['checkout', 'env']
    assert len({m.layout.python for m in managers}) == 1
    assert len({m.layout.user for m in managers}) == 3
    temporary_dirs = {m.layout.temporary_env()['TEMP'] for m in managers}
    assert len(temporary_dirs) == 3
    for original in managers:
        reopened = type(original)()
        assert reopened.layout.python == original.layout.python
        assert reopened.installer.runtime_ready()
    plan = managers[2].installer.space_plan(h3_image.ARTIFACTS)
    assert plan['runtime']['ready'] and plan['totals']['newDownloadBytes'] == 40_859_641_994
    managers[0].installer.uninstall(framework=True)
    assert managers[0].installer._enabled_capabilities() == set()
    assert managers[1].installer.runtime_ready()
    assert managers[2].installer._enabled_capabilities() == {'i2i'}
    managers[1].layout.python.with_name(MSVC_LIBRARIES[0]).unlink()
    peer_weight = managers[1].layout.models / 'retained.safetensors'
    peer_weight.parent.mkdir(parents=True, exist_ok=True)
    peer_weight.write_bytes(b'preserved')
    for active in ([41], None):
        monkeypatch.setattr(Supervisor, 'pids_in', staticmethod(lambda path: active))
        with pytest.raises(ProjectError) as damaged:
            managers[2].installer.install(accept_license=True, capabilities=['t2i'])
        assert damaged.value.code == 'local_runtime_in_use'
        assert calls == ['checkout', 'env']
    monkeypatch.setattr(Supervisor, 'pids_in', staticmethod(lambda path: []))
    managers[2].installer.install(accept_license=True, capabilities=['t2i'])
    assert MossManager().installer.install(accept_license=True, capabilities=['t2i']).env_ready
    assert calls == ['checkout', 'env'] * 2
    assert peer_weight.read_bytes() == b'preserved'
    original_python = managers[1].layout.python
    monkeypatch.setattr(catalog, 'COMFYUI_VERSION', '99.0.0')
    assert H3ImageManager().layout.runtime != managers[2].layout.runtime
    assert original_python.exists()


def test_stale_image_port_cannot_adopt_another_recipe(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    image, other = H3ImageManager(), MossManager()
    image.layout.ensure()
    image.layout.runtime_state.write_text(json.dumps({
        'pid': 36, 'port': 18388, 'models': str(image.layout.models),
    }))
    args = [str(image.layout.source / 'main.py'), '--models-directory', str(image.layout.models),
            '--user-directory', str(other.layout.user)]
    monkeypatch.setattr(httpx, 'get', lambda *a, **kw: httpx.Response(200, json={'system': {'argv': args}}))
    monkeypatch.setattr('opendirector.local_h3.supervisor._pid_on_port', lambda _: 36)
    assert image.supervisor.running() is None
    args[-1] = str(image.layout.user)
    assert image.supervisor.running().pid == 36


@pytest.mark.anyio
async def test_comfy_image_edit_persists_graph_result(tmp_path):
    project = new_project(tmp_path)
    store, pid, session = project
    configs = ModelConfigs(store.local.repository)
    url = 'http://127.0.0.1:18388'
    config = configs.save('image', url, h3_image.MODEL_ID, '', protocol='comfyui',
                          connection_type='self_hosted', local_capabilities=['t2i', 'i2i'])
    manager = CreationGeneration(store, configs)
    adapter = manager.provider.comfy_image
    host = SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'}, configs=configs, busy=lambda _: False)
    manager.local_engines = LocalEngines(H3ImageEngine(adapter.manager, host))
    _, asset = image_material(project, 'car')
    assert config['inputRules']['maxImages'] > 0
    output = BytesIO()
    Image.new('RGB', (2048, 2048), 'red').save(output, 'PNG')
    requests = []

    def handle(request):
        requests.append(request.url.path)
        if request.url.path == '/upload/image':
            assert b'\x89PNG' in request.content
            return httpx.Response(200, json={'name': 'original.png'})
        if request.url.path == '/prompt':
            graph = json.loads(request.content)['prompt']
            if requests.count('/prompt') == 1:
                ref, slot = graph['4']['inputs']['images.image_1']
                assert graph[ref]['inputs']['image'] == 'original.png' and slot == 0
            else:
                assert 'images.image_1' not in graph['4']['inputs']
                assert graph['4']['inputs']['prompt'] == 'A red car'
            assert graph['6']['inputs']['steps'] == 6
            return httpx.Response(200, json={'prompt_id': 'edit'})
        if request.url.path == '/history/edit':
            return httpx.Response(200, json={'edit': {'status': {'completed': True},
                'outputs': {'8': {'images': [{'type': 'output', 'filename': 'result.png'}]}}}})
        return httpx.Response(200, content=output.getvalue())

    async with httpx.AsyncClient(transport=httpx.MockTransport(handle)) as client:
        adapter.manager.client = lambda: ComfyUIClient(url, client=client)
        request = command(project, config, references=[asset.id], prompt='Paint the car red')
        assert (await manager.execute(request, session=session)).status == 'accepted'
        await settled(manager)
        arguments = command(project, config, prompt='A red car').model_dump(
            mode='json', include={'type', 'payload', 'expectedVersions'})
        receipt = await AgentTools(store, manager, configs).execute(
            pid, uuid4(), session, 'generate', 'execute_command', arguments, [], None)
        assert receipt['status'] == 'accepted', receipt
        await settled(manager)
        await manager.close()
    edit, job = store.snapshot(pid).jobs
    assert edit.status == 'succeeded' and edit.adopted, edit.errorDetails
    assert job.status == 'succeeded', job.errorDetails
    assert job.inputSnapshot.model.localRecipeId == 'comfyui-h3-image'
    assert job.adopted and job.asset.assetId == store.snapshot(pid).assets[-1].id
    assert requests == ['/upload/image', '/prompt', '/history/edit', '/view', '/prompt', '/history/edit', '/view']


@pytest.mark.parametrize('private', [False, True])
def test_relocate_preserves_comfy_runtime_choice(tmp_path, monkeypatch, private):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'app'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'old'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    if private:
        Installer(tmp_path / 'old').layout.portable.mkdir(parents=True)
    manager = LocalH3Manager()
    manager.layout.ensure()
    original = manager.layout.python
    original.parent.mkdir(parents=True, exist_ok=True)
    original.touch()
    target = tmp_path / 'new'
    manager.relocate(str(target))
    assert manager.layout.python.is_file()
    if private:
        assert manager.layout.shared is None
        assert manager.layout.python.is_relative_to(target)
    else:
        assert manager.layout.python == original == MossManager().layout.python


@pytest.mark.parametrize(('supported', 'code'), [(False, 'local_h3_platform'), (True, 'local_h3_not_installed')])
def test_fresh_shared_start_does_not_create_runtime(tmp_path, monkeypatch, supported, code):
    monkeypatch.setenv('OPENDIRECTOR_ROOT', str(tmp_path / 'data'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path / 'models'))
    monkeypatch.setattr(Installer, 'platform_ok', supported)
    manager = LocalH3Manager()
    assert manager.layout.shared and not manager.layout.runtime.exists()
    with pytest.raises(LocalH3Error) as error:
        manager.start()
    assert error.value.code == code
    assert not manager.layout.runtime.exists()


def test_shared_runtime_lock_wait_honors_cancel(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    manager = LocalH3Manager()
    runtime = manager.layout.runtime
    runtime.mkdir(parents=True, exist_ok=True)
    held = FileLock(str(runtime_lock_path(manager.layout)))
    held.acquire()
    source_called = []
    monkeypatch.setattr(Installer, 'ensure_source',
                        lambda self: source_called.append(1) or catalog.COMFYUI_VERSION)
    monkeypatch.setattr(Installer, 'ensure_env', lambda self: None)
    cancel = threading.Event()
    started = threading.Event()
    result = {}

    def run():
        started.set()
        try:
            manager.installer.install(accept_license=True, capabilities=['t2v'], cancel=cancel)
        except BaseException as error:
            result['error'] = error

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    try:
        assert started.wait(2)
        time.sleep(0.1)
        cancel.set()
        worker.join(2)
        assert not worker.is_alive()
    finally:
        held.release()
        worker.join(2)
    assert isinstance(result.get('error'), LocalH3Cancelled)
    assert source_called == []


def test_shared_runtime_partials_ignored_by_peer_status_and_removal(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    downloading = LocalH3Manager()
    peer = MossManager()
    assert downloading.layout.shared == peer.layout.shared is not None
    runtime = downloading.layout.runtime
    artifact = catalog.RUNTIME_ARTIFACTS[0]
    partial = runtime / (artifact.filename + '.part')
    sidecar = partial.with_name(partial.name + '.json')
    started = threading.Event()
    release = threading.Event()
    result = {}

    def source(self):
        partial.parent.mkdir(parents=True, exist_ok=True)
        partial.write_bytes(b'shared-runtime-partial')
        sidecar.write_text(json.dumps({
            'size': artifact.size, 'sha256': artifact.sha256, 'done': []}), encoding='utf-8')
        started.set()
        while not release.is_set():
            time.sleep(0.01)
        raise LocalH3Cancelled()

    monkeypatch.setattr(Installer, 'ensure_source', source)

    def download():
        try:
            downloading.installer.install(accept_license=True, capabilities=['t2v'])
        except BaseException as error:
            result['error'] = error

    worker = threading.Thread(target=download, daemon=True)
    worker.start()
    try:
        assert started.wait(2)
        assert downloading.installer.status().runtime_partial_bytes == 0
        assert peer.installer.status().runtime_partial_bytes == 0
        peer.installer.uninstall(framework=True)
        assert partial.read_bytes() == b'shared-runtime-partial' and sidecar.is_file()
        peer.installer.uninstall()
        assert partial.read_bytes() == b'shared-runtime-partial' and sidecar.is_file()
    finally:
        release.set()
        worker.join(5)
    assert isinstance(result.get('error'), LocalH3Cancelled)
    assert partial.read_bytes() == b'shared-runtime-partial' and sidecar.is_file()

    private = Installer(tmp_path / 'private')
    private.layout.ensure()
    private_partial = private.layout.runtime / (artifact.filename + '.part')
    private_partial.parent.mkdir(parents=True, exist_ok=True)
    private_partial.write_bytes(b'private-runtime-partial')
    private_partial.with_name(private_partial.name + '.json').write_text('{}', encoding='utf-8')
    assert private.status().runtime_partial_bytes == len(b'private-runtime-partial')
    private.uninstall(framework=True)
    assert not private_partial.exists()
    assert not private_partial.with_name(private_partial.name + '.json').exists()


def test_shared_start_lock_wait_honors_cancel(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    manager = LocalH3Manager()
    runtime = manager.layout.runtime
    runtime.mkdir(parents=True, exist_ok=True)
    starts = []
    monkeypatch.setattr(manager.supervisor, '_start',
                        lambda *args, **kwargs: starts.append((args, kwargs)))
    preset = threading.Event()
    preset.set()
    with pytest.raises(LocalH3Cancelled):
        manager.supervisor.start(cancel=preset)
    manager.installer.cancel_event = preset
    try:
        with pytest.raises(LocalH3Cancelled):
            manager.supervisor.start()
    finally:
        manager.installer.cancel_event = None
    held = FileLock(str(runtime_lock_path(manager.layout)))
    held.acquire()
    cancel = threading.Event()
    result = {}

    def run():
        try:
            manager.supervisor.start(cancel=cancel)
        except BaseException as error:
            result['error'] = error

    worker = threading.Thread(target=run, daemon=True)
    worker.start()
    try:
        time.sleep(0.15)
        assert worker.is_alive()
        cancel.set()
        worker.join(2)
        assert not worker.is_alive()
    finally:
        held.release()
        worker.join(2)
    assert isinstance(result.get('error'), LocalH3Cancelled)
    assert starts == []


def test_shared_start_checks_cancel_before_spawn(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    manager = LocalH3Manager()
    manager.layout.runtime.mkdir(parents=True, exist_ok=True)
    cancel = threading.Event()
    spawned = []

    def status(*args, **kwargs):
        cancel.set()
        return SimpleNamespace(installed=True)

    monkeypatch.setattr(manager.installer, 'status', status)
    import opendirector.local_h3.supervisor as supervisor_module
    monkeypatch.setattr(supervisor_module.subprocess, 'Popen',
                        lambda *args, **kwargs: spawned.append((args, kwargs)))
    with pytest.raises(LocalH3Cancelled):
        manager.supervisor.start(timeout=1, cancel=cancel)
    assert spawned == []


def test_removed_and_peer_engines_ignore_peer_shared_runtime_partial(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    downloading = MossManager()
    peer_h3 = LocalH3Manager()
    peer_image = H3ImageManager()
    assert downloading.layout.shared == peer_h3.layout.shared == peer_image.layout.shared is not None
    for manager in (peer_h3, peer_image):
        manager.layout.ensure()
    peer_h3.layout.state.write_text(json.dumps({'step': 'source', 'artifact': 'stale'}), encoding='utf-8')
    peer_image.layout.state.write_text(json.dumps({
        'step': 'source', 'artifact': 'stale', 'enabledCapabilities': []}), encoding='utf-8')
    artifact = catalog.RUNTIME_ARTIFACTS[0]
    partial = downloading.layout.runtime / (artifact.filename + '.part')
    sidecar = partial.with_name(partial.name + '.json')
    started = threading.Event()
    release = threading.Event()
    result = {}
    host = SimpleNamespace(device={'platform': 'Windows', 'arch': 'AMD64'},
                           configs=ModelConfigs(tmp_path / 'configs'), busy=lambda _: False)

    def source(self):
        partial.parent.mkdir(parents=True, exist_ok=True)
        partial.write_bytes(b'shared-runtime-partial')
        sidecar.write_text(json.dumps({
            'size': artifact.size, 'sha256': artifact.sha256, 'done': []}), encoding='utf-8')
        started.set()
        while not release.is_set():
            time.sleep(0.01)
        raise LocalH3Cancelled()

    monkeypatch.setattr(Installer, 'ensure_source', source)

    def download():
        try:
            downloading.installer.install(accept_license=True, capabilities=['t2i'])
        except BaseException as error:
            result['error'] = error

    worker = threading.Thread(target=download, daemon=True)
    worker.start()
    try:
        assert started.wait(2)
        own = downloading.installer.interrupted_progress()
        assert own and own['step'] == 'package' and own['artifact'] == artifact.filename
        assert peer_h3.installer.interrupted_progress() is None
        assert peer_image.installer.interrupted_progress() is None
        assert asyncio.run(ComfyEngine(peer_h3, host).deployment('comfyui-h3-lite')) is None
        assert asyncio.run(H3ImageEngine(peer_image, host).deployment(h3_image.RECIPE_ID)) is None
        peer_h3.installer.clear_interrupted()
        cleared = json.loads(peer_h3.layout.state.read_text(encoding='utf-8'))
        assert not {'step', 'artifact', 'downloaded', 'total', 'percent'} & set(cleared)
        assert peer_h3.installer.interrupted_progress() is None
    finally:
        release.set()
        worker.join(5)
    assert isinstance(result.get('error'), LocalH3Cancelled)
    assert partial.is_file() and sidecar.is_file()
    downloading.installer.uninstall(framework=True)
    assert partial.is_file() and sidecar.is_file()
    assert downloading.installer.interrupted_progress() is None
    assert asyncio.run(MossEngine(downloading, host).deployment('moss-image-sft-comfyui')) is None

def _shared_managers(tmp_path, monkeypatch):
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_MODELS_ROOT', str(tmp_path))
    monkeypatch.setenv('OPENDIRECTOR_LOCAL_H3_ROOT', str(tmp_path / 'video'))
    monkeypatch.setenv('HF_HUB_CACHE', str(tmp_path / 'weights'))
    monkeypatch.setattr(Installer, 'platform_ok', True)
    owner, peer = LocalH3Manager(), MossManager()
    assert owner.layout.shared == peer.layout.shared is not None
    return owner, peer


def _shared_runtime_partial(runtime):
    artifact = catalog.RUNTIME_ARTIFACTS[0]
    partial = runtime / (artifact.filename + '.part')
    partial.parent.mkdir(parents=True, exist_ok=True)
    with partial.open('wb') as stream:
        stream.truncate(artifact.size)
    chunk = min(modelscope.CHUNK_BYTES, artifact.size)
    partial.with_name(partial.name + '.json').write_text(json.dumps({
        'size': artifact.size, 'sha256': artifact.sha256,
        'done': [[0, 0, chunk - 1]],
    }), encoding='utf-8')
    return artifact, partial


def _interrupted_state(manager, frozen, capabilities):
    manager.layout.ensure()
    manager.layout.state.write_text(json.dumps({
        'interrupted': True,
        'interruptedProgress': frozen,
        'step': 'source',
        'enabledCapabilities': capabilities,
    }), encoding='utf-8')


@pytest.mark.parametrize('marker', [None, '{broken', json.dumps({'root': 5}),
                                    json.dumps({'root': '/elsewhere/shared'})])
def test_shared_runtime_partial_requires_matching_owner_marker(tmp_path, monkeypatch, marker):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    artifact, partial = _shared_runtime_partial(owner.layout.runtime)
    if marker is not None:
        (owner.layout.runtime / 'runtime-owner.json').write_text(marker, encoding='utf-8')
    frozen_owner = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'owner-frozen.bin',
                    'completedBytes': 11, 'totalBytes': 22, 'percent': 50}
    frozen_peer = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'peer-frozen.bin',
                   'completedBytes': 3, 'totalBytes': 4, 'percent': 75}
    _interrupted_state(owner, frozen_owner, ['t2v'])
    _interrupted_state(peer, frozen_peer, ['t2i'])
    assert owner.installer.interrupted_progress() == frozen_owner
    assert peer.installer.interrupted_progress() == frozen_peer
    assert partial.is_file()


def test_shared_runtime_owner_write_failure_reports_frozen_snapshot(tmp_path, monkeypatch):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    artifact, partial = _shared_runtime_partial(owner.layout.runtime)
    marker = owner.layout.runtime / 'runtime-owner.json'
    marker.write_text(json.dumps({'root': str(owner.layout.root)}), encoding='utf-8')
    real_write_text = Path.write_text

    def fail_marker(path, data, *args, **kwargs):
        if path.name == 'runtime-owner.json.tmp':
            raise OSError('read only')
        return real_write_text(path, data, *args, **kwargs)

    monkeypatch.setattr(Path, 'write_text', fail_marker)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    called = []

    def source(self):
        called.append(1)
        raise LocalH3Cancelled()

    monkeypatch.setattr(Installer, 'ensure_source', source)
    with pytest.raises(LocalH3Error) as error:
        owner.installer.install(accept_license=True, capabilities=['t2v'], cancel=threading.Event())
    assert error.value.code == 'local_h3_source'
    assert called == []
    assert not marker.exists()
    assert owner.installer._runtime_owner_failed
    assert owner.installer._runtime_owner_invalid_path.exists()
    frozen_owner = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'owner-frozen.bin',
                    'completedBytes': 11, 'totalBytes': 22, 'percent': 50}
    _interrupted_state(owner, frozen_owner, ['t2v'])
    assert owner.installer.interrupted_progress() == frozen_owner
    assert partial.is_file()
    assert owner.installer.interrupted_progress().get('artifact') != artifact.filename


def test_shared_runtime_owner_invalidation_failure_stops_before_source(tmp_path, monkeypatch):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    artifact, partial = _shared_runtime_partial(owner.layout.runtime)
    marker = owner.layout.runtime / 'runtime-owner.json'
    old_marker = json.dumps({'root': str(owner.layout.root)})
    marker.write_text(old_marker, encoding='utf-8')
    frozen_owner = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'owner-frozen.bin',
                    'completedBytes': 11, 'totalBytes': 22, 'percent': 50}
    _interrupted_state(owner, frozen_owner, ['t2v'])
    real_replace = Path.replace
    real_unlink = Path.unlink

    def fail_replace(path, target):
        if path.name == 'runtime-owner.json.tmp':
            raise OSError('marker locked')
        return real_replace(path, target)

    def fail_unlink(path, *args, **kwargs):
        if path.name == 'runtime-owner.json':
            raise OSError('marker locked')
        return real_unlink(path, *args, **kwargs)

    monkeypatch.setattr(Path, 'replace', fail_replace)
    monkeypatch.setattr(Path, 'unlink', fail_unlink)
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    called = []

    def source(self):
        called.append(1)
        raise LocalH3Cancelled()

    monkeypatch.setattr(Installer, 'ensure_source', source)
    before_sidecar = partial.with_name(partial.name + '.json').read_text(encoding='utf-8')
    with pytest.raises(LocalH3Error) as error:
        peer.installer.install(accept_license=True, capabilities=['t2i'], cancel=threading.Event())
    assert error.value.code == 'local_h3_source'
    assert called == []
    assert marker.read_text(encoding='utf-8') == old_marker
    assert partial.stat().st_size > 0
    assert partial.with_name(partial.name + '.json').read_text(encoding='utf-8') == before_sidecar
    assert peer.installer._runtime_owner_failed
    assert peer.installer._runtime_owner_invalid_path.exists()
    sidecar = partial.with_name(partial.name + '.json')
    meta = json.loads(sidecar.read_text(encoding='utf-8'))
    meta['done'].append([1, modelscope.CHUNK_BYTES,
                         min(2 * modelscope.CHUNK_BYTES, artifact.size) - 1])
    sidecar.write_text(json.dumps(meta), encoding='utf-8')
    reopened_owner = LocalH3Manager()
    assert reopened_owner.installer.interrupted_progress() == frozen_owner
    assert partial.is_file()


def test_shared_runtime_owner_clear_failure_aborts_before_weights(tmp_path, monkeypatch):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    marker = owner.layout.runtime / 'runtime-owner.json'
    real_unlink = Path.unlink

    def fail_unlink(path, *args, **kwargs):
        if path.name == 'runtime-owner.json':
            raise OSError('marker locked')
        return real_unlink(path, *args, **kwargs)

    def source(self):
        self.layout.source.mkdir(parents=True, exist_ok=True)
        (self.layout.source / 'main.py').touch()
        (self.layout.source / 'comfyui_version.py').write_text(
            f'__version__ = "{catalog.COMFYUI_VERSION}"', encoding='utf-8')
        return catalog.COMFYUI_VERSION

    def env(self):
        self.layout.python.parent.mkdir(parents=True, exist_ok=True)
        self.layout.python.touch()
        for name in MSVC_LIBRARIES:
            self.layout.python.with_name(name).touch()
        (self.layout.portable / 'ready').touch()

    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)
    monkeypatch.setattr(Installer, 'ensure_source', source)
    monkeypatch.setattr(Installer, 'ensure_env', env)
    weights = []
    monkeypatch.setattr(Installer, 'ensure_models', lambda *args, **kwargs: weights.append(1))
    with monkeypatch.context() as patch:
        patch.setattr(Path, 'unlink', fail_unlink)
        with pytest.raises(LocalH3Error) as error:
            owner.installer.install(accept_license=True, capabilities=['t2v'], cancel=threading.Event())
    assert error.value.code == 'local_h3_source'
    assert marker.exists() and owner.installer._runtime_owner_invalid_path.exists()
    assert owner.installer._runtime_owner_failed
    assert weights == []
    owner.installer.install(accept_license=True, capabilities=['t2v'], cancel=threading.Event())
    assert owner.installer.runtime_ready()
    assert not marker.exists() and not owner.installer._runtime_owner_invalid_path.exists()
    assert weights == [1]


def test_shared_runtime_partial_owner_only_after_reopen_with_both_interrupted(tmp_path, monkeypatch):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    artifact, partial = _shared_runtime_partial(owner.layout.runtime)
    (owner.layout.runtime / 'runtime-owner.json').write_text(
        json.dumps({'root': str(owner.layout.root)}), encoding='utf-8')
    frozen_owner = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'owner-frozen.bin',
                    'completedBytes': 11, 'totalBytes': 22, 'percent': 50}
    frozen_peer = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'peer-frozen.bin',
                   'completedBytes': 3, 'totalBytes': 4, 'percent': 75}
    _interrupted_state(owner, frozen_owner, ['t2v'])
    _interrupted_state(peer, frozen_peer, ['t2i'])
    reopened_owner, reopened_peer = LocalH3Manager(), MossManager()
    owner_progress = reopened_owner.installer.interrupted_progress()
    assert owner_progress and owner_progress['artifact'] == artifact.filename
    assert owner_progress['completedBytes'] > 0
    assert owner_progress['totalBytes'] == artifact.size
    assert reopened_peer.installer.interrupted_progress() == frozen_peer
    assert frozen_owner != frozen_peer and partial.is_file()


def test_reopened_owner_ignores_peer_growth_after_owner_transfer(tmp_path, monkeypatch):
    owner, peer = _shared_managers(tmp_path, monkeypatch)
    artifact, partial = _shared_runtime_partial(owner.layout.runtime)
    marker = owner.layout.runtime / 'runtime-owner.json'
    marker.write_text(json.dumps({'root': str(owner.layout.root)}), encoding='utf-8')
    frozen_owner = {'step': 'package', 'phase': 'downloading_package', 'artifact': 'owner-frozen.bin',
                    'completedBytes': 11, 'totalBytes': 22, 'percent': 50}
    _interrupted_state(owner, frozen_owner, ['t2v'])
    monkeypatch.setattr('opendirector.local_h3.installer.require_space', lambda *args: None)

    def source(self):
        sidecar = partial.with_name(partial.name + '.json')
        meta = json.loads(sidecar.read_text(encoding='utf-8'))
        meta['done'].append([1, modelscope.CHUNK_BYTES,
                             min(2 * modelscope.CHUNK_BYTES, artifact.size) - 1])
        sidecar.write_text(json.dumps(meta), encoding='utf-8')
        raise LocalH3Cancelled()

    monkeypatch.setattr(Installer, 'ensure_source', source)
    with pytest.raises(LocalH3Cancelled):
        peer.installer.install(accept_license=True, capabilities=['t2i'], cancel=threading.Event())
    assert json.loads(marker.read_text(encoding='utf-8'))['root'] == str(peer.layout.root)
    reopened_owner, reopened_peer = LocalH3Manager(), MossManager()
    assert reopened_owner.installer.interrupted_progress() == frozen_owner
    peer_progress = reopened_peer.installer.interrupted_progress()
    assert peer_progress and peer_progress['artifact'] == artifact.filename
    assert peer_progress['completedBytes'] > modelscope.CHUNK_BYTES
    assert partial.is_file()
