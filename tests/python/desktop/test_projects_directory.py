"""Desktop project-root override stays separate from model/state storage."""

from pathlib import Path
from threading import Event
import json
import os
import subprocess
import sys
import urllib.request
from uuid import uuid4

from fastapi.testclient import TestClient
import pytest

from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.app_settings import AppSettings
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.legacy_migration import LegacyMigration
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector_api.desktop import Initialize
from opendirector_api.main import create_app


pytestmark = pytest.mark.cpu


def create_project(projects, name):
    project_id = uuid4()
    receipt = projects.execute(parse_command(dict(
        type='project.create', projectId=project_id, commandId=uuid4(), payload={'name': name})))
    assert receipt.status == 'applied'
    return project_id


def test_custom_projects_root_keeps_state_and_old_projects_in_place(tmp_path):
    data = tmp_path / 'data'
    custom = tmp_path / 'custom'
    custom.mkdir()
    base = LocalProjects(data)
    old = CreationProjects(base)
    old_id = create_project(old, 'Default project')
    original_snapshot = old.snapshot(old_id)
    original_manifest = base.root / str(old_id) / 'project.json'
    original_before = original_manifest.read_bytes()
    model = ModelConfigs(data).save('image', 'https://example.test/v1', 'fixture-model', 'fixture-key')
    AppSettings(data).update({'removeWatermark': True})

    local = LocalProjects(data, projects_root=custom)
    assert local.repository == data.resolve()
    assert local.state_dir == data.resolve() / '.opendirector'
    assert local.root == custom.resolve()
    current = CreationProjects(local)
    new_id = create_project(current, 'Custom project')

    assert [item['name'] for item in current.list_projects()['projects']] == ['Custom project']
    assert [item['name'] for item in old.list_projects()['projects']] == ['Default project']
    assert (base.root / str(old_id)).is_dir()
    assert not (local.root / str(old_id)).exists()
    assert (local.root / str(new_id)).is_dir()
    assert not (base.root / str(new_id)).exists()
    assert not (local.root / '.opendirector').exists()
    assert ModelConfigs(local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
    assert AppSettings(local.repository).get()['removeWatermark'] is True
    assert (data / '.opendirector/models.json').is_file()
    assert (data / '.opendirector/settings.json').is_file()

    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4()),
               'Content-Type': 'application/json'}
    with TestClient(create_app(local)) as client:
        listed = client.get('/api/creation/projects', headers={'X-OpenDirector-Request': '1'}).json()
        assert [item['name'] for item in listed['projects']] == ['Custom project']
        api_id = uuid4()
        response = client.post(
            f'/api/creation/projects/{api_id}/commands', headers=headers,
            json={'commandId': str(uuid4()), 'projectId': str(api_id), 'type': 'project.create',
                  'expectedVersions': [], 'payload': {'name': 'API custom project'}})
        assert response.status_code == 200, response.text
        assert (local.root / str(api_id) / 'project.json').is_file()
        assert not (base.root / str(api_id)).exists()

    reopened_headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}
    with TestClient(create_app(LocalProjects(data))) as client:
        reopened = client.post(f'/api/creation/projects/{old_id}/open', headers=reopened_headers)
        assert reopened.status_code == 200, reopened.text
        assert reopened.json()['project']['id'] == str(old_id)
        models = client.get('/api/model-configs', headers={'X-OpenDirector-Request': '1'})
        assert models.status_code == 200
        assert [(item['id'], item['url'], item['modelId']) for item in models.json()] == [
            (model['id'], 'https://example.test/v1', 'fixture-model')]
        settings = client.get('/api/settings', headers={'X-OpenDirector-Request': '1'})
        assert settings.status_code == 200
        assert settings.json()['removeWatermark'] is True

    assert original_manifest.read_bytes() == original_before
    assert CreationProjects(LocalProjects(data)).snapshot(old_id) == original_snapshot
    assert ModelConfigs(data).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
    assert AppSettings(data).get()['removeWatermark'] is True
    assert (base.root / str(old_id) / 'project.json').is_file()
    assert not (base.root / str(new_id)).exists()
    assert (local.root / str(new_id) / 'project.json').is_file()
    assert not (local.root / str(old_id)).exists()
    assert not (local.root / '.opendirector').exists()
    assert (data / '.opendirector/models.json').is_file()
    assert (data / '.opendirector/settings.json').is_file()


