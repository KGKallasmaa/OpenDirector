"""Expose skill documents without disclosing installation or project paths."""
from hashlib import sha256
import os
from pathlib import Path
import stat

from opendirector import installation
from opendirector.agent.skill_snapshot import _is_link
from opendirector.domain.projects import ProjectError


SKILL_ENGLISH = {
    'skill_server_outdated': 'Update the OpenDirector server to read skill content.',
    'skill_not_found': 'No skill with that name is available.',
    'skill_ambiguous': 'Multiple skills have this name. Resolve the conflict before continuing.',
    'skill_resource_unavailable': 'The requested skill resource is unavailable or is not UTF-8 text.',
    'skill_resource_too_large': 'The skill exceeds the resource size or file count limit.',
    'skill_script_forbidden': 'Only installed built-in Python helpers under scripts/ can run.',
    'skill_version_mismatch': 'The selected skill does not match the installed built-in version.',
}

_TEXT = {'.md', '.txt', '.csv', '.json', '.yaml', '.yml', '.jinja', '.jinja2', '.py'}
_DIRECTORIES = {'references', 'scripts', 'examples', 'assets', 'templates', 'agents'}
_MAX_FILE = 1024 * 1024
_MAX_PACKAGE = 8 * _MAX_FILE


def _unavailable() -> ProjectError:
    return ProjectError('技能资源不可用或不是 UTF-8 文本。', 404, code='skill_resource_unavailable')


def _too_large() -> ProjectError:
    return ProjectError('技能资源大小或文件数量超出限制。', 413, code='skill_resource_too_large')


def _select(catalog: list[dict], name: str) -> dict:
    matches = [item for item in catalog if item['name'] == name]
    if not matches:
        raise ProjectError('找不到此技能。', 404, code='skill_not_found')
    if len(matches) != 1:
        raise ProjectError('存在同名技能，请先解决名称冲突。', 409, code='skill_ambiguous')
    return matches[0]


def _files(root: Path) -> dict[str, Path]:
    files = {}
    pending = [root]
    remaining = 2048
    try:
        while pending:
            folder = pending.pop()
            if _is_link(folder) or folder.resolve() != folder.absolute():
                continue
            for child in folder.iterdir():
                remaining -= 1
                if remaining < 0:
                    raise _too_large()
                if (child.name.startswith('.') or child.name in {'__pycache__', 'node_modules'}
                        or any(c in child.name for c in '\\:') or _is_link(child)):
                    continue
                info = child.lstat()
                key = child.relative_to(root).as_posix()
                if stat.S_ISDIR(info.st_mode):
                    if folder != root or child.name in _DIRECTORIES:
                        pending.append(child)
                elif (stat.S_ISREG(info.st_mode) and info.st_nlink == 1 and child.suffix.lower() in _TEXT
                      and (folder != root or child.suffix.lower() in {'.md', '.txt'})):
                    files[key] = child
    except OSError:
        raise _unavailable() from None
    if 'SKILL.md' not in files:
        raise _unavailable()
    return files


def _read(file: Path) -> bytes:
    try:
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_NONBLOCK', 0)
        with os.fdopen(os.open(file, flags), 'rb') as stream:
            info = os.fstat(stream.fileno())
            if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                    or file.resolve() != file.absolute() or not os.path.samestat(info, file.lstat())):
                raise _unavailable()
            data = stream.read(_MAX_FILE + 1)
    except OSError:
        raise _unavailable() from None
    if len(data) > _MAX_FILE:
        raise _too_large()
    return data


def _text(data: bytes) -> str:
    try:
        return data.decode('utf-8')
    except UnicodeDecodeError:
        raise _unavailable() from None


def _metadata(item: dict) -> dict:
    return {key: item[key] for key in ('name', 'description', 'source')}


def present(catalog: list[dict], name: str | None = None, path: str | None = None) -> dict:
    if name is None:
        if path is not None:
            raise _unavailable()
        return {'skills': [_metadata(item) for item in catalog]}
    item = _select(catalog, name)
    files = _files(Path(item['filePath']).parent)
    if path is not None:
        if path not in files:
            raise _unavailable()
        return {'name': name, 'path': path, 'content': _text(_read(files[path]))}

    digest = sha256()
    total = 0
    resources, scripts = [], []
    instructions = ''
    for key, file in sorted(files.items()):
        data = _read(file)
        total += len(data)
        if total > _MAX_PACKAGE:
            raise _too_large()
        digest.update(key.encode() + b'\0' + sha256(data).digest())
        if key == 'SKILL.md':
            instructions = _text(data)
        elif item['source'] == 'builtin' and key.startswith('scripts/') and key.endswith('.py'):
            scripts.append(key)
        else:
            resources.append(key)
    return {**_metadata(item), 'instructions': instructions, 'resources': resources,
            'scripts': scripts, 'digest': 'sha256:' + digest.hexdigest()}


def helper_script(catalog: list[dict], name: str, path: str) -> Path:
    item = _select(catalog, name)
    root = Path(item['filePath']).parent
    if (item['source'] != 'builtin' or root.parent != installation.builtin_skills()
            or root.name != name or not path.startswith('scripts/') or not path.endswith('.py')):
        raise ProjectError('只能运行本机内置技能 scripts/ 下的 Python 脚本。', 403, code='skill_script_forbidden')
    files = _files(root)
    if path not in files:
        raise _unavailable()
    return files[path]
