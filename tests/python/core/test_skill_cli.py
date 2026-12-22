"""Skill discovery and content across the standalone CLI, HTTP and agent turns."""
import asyncio
import json
from pathlib import Path
import shutil
import subprocess
import sys
from tempfile import TemporaryDirectory
from uuid import uuid4

import httpx
import pytest
from fastapi.testclient import TestClient
from typer.testing import CliRunner

from opendirector import cli, installation
from opendirector.agent.cli_transport import turn_environment
from opendirector.agent.context import RunContext
from opendirector.agent.gateway import ToolGateway
from opendirector.agent.skill_snapshot import prepare_skills
from opendirector.agent.tools import AgentTools
from opendirector.domain.creation.commands import parse_command
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.main import create_app

pytestmark = pytest.mark.cpu


@pytest.fixture
def catalog(tmp_path, monkeypatch):
    root = tmp_path / 'installed' / 'demo'
    (root / 'scripts').mkdir(parents=True)
    (root / 'SKILL.md').write_text('---\nname: demo\ndescription: Plan\n---\nPlan a shot.')
    (root / 'scripts/check.py').write_text('import sys\nprint(sys.argv[1:])\nsys.exit(7)')
    (root / 'SKILL.zh.md').write_text('规划镜头', encoding='utf-8')
    rows = [dict(name='demo', description='Plan', source='builtin', filePath=str(root / 'SKILL.md'))]
    monkeypatch.setattr(installation, 'builtin_skills', lambda: root.parent)
    monkeypatch.setattr('opendirector.agent.skills.builtin_skills', lambda: root.parent)
    for key in ('OPENDIRECTOR_AGENT_HOST', 'OPENDIRECTOR_AGENT_SOCKET', 'OPENDIRECTOR_PROJECT_ID'):
        monkeypatch.delenv(key, raising=False)
    return rows


def invoke(*args):
    result = CliRunner().invoke(cli.app, list(args))
    assert result.exit_code == 0, result.exception
    return json.loads(result.output)


def test_offline_skills_and_helper_arguments(catalog, capfd):
    assert invoke('skill', 'list') == {'skills': [dict(name='demo', description='Plan', source='builtin')]}
    assert invoke('skill', 'show', 'demo')['scripts'] == ['scripts/check.py']
    assert invoke('skill', 'read', 'demo', 'SKILL.zh.md')['content'] == '规划镜头'
    result = CliRunner().invoke(cli.app, ['skill', 'exec', 'demo', 'scripts/check.py', '--', '--fps', 'a b'])
    assert result.exit_code == 7
    assert "['--fps', 'a b']" in capfd.readouterr().out + result.output


def test_project_skill_reads_and_version_check(catalog, tmp_path, monkeypatch):
    remote = shutil.copytree(Path(catalog[0]['filePath']).parent, tmp_path / 'remote')
    selected = dict(catalog[0], source='project', filePath=str(remote / 'SKILL.md'))

    async def discover(*_):
        return [selected]

    monkeypatch.setattr('opendirector_api.agent.skills', discover)
    pid = str(uuid4())
    prefix = ['--url', 'http://testserver', '--project', pid, 'skill']
    url = f'/api/creation/projects/{pid}'
    with TestClient(create_app(LocalProjects(tmp_path)), headers={
            'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}) as api:
        assert api.post(url + '/commands', json={'type': 'project.create', 'projectId': pid,
            'commandId': str(uuid4()), 'payload': {'name': 'Skill test'}}).status_code == 200

        def forward(request):
            assert request.method == 'GET'
            return api.get(str(request.url.path), params=request.url.params, headers=dict(request.headers))

        client = httpx.Client
        monkeypatch.setattr(cli.httpx, 'Client', lambda **kw: client(**kw, transport=httpx.MockTransport(forward)))
        assert invoke(*prefix, 'list')['skills'][0]['source'] == 'project'
        assert invoke(*prefix, 'show', 'demo')['scripts'] == []
        assert invoke(*prefix, 'read', 'demo', 'SKILL.zh.md')['content'] == '规划镜头'
        result = CliRunner().invoke(cli.app, [*prefix, 'exec', 'demo', 'scripts/check.py'])
        assert isinstance(result.exception, ProjectError)
        assert result.exception.code == 'skill_version_mismatch'
        selected['source'] = 'builtin'
        (remote / 'scripts/check.py').write_text('print(42)')
        result = CliRunner().invoke(cli.app, [*prefix, 'exec', 'demo', 'scripts/check.py'])
        assert isinstance(result.exception, ProjectError)
        assert result.exception.code == 'skill_version_mismatch'
        for language, message in [('zh-CN', '技能资源'), ('en-US', 'skill resource')]:
            failure = api.get(url + '/assistant/skills', params={'name': 'demo', 'path': '../secret.md'},
                              headers={'Accept-Language': language})
            assert failure.status_code == 404
            assert failure.json()['code'] == 'skill_resource_unavailable'
            assert message in failure.json()['detail']


def test_agent_cli_reads_turn_snapshot(catalog, tmp_path):
    async def run():
        work = tmp_path / 'work'
        context = RunContext(runtime='codex', project_id=uuid4(), turn_id=uuid4(), session=str(uuid4()),
            directory=tmp_path, config=None, messages=[], selected_skills=[], skills=catalog)
        projects = CreationProjects(LocalProjects(tmp_path))
        projects.execute(parse_command(dict(type='project.create', projectId=context.project_id,
            commandId=uuid4(), payload={'name': 'Snapshot'})), source='ui')
        gateway = ToolGateway(AgentTools(projects, None, ModelConfigs(tmp_path)), context)
        gateway.roots = prepare_skills(work, catalog)
        Path(catalog[0]['filePath']).write_text('Later changes')
        async with turn_environment(work, gateway, asyncio.Queue(), socket_dir) as env:
            return await asyncio.to_thread(subprocess.run, [sys.executable, '-m', 'opendirector.cli',
                'skill', 'show', 'demo'], capture_output=True, env=env, timeout=30)

    with TemporaryDirectory() as socket_dir:
        result = asyncio.run(run())
    assert result.returncode == 0, result.stderr or result.stdout
    assert json.loads(result.stdout)['instructions'].endswith('Plan a shot.')
