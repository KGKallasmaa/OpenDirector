"""Public skill documents and local helper identity."""
import os
import shutil

import pytest

from opendirector import installation
from opendirector.agent.skill_resources import helper_script, present
from opendirector.domain.projects import ProjectError
from process_helpers import directory_link


pytestmark = pytest.mark.cpu


def catalog(root, source='project'):
    return [dict(name=root.name, description='用例', source=source, filePath=str(root / 'SKILL.md'))]


@pytest.fixture
def skill(tmp_path):
    root = tmp_path / 'example'
    (root / 'references').mkdir(parents=True)
    (root / 'scripts').mkdir()
    (root / 'SKILL.md').write_text('Instructions', encoding='utf-8')
    (root / 'references/中文.md').write_text('工作流', encoding='utf-8')
    (root / 'scripts/helper.py').write_text('print(42)')
    (root / 'scripts/template.jinja').write_text('{{ name }}')
    return root


def test_public_catalog_and_content(skill):
    rows = catalog(skill)
    assert present(rows) == {'skills': [{'name': 'example', 'description': '用例', 'source': 'project'}]}
    result = present(rows, 'example')
    assert 'filePath' not in result
    assert result['instructions'] == 'Instructions'
    assert result['scripts'] == []
    assert result['resources'] == ['references/中文.md', 'scripts/helper.py', 'scripts/template.jinja']
    assert present(rows, 'example', 'references/中文.md') == {
        'name': 'example', 'path': 'references/中文.md', 'content': '工作流'}
    for invalid, code in [([], 'skill_not_found'), (rows * 2, 'skill_ambiguous')]:
        with pytest.raises(ProjectError) as caught:
            present(invalid, 'example')
        assert caught.value.code == code


def test_digest_covers_helper_and_template_across_copies(skill, tmp_path):
    copy = shutil.copytree(skill, tmp_path / 'copy' / 'example')
    digest = present(catalog(skill), 'example')['digest']
    assert present(catalog(copy), 'example')['digest'] == digest
    for path in ['scripts/helper.py', 'scripts/template.jinja', 'SKILL.md']:
        (copy / path).write_text('changed')
        assert present(catalog(copy), 'example')['digest'] != digest
        shutil.copyfile(skill / path, copy / path)


def test_block_aliases_and_non_resources(skill, tmp_path):
    directory_link(skill / 'references/alias', tmp_path)
    (tmp_path / 'outside.md').write_text('secret')
    os.link(tmp_path / 'outside.md', skill / 'references/linked.md')
    (skill / 'references/.secret.md').write_text('hidden')
    (skill / 'credentials.json').write_text('{}')
    if hasattr(os, 'mkfifo'):
        os.mkfifo(skill / 'references/pipe.txt')
    rows = catalog(skill)
    resources = present(rows, 'example')['resources']
    for path in ['references/alias/outside.md', 'references/linked.md', 'references/pipe.txt',
                 'references/.secret.md', 'credentials.json', '../outside.md', 'scripts/../SKILL.md',
                 'scripts\\helper.py', '/SKILL.md', 'C:/SKILL.md', 'SKILL.md:stream', '']:
        assert path not in resources
        with pytest.raises(ProjectError) as caught:
            present(rows, 'example', path)
        assert caught.value.code == 'skill_resource_unavailable'


def test_only_local_builtin_scripts_can_run(skill, tmp_path, monkeypatch):
    monkeypatch.setattr(installation, 'builtin_skills', lambda: tmp_path)
    local = catalog(skill, 'builtin')
    assert present(local, 'example')['scripts'] == ['scripts/helper.py']
    assert helper_script(local, 'example', 'scripts/helper.py') == skill / 'scripts/helper.py'
    other = shutil.copytree(skill, tmp_path / 'workspace' / 'example')
    for rows in [catalog(skill), catalog(other, 'workspace'), catalog(other, 'builtin')]:
        with pytest.raises(ProjectError) as caught:
            helper_script(rows, 'example', 'scripts/helper.py')
        assert caught.value.code == 'skill_script_forbidden'
    for path in ['scripts/../scripts/helper.py', 'scripts/template.jinja', 'references/helper.py']:
        with pytest.raises(ProjectError):
            helper_script(local, 'example', path)


def test_invalid_text_and_oversized_resource(skill):
    for data, code in [(b'\xff', 'skill_resource_unavailable'), (b'a' * 1_048_577, 'skill_resource_too_large')]:
        (skill / 'references/data.txt').write_bytes(data)
        with pytest.raises(ProjectError) as caught:
            present(catalog(skill), 'example', 'references/data.txt')
        assert caught.value.code == code