def _restart_installation_folders():
    import opendirector.installation as installation
    from opendirector.installation import startup_choice

    installation._host_folders = None
    startup_choice.cache_clear()


def _assert_no_project_state(folder):
    for name in ('catalog.sqlite3', 'catalog.lock', 'models.json', 'settings.json'):
        assert not (folder / '.opendirector' / name).exists()


def _stable_folder(snapshot):
    stable = {key: value for key, value in snapshot.items() if key != 'disk'}
    if isinstance(snapshot.get('disk'), dict):
        stable['disk'] = {key: value for key, value in snapshot['disk'].items() if key != 'freeBytes'}
    return stable


def test_live_shared_folder_switch_preserves_desktop_projects_override(tmp_path, monkeypatch):
    import opendirector.installation as installation

    pref = tmp_path / 'pref'
    pref.mkdir()
    shared = tmp_path / 'shared'
    shared.mkdir()
    custom = tmp_path / 'custom'
    custom.mkdir()
    new = tmp_path / 'new'
    new.mkdir()
    preference = pref / 'project-location.json'
    preference.write_text(json.dumps({'initialize': str(shared)}), encoding='utf-8')
    preference_before = preference.read_bytes()
    monkeypatch.setenv('OPENDIRECTOR_DESKTOP_DATA', str(pref))
    monkeypatch.delenv('OPENDIRECTOR_ROOT', raising=False)
    monkeypatch.setattr(installation, '_host_folders', None)
    local = LocalProjects(installation.data_root(), projects_root=custom)
    model = ModelConfigs(local.repository).save(
        'image', 'https://example.test/v1', 'fixture-model', 'fixture-key')
    AppSettings(local.repository).update({'removeWatermark': True})
    app = create_app(local)
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4()),
               'Content-Type': 'application/json'}
    with TestClient(app, headers={'X-OpenDirector-Request': '1'}) as client:
        project_id = uuid4()
        response = client.post(
            f'/api/creation/projects/{project_id}/commands', headers=headers,
            json={'commandId': str(uuid4()), 'projectId': str(project_id), 'type': 'project.create',
                  'expectedVersions': [], 'payload': {'name': 'Override survives live switch'}})
        assert response.status_code == 200, response.text
        initial = client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']
        assert initial['current'] == str(shared.resolve())
        assert initial['projectsRoot'] == str(custom.resolve())
        assert initial['stateRoot'] == str(local.repository)
        initial_state = _stable_folder(initial)

        other_session = str(uuid4())
        with local.lease_db_write() as db:
            local.acquire_edit_lease(db, {'id': str(project_id), 'path': 'work'},
                                     other_session, page_id=str(uuid4()))
        blocked = client.put('/api/settings/folders',
                             json={'key': 'OPENDIRECTOR_ROOT', 'path': str(new)}, headers=headers)
        assert blocked.status_code == 409, blocked.text
        assert blocked.json()['code'] == 'folder_busy'
        with local.lease_db_read() as db:
            assert local.editor(db, str(project_id))['id'] == other_session
        assert preference.read_bytes() == preference_before
        unchanged = client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']
        assert _stable_folder(unchanged) == initial_state
        assert app.state.project_store is local
        _assert_no_project_state(new)
        assert local.release(other_session) == str(project_id)

        with monkeypatch.context() as patch:
            patch.setitem(app.state.local_models.tasks, 'busy', object())
            for key in ('OPENDIRECTOR_ROOT', 'HF_HOME'):
                busy = client.put('/api/settings/folders',
                                  json={'key': key, 'path': str(new)}, headers=headers)
                assert busy.status_code == 409, busy.text
                assert busy.json()['code'] == 'folder_busy'
        assert preference.read_bytes() == preference_before
        assert _stable_folder(client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']) == initial_state
        assert app.state.project_store is local
        _assert_no_project_state(new)

        switched = client.put('/api/settings/folders', json={'key': 'OPENDIRECTOR_ROOT', 'path': str(new)},
                              headers=headers)
        assert switched.status_code == 200, switched.text
        snapshot = switched.json()['OPENDIRECTOR_ROOT']
        assert snapshot['current'] == str(new.resolve())
        assert snapshot['projectsRoot'] == str(custom.resolve())
        assert snapshot['stateRoot'] == str(local.repository)
        store = app.state.project_store
        assert store is not local
        assert store.root == custom.resolve()
        assert store.default_root == new.resolve() / 'projects'
        assert store.state_dir == local.repository / '.opendirector'
        assert (custom / str(project_id) / 'project.json').is_file()
        assert not (new / 'projects' / str(project_id)).exists()
        _assert_no_project_state(new)
        assert (local.repository / '.opendirector' / 'models.json').is_file()
        assert (local.repository / '.opendirector' / 'settings.json').is_file()
        assert ModelConfigs(local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
        assert AppSettings(local.repository).get()['removeWatermark'] is True
        saved = json.loads(preference.read_text(encoding='utf-8'))
        saved_root = saved['initialize'] if isinstance(saved, dict) else saved
        assert Path(saved_root).resolve() == new.resolve()
        assert client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']['current'] == str(new.resolve())

    _restart_installation_folders()
    restarted_local = LocalProjects(installation.data_root(), projects_root=custom)
    assert restarted_local.repository == local.repository
    assert restarted_local.root == custom.resolve()
    assert restarted_local.default_root == new.resolve() / 'projects'
    assert restarted_local.state_dir == local.repository / '.opendirector'
    with TestClient(create_app(restarted_local), headers={'X-OpenDirector-Request': '1'}) as client:
        restarted = client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']
        assert restarted['current'] == str(new.resolve())
        assert restarted['projectsRoot'] == str(custom.resolve())
        assert restarted['stateRoot'] == str(local.repository)
        listed = client.get('/api/creation/projects').json()['projects']
        assert [item['id'] for item in listed] == [str(project_id)]
        models = client.get('/api/model-configs').json()
        assert [(item['id'], item['url'], item['modelId']) for item in models] == [
            (model['id'], 'https://example.test/v1', 'fixture-model')]
        assert client.get('/api/settings').json()['removeWatermark'] is True
    assert (custom / str(project_id) / 'project.json').is_file()
    assert not (new / 'projects' / str(project_id)).exists()
    _assert_no_project_state(new)

    _restart_installation_folders()
    restored_local = LocalProjects(installation.data_root())
    assert restored_local.repository == local.repository
    assert restored_local.projects_root_override is None
    assert restored_local.default_root == new.resolve() / 'projects'
    assert restored_local.root == new.resolve() / 'projects'
    assert restored_local.state_dir == new.resolve() / '.opendirector'
    with TestClient(create_app(restored_local), headers={'X-OpenDirector-Request': '1'}) as client:
        restored = client.get('/api/settings/folders').json()['OPENDIRECTOR_ROOT']
        assert restored['current'] == str(new.resolve())
        assert restored['next'] == str(new.resolve())
        assert restored['restartRequired'] is False
        assert 'projectsRoot' not in restored
        assert 'stateRoot' not in restored
        assert client.get('/api/creation/projects').json()['projects'] == []
        models = client.get('/api/model-configs').json()
        assert [(item['id'], item['url'], item['modelId']) for item in models] == [
            (model['id'], 'https://example.test/v1', 'fixture-model')]
        assert client.get('/api/settings').json()['removeWatermark'] is True
    assert (new / '.opendirector' / 'catalog.sqlite3').is_file()
    assert not (new / '.opendirector' / 'models.json').exists()
    assert not (new / '.opendirector' / 'settings.json').exists()
    assert (local.repository / '.opendirector' / 'models.json').is_file()
    assert (local.repository / '.opendirector' / 'settings.json').is_file()
    assert ModelConfigs(local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
    assert AppSettings(local.repository).get()['removeWatermark'] is True
    assert (custom / str(project_id) / 'project.json').is_file()
    assert not (new / 'projects' / str(project_id)).exists()


def test_live_shared_folder_switch_without_desktop_override_keeps_model_settings(tmp_path, monkeypatch):
    import opendirector.installation as installation

    pref = tmp_path / 'pref'
    pref.mkdir()
    shared = tmp_path / 'shared'
    shared.mkdir()
    new = tmp_path / 'new'
    new.mkdir()
    preference = pref / 'project-location.json'
    preference.write_text(json.dumps({'initialize': str(shared)}), encoding='utf-8')
    monkeypatch.setenv('OPENDIRECTOR_DESKTOP_DATA', str(pref))
    monkeypatch.delenv('OPENDIRECTOR_ROOT', raising=False)
    monkeypatch.setattr(installation, '_host_folders', None)
    local = LocalProjects(installation.data_root())
    assert local.repository == (pref / 'workspace').resolve()
    assert local.root == shared.resolve() / 'projects'
    assert local.state_dir == shared.resolve() / '.opendirector'
    model = ModelConfigs(local.repository).save(
        'image', 'https://example.test/v1', 'fixture-model', 'fixture-key')
    AppSettings(local.repository).update({'removeWatermark': True})
    app = create_app(local)
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4()),
               'Content-Type': 'application/json'}
    with TestClient(app, headers={'X-OpenDirector-Request': '1'}) as client:
        project_id = uuid4()
        response = client.post(
            f'/api/creation/projects/{project_id}/commands', headers=headers,
            json={'commandId': str(uuid4()), 'projectId': str(project_id), 'type': 'project.create',
                  'expectedVersions': [], 'payload': {'name': 'Shared project'}})
        assert response.status_code == 200, response.text
        switched = client.put('/api/settings/folders', json={'key': 'OPENDIRECTOR_ROOT', 'path': str(new)},
                              headers=headers)
        assert switched.status_code == 200, switched.text
        snapshot = switched.json()['OPENDIRECTOR_ROOT']
        assert snapshot['current'] == str(new.resolve())
        assert snapshot['next'] == str(new.resolve())
        assert snapshot['restartRequired'] is False
        assert 'projectsRoot' not in snapshot
        assert 'stateRoot' not in snapshot
        store = app.state.project_store
        assert store.root == new.resolve() / 'projects'
        assert store.state_dir == new.resolve() / '.opendirector'
        assert (new / '.opendirector' / 'catalog.sqlite3').is_file()
        assert not (new / '.opendirector' / 'models.json').exists()
        assert not (new / '.opendirector' / 'settings.json').exists()
        assert (shared / 'projects' / str(project_id) / 'project.json').is_file()
        assert not (new / 'projects' / str(project_id)).exists()
        assert ModelConfigs(local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
        assert AppSettings(local.repository).get()['removeWatermark'] is True
        saved = json.loads(preference.read_text(encoding='utf-8'))
        saved_root = saved['initialize'] if isinstance(saved, dict) else saved
        assert Path(saved_root).resolve() == new.resolve()

    _restart_installation_folders()
    restarted_local = LocalProjects(installation.data_root())
    assert restarted_local.repository == local.repository
    assert restarted_local.root == new.resolve() / 'projects'
    assert restarted_local.state_dir == new.resolve() / '.opendirector'
    assert ModelConfigs(restarted_local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
    assert AppSettings(restarted_local.repository).get()['removeWatermark'] is True
    assert (shared / 'projects' / str(project_id) / 'project.json').is_file()
    assert not (new / 'projects' / str(project_id)).exists()


def test_invalid_custom_projects_root_fails_without_falling_back(tmp_path, monkeypatch):
    data = tmp_path / 'data'
    missing = tmp_path / 'missing'
    with pytest.raises(ProjectError, match='不存在') as error:
        LocalProjects(data, projects_root=missing)
    assert error.value.code == 'projects_directory_missing'
    assert not data.exists()
    with pytest.raises(ProjectError, match='绝对路径') as error:
        LocalProjects(data, projects_root=Path('relative/projects'))
    assert error.value.code == 'projects_directory_not_absolute'
    occupied = tmp_path / 'occupied'
    occupied.write_text('file', encoding='utf-8')
    with pytest.raises(ProjectError, match='不是文件夹') as error:
        LocalProjects(data, projects_root=occupied)
    assert error.value.code == 'projects_directory_not_directory'
    if os.name != 'nt':
        real = tmp_path / 'real'
        real.mkdir()
        link = tmp_path / 'link'
        link.symlink_to(real, target_is_directory=True)
        with pytest.raises(ProjectError, match='符号链接') as error:
            LocalProjects(data, projects_root=link)
        assert error.value.code == 'projects_directory_symlink'
        writable = tmp_path / 'writable'
        writable.mkdir()
        monkeypatch.setattr('opendirector.infrastructure.local_projects.os.access', lambda *_: False)
        with pytest.raises(ProjectError, match='不可写') as error:
            LocalProjects(data, projects_root=writable)
        assert error.value.code == 'projects_directory_not_writable'
        monkeypatch.undo()
    inherited = LocalProjects(data)
    assert inherited.root == data.resolve() / 'projects'


def test_legacy_migration_uses_custom_projects_root_and_keeps_state_at_data_root(tmp_path):
    source = tmp_path / 'source'
    target = tmp_path / 'target'
    custom = (tmp_path / 'custom').resolve()
    custom.mkdir()
    old = CreationProjects(LocalProjects(source))
    project_id = create_project(old, 'Legacy project')
    model = ModelConfigs(source).save('image', 'https://example.test/v1', 'legacy-model', 'legacy-key')

    migration = LegacyMigration(target, source, projects_root=custom)
    preview = migration.detect()
    assert preview['target'] == str(custom)
    result = migration.run(stop=Event(), report=lambda _: None)
    assert result['results'][0]['status'] == 'copied', result
    assert (custom / str(project_id) / 'project.json').is_file()
    assert not (target / 'projects').exists()
    migrated = CreationProjects(LocalProjects(target, projects_root=custom))
    assert migrated.snapshot(project_id) == old.snapshot(project_id)
    assert ModelConfigs(target).resolve(model['id'], 'image')['apiKey'] == 'legacy-key'
    assert (target / '.opendirector/models.json').is_file()


def test_shared_workspace_preference_and_desktop_projects_root_override(tmp_path, monkeypatch):
    import opendirector.installation as installation

    pref = tmp_path / 'pref'
    pref.mkdir()
    shared = tmp_path / 'shared'
    shared.mkdir()
    custom = tmp_path / 'custom'
    custom.mkdir()
    (pref / 'project-location.json').write_text(json.dumps({'initialize': str(shared)}), encoding='utf-8')
    monkeypatch.setenv('OPENDIRECTOR_DESKTOP_DATA', str(pref))
    monkeypatch.delenv('OPENDIRECTOR_ROOT', raising=False)
    monkeypatch.setattr(installation, '_host_folders', None)

    local = LocalProjects(installation.data_root(), projects_root=custom)
    assert local.default_root == shared.resolve() / 'projects'
    assert local.root == custom.resolve()
    assert local.projects_root_override == custom.resolve()
    assert local.repository == (pref / 'workspace').resolve()
    assert local.state_dir == (pref / 'workspace').resolve() / '.opendirector'
    model = ModelConfigs(local.repository).save('image', 'https://example.test/v1', 'fixture-model', 'fixture-key')
    AppSettings(local.repository).update({'removeWatermark': True})

    app = create_app(local)
    with TestClient(app, headers={'X-OpenDirector-Request': '1'}) as client:
        locations = client.get('/api/settings/folders').json()
        assert set(locations) == {'OPENDIRECTOR_ROOT', 'HF_HOME'}
        snapshot = locations['OPENDIRECTOR_ROOT']
        assert snapshot['current'] == str(shared.resolve())
        assert snapshot['next'] == str(shared.resolve())
        assert snapshot['projectsRoot'] == str(custom.resolve())
        assert snapshot['stateRoot'] == str((pref / 'workspace').resolve())
        for location in locations.values():
            assert 0 <= location['disk']['freeBytes'] <= location['disk']['totalBytes']
            assert location['disk']['totalBytes'] > 0
        assert client.put(
            '/api/settings/folders', json={'key': 'COMFY_RUNTIME_ROOT', 'path': str(custom)}).status_code == 422
        inference_root = shared.resolve() / '.opendirector' / 'local-inference'
        assert client.app.state.local_models.backend.root == inference_root
        project_id = uuid4()
        response = client.post(
            f'/api/creation/projects/{project_id}/commands',
            headers={'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4()),
                     'Content-Type': 'application/json'},
            json={'commandId': str(uuid4()), 'projectId': str(project_id), 'type': 'project.create',
                  'expectedVersions': [], 'payload': {'name': 'Override project'}})
        assert response.status_code == 200, response.text
    from opendirector.local_download_sources import config_root
    assert config_root() == shared.resolve() / '.opendirector' / 'local-inference'
    assert (custom / str(project_id) / 'project.json').is_file()
    assert not (shared / 'projects' / str(project_id)).exists()
    assert not (custom / '.opendirector').exists()
    assert (local.repository / '.opendirector' / 'models.json').is_file()
    assert (local.repository / '.opendirector' / 'settings.json').is_file()
    assert not (shared / '.opendirector' / 'models.json').exists()
    assert ModelConfigs(local.repository).resolve(model['id'], 'image')['apiKey'] == 'fixture-key'
    assert AppSettings(local.repository).get()['removeWatermark'] is True

    default_local = LocalProjects(installation.data_root())
    assert default_local.root == shared.resolve() / 'projects'
    assert default_local.state_dir == shared.resolve() / '.opendirector'


def test_desktop_initialize_validates_projects_root():
    assert Initialize.model_validate({'type': 'initialize', 'version': 1,
                                      'projectsRoot': '/tmp/Projects'}).projectsRoot == '/tmp/Projects'
    for value in [
        dict(type='initialize', version=1, projectsRoot=''),
        dict(type='initialize', version=1, projectsRoot='x' * 4097),
    ]:
        with pytest.raises(ValueError):
            Initialize.model_validate(value)


def _host_runner(dist):
    return (
        'import opendirector_api.desktop as desktop, opendirector_api.main as api_main, opendirector.installation as inst, pathlib\n'
        f'dist = pathlib.Path({str(dist)!r})\n'
        'inst.web_root = lambda: dist\n'
        'api_main.web_root = lambda: dist\n'
        'desktop.runtime_check = lambda: {"python": "3.12"}\n'
        'desktop.main()\n'
    )


def _host_env(workspace):
    root = Path(__file__).resolve().parents[3]
    return {
        **os.environ,
        'OPENDIRECTOR_ROOT': str(workspace),
        'PYTHONPATH': os.pathsep.join([str(root / 'apps/api/src'), str(root / 'packages/core/src')]),
    }


def test_desktop_host_serves_custom_projects_root_from_initialize(tmp_path):
    dist = tmp_path / 'dist'
    dist.mkdir()
    (dist / 'index.html').write_text('<!doctype html><title>OpenDirector</title>', encoding='utf-8')
    workspace = (tmp_path / 'workspace').resolve()
    custom = (tmp_path / 'custom').resolve()
    custom.mkdir()
    process = subprocess.Popen(
        [sys.executable, '-c', _host_runner(dist)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, env=_host_env(workspace),
    )
    try:
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(json.dumps({'type': 'initialize', 'version': 1, 'port': 0,
                                        'projectsRoot': str(custom)}) + '\n')
        process.stdin.flush()
        assert json.loads(process.stdout.readline()) == {'type': 'starting', 'version': 1}
        ready = json.loads(process.stdout.readline())
        assert ready['type'] == 'ready'
        assert ready['workspace'] == str(workspace)
        assert ready['projectsRoot'] == str(custom)
        url = ready['url']
        headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4()),
                   'Content-Type': 'application/json'}
        project_id = uuid4()
        request = urllib.request.Request(
            url + f'/api/creation/projects/{project_id}/commands',
            data=json.dumps({'commandId': str(uuid4()), 'projectId': str(project_id),
                             'type': 'project.create', 'expectedVersions': [],
                             'payload': {'name': 'Custom host project'}}).encode(),
            headers=headers, method='POST')
        with urllib.request.urlopen(request, timeout=10) as response:
            assert response.status == 200
        assert (custom / str(project_id) / 'project.json').is_file()
        assert not (workspace / 'projects').exists()
        setting_request = urllib.request.Request(
            url + '/api/settings', data=json.dumps({'removeWatermark': True}).encode(),
            headers=headers, method='PATCH')
        with urllib.request.urlopen(setting_request, timeout=10) as response:
            assert response.status == 200
        assert (workspace / '.opendirector/settings.json').is_file()
        assert not (custom / '.opendirector').exists()
        process.stdin.write(json.dumps({'type': 'shutdown', 'requestId': 1}) + '\n')
        process.stdin.flush()
        assert json.loads(process.stdout.readline()) == {'type': 'shutdown-complete'}
        assert process.wait(timeout=15) == 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)


def test_desktop_host_rejects_missing_custom_projects_root_without_fallback(tmp_path):
    dist = tmp_path / 'dist'
    dist.mkdir()
    (dist / 'index.html').write_text('<!doctype html><title>OpenDirector</title>', encoding='utf-8')
    workspace = tmp_path / 'workspace'
    missing = tmp_path / 'missing'
    process = subprocess.run(
        [sys.executable, '-c', _host_runner(dist)],
        input=json.dumps({'type': 'initialize', 'version': 1, 'port': 0,
                          'projectsRoot': str(missing)}) + '\n',
        capture_output=True, text=True, timeout=30, env=_host_env(workspace),
    )
    assert process.returncode == 1
    messages = [json.loads(line) for line in process.stdout.splitlines()]
    assert messages[0] == {'type': 'starting', 'version': 1}
    assert messages[-1]['type'] == 'fatal'
    assert messages[-1]['code'] == 'projects_directory_missing'
    assert '项目保存目录' in messages[-1]['message']
    assert not (workspace / 'projects').exists()
    assert not workspace.exists()

def test_desktop_host_reports_effective_default_projects_root(tmp_path):
    dist = tmp_path / 'dist'
    dist.mkdir()
    (dist / 'index.html').write_text('<!doctype html><title>OpenDirector</title>', encoding='utf-8')
    pref = tmp_path / 'pref'
    pref.mkdir()
    shared = tmp_path / 'shared'
    shared.mkdir()
    (pref / 'project-location.json').write_text(json.dumps({'initialize': str(shared)}), encoding='utf-8')
    env = _host_env(tmp_path / 'workspace')
    env.pop('OPENDIRECTOR_ROOT', None)
    env['OPENDIRECTOR_DESKTOP_DATA'] = str(pref)
    process = subprocess.Popen(
        [sys.executable, '-c', _host_runner(dist)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
        text=True, env=env,
    )
    try:
        assert process.stdin is not None and process.stdout is not None
        process.stdin.write(json.dumps({'type': 'initialize', 'version': 1, 'port': 0}) + '\n')
        process.stdin.flush()
        assert json.loads(process.stdout.readline()) == {'type': 'starting', 'version': 1}
        ready = json.loads(process.stdout.readline())
        assert ready['type'] == 'ready'
        expected = str((shared / 'projects').resolve())
        assert ready['projectsRoot'] == expected
        assert ready['defaultProjectsRoot'] == expected
        process.stdin.write(json.dumps({'type': 'shutdown', 'requestId': 1}) + '\n')
        process.stdin.flush()
        assert json.loads(process.stdout.readline()) == {'type': 'shutdown-complete'}
        assert process.wait(timeout=15) == 0
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=5)
