from __future__ import annotations

from collections.abc import Callable, Mapping, Sequence
from dataclasses import dataclass
import errno
import json
import os
from pathlib import Path
import re
import stat
import sys
from typing import Any

SOURCE_ROOTS_ENV = 'OPENDIRECTOR_SOURCE_ROOTS'
DEFAULT_SOURCE_ROOT_BASE = Path('/libraries')
DEFAULT_MOUNTINFO_PATH = Path('/proc/self/mountinfo')

_ESCAPE = re.compile(r'\\([0-7]{3})')
_SPECIAL_MOUNT_ROOT = re.compile(r'^[A-Za-z][A-Za-z0-9_.-]*:\[[0-9]+\]$')

ERROR_MESSAGES: dict[str, tuple[str, str]] = {
    'source_roots_invalid': (
        '源目录声明无效：{detail}',
        'Invalid source root declaration: {detail}',
    ),
    'source_root_invalid_path': (
        '源目录路径必须是不含 .. 的绝对路径：{path}',
        'Source root must be an absolute path without ..: {path}',
    ),
    'source_root_not_found': (
        '源目录不存在：{path}',
        'Source root does not exist: {path}',
    ),
    'source_root_not_directory': (
        '源目录不是目录：{path}',
        'Source root is not a directory: {path}',
    ),
    'source_root_symlink': (
        '源目录路径包含符号链接：{path}',
        'Source root path contains a symbolic link: {path}',
    ),
    'source_root_permission': (
        '源目录无权限访问：{path}',
        'Source root cannot be accessed: {path}',
    ),
    'source_root_platform_unsupported': (
        '当前平台不支持只读源目录挂载校验：{detail}',
        'This platform cannot validate read-only source root mounts: {detail}',
    ),
    'source_root_mountinfo_unavailable': (
        '当前平台无法读取挂载信息，无法证明源目录只读：{detail}',
        'Mount information is unavailable; cannot prove the source root is read-only: {detail}',
    ),
    'source_root_mountinfo_invalid': (
        '挂载信息无效：{detail}',
        'Invalid mount information: {detail}',
    ),
    'source_root_mount_missing': (
        '源目录没有对应挂载：{path}',
        'Source root has no matching mount: {path}',
    ),
    'source_root_root_filesystem': (
        '拒绝根文件系统挂载：{path}',
        'Refusing a root filesystem mount: {path}',
    ),
    'source_root_writable_mount': (
        '源目录所在挂载不是只读：{path}',
        'Source root is not on a read-only mount: {path}',
    ),
    'source_root_writable_filesystem': (
        '文件系统未报告只读：{path}',
        'Filesystem does not report read-only: {path}',
    ),
    'source_root_readonly_unverified': (
        '无法确认文件系统只读：{detail}',
        'Cannot verify a read-only filesystem: {detail}',
    ),
    'source_root_outside_base': (
        '源目录或挂载点不在受控基目录内：{path}',
        'Source root or mount point is outside the controlled base directory: {path}',
    ),
    'source_root_nested_mount': (
        '源目录下存在嵌套挂载点：{detail}',
        'Source root contains a nested mount point: {detail}',
    ),
    'source_root_writable_alias': (
        '源目录存在可写别名挂载：{detail}',
        'Source root has a writable alias mount: {detail}',
    ),
    'source_root_private_overlap': (
        '源目录与私有卷重叠：{detail}',
        'Source root overlaps a private volume: {detail}',
    ),
    'source_root_mount_root_unverifiable': (
        '无法核验挂载根，拒绝只读源目录：{detail}',
        'Cannot verify mount root for a read-only source directory: {detail}',
    ),
    'source_root_mount_mismatch': (
        '源目录已打开设备与挂载不一致：{detail}',
        'Opened source root device does not match its mount: {detail}',
    ),
    'source_root_writable_permission': (
        '源目录对服务用户仍有写权限：{path}',
        'Source root is still writable by the service user: {path}',
    ),
}


class SourceRootError(Exception):
    def __init__(self, code: str, *, path: str | os.PathLike[str] | None = None,
                 detail: str | None = None):
        self.code = code
        self.path = None if path is None else os.fspath(path)
        self.detail = detail
        zh, en = ERROR_MESSAGES.get(code, ('源目录校验失败：{detail}', 'Source root validation failed: {detail}'))
        values = {'path': self.path or '', 'detail': detail or ''}
        self.message_zh = zh.format(**values)
        self.message_en = en.format(**values)
        self.message = f'{self.message_zh} / {self.message_en}'
        super().__init__(self.message)


@dataclass(frozen=True)
class MountEntry:
    mount_id: int
    parent_id: int
    major: int
    minor: int
    root: str
    mount_point: str
    options: tuple[str, ...]
    read_only: bool
    fs_type: str
    source: str
    super_options: tuple[str, ...]

    @property
    def device(self) -> tuple[int, int]:
        return self.major, self.minor


@dataclass(frozen=True)
class ValidatedSourceRoot:
    path: Path
    mount_point: str
    mount_root: str
    device: tuple[int, int]


def _unescape_mountinfo(value: str) -> str:
    return _ESCAPE.sub(lambda match: chr(int(match.group(1), 8)), value)


def _normalize_path(value: str | os.PathLike[str], *,
                    error_code: str = 'source_root_invalid_path') -> str:
    try:
        raw = os.fspath(value)
    except TypeError:
        raise SourceRootError(error_code, path=str(value)) from None
    if not isinstance(raw, str):
        raw = os.fsdecode(raw)
    if not raw or '\x00' in raw or not raw.startswith('/'):
        raise SourceRootError(error_code, path=raw)
    parts = []
    for part in raw.split('/'):
        if part in ('', '.'):
            continue
        if part == '..':
            raise SourceRootError(error_code, path=raw)
        parts.append(part)
    return '/' + '/'.join(parts) if parts else '/'


def _normalize_mount_path(value: str, *, line: int) -> str:
    try:
        return _normalize_path(value)
    except SourceRootError:
        raise SourceRootError('source_root_mountinfo_invalid',
                              detail=f'line {line}: invalid path {value!r}') from None


def _parse_mount_root(value: str, *, line: int) -> str:
    if value.startswith('/'):
        return _normalize_mount_path(value, line=line)
    if _SPECIAL_MOUNT_ROOT.fullmatch(value):
        return value
    raise SourceRootError('source_root_mountinfo_invalid',
                          detail=f'line {line}: invalid path {value!r}')


def parse_mountinfo(text: str) -> tuple[MountEntry, ...]:
    if not isinstance(text, str):
        raise SourceRootError('source_root_mountinfo_invalid', detail='mountinfo is not text')
    mounts: list[MountEntry] = []
    for line_number, raw_line in enumerate(text.splitlines(), 1):
        if not raw_line.strip():
            continue
        fields = raw_line.split()
        separator = None
        for index in range(6, len(fields)):
            if fields[index] == '-':
                separator = index
                break
        if separator is None or separator + 3 >= len(fields):
            raise SourceRootError('source_root_mountinfo_invalid',
                                  detail=f'line {line_number}: malformed entry')
        try:
            mount_id = int(fields[0])
            parent_id = int(fields[1])
            major_text, minor_text = fields[2].split(':', 1)
            major, minor = int(major_text), int(minor_text)
        except (ValueError, TypeError):
            raise SourceRootError('source_root_mountinfo_invalid',
                                  detail=f'line {line_number}: invalid identifiers') from None
        root = _parse_mount_root(_unescape_mountinfo(fields[3]), line=line_number)
        mount_point = _normalize_mount_path(_unescape_mountinfo(fields[4]), line=line_number)
        options = tuple(fields[5].split(','))
        read_only = 'ro' in options and 'rw' not in options
        fs_type = _unescape_mountinfo(fields[separator + 1])
        source = _unescape_mountinfo(fields[separator + 2])
        super_options = tuple(fields[separator + 3].split(','))
        mounts.append(MountEntry(mount_id, parent_id, major, minor, root,
                                  mount_point, options, read_only,
                                  fs_type, source, super_options))
    return tuple(mounts)


def read_mountinfo(path: str | os.PathLike[str] = DEFAULT_MOUNTINFO_PATH) -> str:
    try:
        with open(path, encoding='utf-8', errors='surrogateescape') as stream:
            return stream.read()
    except OSError as error:
        raise SourceRootError('source_root_mountinfo_unavailable',
                              detail=f'{path} ({error})') from None


def _platform_supported(platform: str | None = None) -> bool:
    name = sys.platform if platform is None else platform
    return (name.startswith('linux')
            and os.name == 'posix'
            and hasattr(os, 'O_NOFOLLOW')
            and hasattr(os, 'O_DIRECTORY'))


def _is_within(path: str, ancestor: str) -> bool:
    if ancestor == '/':
        return path.startswith('/')
    return path == ancestor or path.startswith(ancestor + '/')


def _is_strict_descendant(path: str, ancestor: str) -> bool:
    if path == ancestor:
        return False
    return _is_within(path, ancestor)


def _overlap(left: str, right: str) -> bool:
    return _is_within(left, right) or _is_within(right, left)


def _matching_mount(path: str, mounts: Sequence[MountEntry]) -> MountEntry | None:
    best: MountEntry | None = None
    for mount in mounts:
        if _is_within(path, mount.mount_point):
            if best is None or (len(mount.mount_point), mount.mount_id) >= (len(best.mount_point), best.mount_id):
                best = mount
    return best


def _mount_relative_suffix(path: str, mount_point: str) -> str:
    if path == mount_point:
        return '/'
    if mount_point == '/':
        return path
    return path[len(mount_point):]


def _verified_mount_root(mount: MountEntry, *, path: str) -> str:
    if not mount.root.startswith('/'):
        raise SourceRootError('source_root_mount_root_unverifiable', path=path,
                              detail=f'{mount.mount_point} (root {mount.root}, mount {mount.mount_id})')
    return mount.root


def _mounted_subtree(path: str, mount: MountEntry) -> str:
    root = _verified_mount_root(mount, path=path)
    suffix = _mount_relative_suffix(path, mount.mount_point)
    if suffix == '/':
        return root
    if root == '/':
        return suffix
    return root.rstrip('/') + suffix


def _open_directory_no_symlinks(path: str) -> tuple[int, list[int]]:
    flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
    opened: list[int] = []

    def close_all() -> None:
        for descriptor in reversed(opened):
            try:
                os.close(descriptor)
            except OSError:
                pass

    try:
        root = os.open('/', flags)
        opened.append(root)
        parent = root
        for part in path.split('/')[1:]:
            if not part:
                continue
            try:
                child = os.open(part, flags, dir_fd=parent)
            except OSError as error:
                if error.errno == errno.ELOOP:
                    raise SourceRootError('source_root_symlink', path=path) from None
                if error.errno == errno.ENOTDIR:
                    try:
                        info = os.lstat(part, dir_fd=parent)
                    except OSError:
                        info = None
                    if info is not None and stat.S_ISLNK(info.st_mode):
                        raise SourceRootError('source_root_symlink', path=path) from None
                    raise SourceRootError('source_root_not_directory', path=path) from None
                if error.errno == errno.ENOENT:
                    raise SourceRootError('source_root_not_found', path=path) from None
                if error.errno in (errno.EACCES, errno.EPERM):
                    raise SourceRootError('source_root_permission', path=path) from None
                raise SourceRootError('source_root_permission',
                                      path=path, detail=str(error)) from None
            opened.append(child)
            parent = child
        info = os.fstat(parent)
        if not stat.S_ISDIR(info.st_mode):
            raise SourceRootError('source_root_not_directory', path=path)
        return parent, opened
    except BaseException:
        close_all()
        raise


def _effective_write_mode(mode: int, uid: int, gid: int, euid: int, egid: int,
                          groups: set[int]) -> bool:
    if euid == uid:
        return bool(mode & stat.S_IWUSR)
    if egid == gid or gid in groups:
        return bool(mode & stat.S_IWGRP)
    return bool(mode & stat.S_IWOTH)


def _default_access(path: str, mode: int) -> bool:
    try:
        return os.access(path, mode, effective_ids=True)
    except (NotImplementedError, TypeError):
        return os.access(path, mode)


def _normalize_private_volumes(private_volumes: Mapping[str, Any] | Sequence[Any] | None) -> list[tuple[str, str]]:
    if private_volumes is None:
        return []
    if isinstance(private_volumes, Mapping):
        items = private_volumes.items()
    else:
        items = ((None, value) for value in private_volumes)
    normalized: list[tuple[str, str]] = []
    for name, value in items:
        if value is None:
            continue
        path = _normalize_path(value)
        normalized.append((str(name) if name is not None else path, path))
    return normalized


def _load_mounts(*, mounts: Sequence[MountEntry] | None, mountinfo_text: str | None,
                 mountinfo_path: str | os.PathLike[str] | None,
                 platform: str | None) -> tuple[MountEntry, ...]:
    if not _platform_supported(platform):
        raise SourceRootError('source_root_platform_unsupported',
                              detail=str(sys.platform if platform is None else platform))
    if mounts is not None:
        return tuple(mounts)
    if mountinfo_text is not None:
        return parse_mountinfo(mountinfo_text)
    return parse_mountinfo(read_mountinfo(DEFAULT_MOUNTINFO_PATH if mountinfo_path is None else mountinfo_path))


def validate_source_root(
    path: str | os.PathLike[str],
    *,
    controlled_base: str | os.PathLike[str] = DEFAULT_SOURCE_ROOT_BASE,
    private_volumes: Mapping[str, Any] | Sequence[Any] | None = None,
    mounts: Sequence[MountEntry] | None = None,
    mountinfo_text: str | None = None,
    mountinfo_path: str | os.PathLike[str] | None = None,
    platform: str | None = None,
    statvfs: Callable[[int], Any] | None = None,
    access: Callable[[str, int], bool] | None = None,
    euid: int | None = None,
    egid: int | None = None,
    groups: Sequence[int] | None = None,
) -> ValidatedSourceRoot:
    if not _platform_supported(platform):
        raise SourceRootError('source_root_platform_unsupported',
                              detail=str(sys.platform if platform is None else platform))
    normalized = _normalize_path(path)
    base = _normalize_path(controlled_base)
    private = _normalize_private_volumes(private_volumes)
    if not _is_within(normalized, base):
        raise SourceRootError('source_root_outside_base', path=normalized)

    mount_table = _load_mounts(mounts=mounts, mountinfo_text=mountinfo_text,
                               mountinfo_path=mountinfo_path, platform=platform)

    descriptor, opened = _open_directory_no_symlinks(normalized)
    try:
        info = os.fstat(descriptor)
        selected = _matching_mount(normalized, mount_table)
        if selected is None:
            raise SourceRootError('source_root_mount_missing', path=normalized)
        if selected.mount_point == '/':
            raise SourceRootError('source_root_root_filesystem', path=normalized)
        if not _is_within(selected.mount_point, base):
            raise SourceRootError('source_root_outside_base', path=selected.mount_point)
        expected_device = os.makedev(selected.major, selected.minor)
        if info.st_dev != expected_device:
            raise SourceRootError(
                'source_root_mount_mismatch', path=normalized,
                detail=f'{os.major(info.st_dev)}:{os.minor(info.st_dev)} != {selected.major}:{selected.minor}')
        if not selected.read_only:
            raise SourceRootError('source_root_writable_mount', path=normalized)
        selected_subtree = _mounted_subtree(normalized, selected)
        for mount in mount_table:
            if _is_strict_descendant(mount.mount_point, normalized):
                raise SourceRootError('source_root_nested_mount', path=normalized,
                                      detail=f'{mount.mount_point} (mount {mount.mount_id})')
        for mount in mount_table:
            if mount.read_only or mount.device != selected.device:
                continue
            alias_root = _verified_mount_root(mount, path=normalized)
            if _overlap(selected_subtree, alias_root):
                raise SourceRootError(
                    'source_root_writable_alias', path=normalized,
                    detail=(f'{mount.mount_point} (root {mount.root}, device {mount.major}:{mount.minor}, '
                            f'candidate subtree {selected_subtree})'))
        for name, private_path in private:
            if _overlap(normalized, private_path):
                raise SourceRootError('source_root_private_overlap', path=normalized,
                                      detail=f'{name}: {private_path}')
            private_mount = _matching_mount(private_path, mount_table)
            if private_mount is None:
                raise SourceRootError('source_root_mountinfo_invalid',
                                      detail=f'no mount for private volume {name}: {private_path}')
            if private_mount.device != selected.device:
                continue
            private_subtree = _mounted_subtree(private_path, private_mount)
            if _overlap(selected_subtree, private_subtree):
                raise SourceRootError(
                    'source_root_private_overlap', path=normalized,
                    detail=(f'{name}: {private_path} shares device {selected.major}:{selected.minor} '
                            f'and mount subtree {selected_subtree} / {private_subtree}'))

        read_only_flag = getattr(os, 'ST_RDONLY', 1)
        statvfs_impl = os.fstatvfs if statvfs is None else statvfs
        try:
            filesystem = statvfs_impl(descriptor)
        except OSError as error:
            raise SourceRootError('source_root_readonly_unverified',
                                  path=normalized, detail=str(error)) from None
        flags = getattr(filesystem, 'f_flag', None)
        if flags is None:
            raise SourceRootError('source_root_readonly_unverified',
                                  path=normalized, detail='statvfs did not report f_flag')
        if not (flags & read_only_flag):
            raise SourceRootError('source_root_writable_filesystem', path=normalized)

        effective_uid = os.geteuid() if euid is None else euid
        effective_gid = os.getegid() if egid is None else egid
        effective_groups = set(os.getgroups()) if groups is None else set(groups)
        if _effective_write_mode(stat.S_IMODE(info.st_mode), info.st_uid, info.st_gid,
                                 effective_uid, effective_gid, effective_groups):
            raise SourceRootError('source_root_writable_permission', path=normalized)
        access_impl = _default_access if access is None else access
        try:
            writable = bool(access_impl(normalized, os.W_OK))
        except OSError as error:
            raise SourceRootError('source_root_permission',
                                  path=normalized, detail=str(error)) from None
        if writable:
            raise SourceRootError('source_root_writable_permission', path=normalized)
        return ValidatedSourceRoot(Path(normalized), selected.mount_point,
                                   selected.root, selected.device)
    finally:
        for descriptor in reversed(opened):
            try:
                os.close(descriptor)
            except OSError:
                pass


def _parse_roots_value(raw: str | None) -> tuple[Path, ...]:
    if raw is None:
        return ()
    if not isinstance(raw, str):
        raise SourceRootError('source_roots_invalid', detail='value is not a string')
    value = raw.strip()
    if not value:
        return ()
    if value[0] in '[{':
        try:
            items = json.loads(value)
        except (json.JSONDecodeError, ValueError):
            raise SourceRootError('source_roots_invalid', detail='invalid JSON array') from None
        if not isinstance(items, list) or any(not isinstance(item, str) for item in items):
            raise SourceRootError('source_roots_invalid', detail='JSON value must be an array of paths')
        roots = []
        for entry in items:
            if not entry.strip():
                raise SourceRootError('source_roots_invalid', detail='empty path entry')
            roots.append(Path(entry))
        return tuple(roots)
    entries = [item.strip() for item in value.split(os.pathsep)]
    roots = []
    for entry in entries:
        if not entry:
            raise SourceRootError('source_roots_invalid', detail='empty path entry')
        roots.append(Path(entry))
    return tuple(roots)


def declared_source_roots(environ: Mapping[str, str] | None = None) -> tuple[Path, ...]:
    env = os.environ if environ is None else environ
    return _parse_roots_value(env.get(SOURCE_ROOTS_ENV))


def startup_private_volumes(
    workspace: str | os.PathLike[str] | None = None,
    *,
    guard: str | os.PathLike[str] | None = None,
    scratch: str | os.PathLike[str] | None = None,
    extra: Mapping[str, Any] | None = None,
) -> dict[str, Path]:
    volumes: dict[str, Path] = {}
    if workspace is not None:
        volumes['workspace'] = Path(workspace)
    if guard is not None:
        volumes['guard'] = Path(guard)
    if scratch is not None:
        volumes['scratch'] = Path(scratch)
    if extra:
        volumes.update({name: Path(value) for name, value in extra.items() if value is not None})
    return volumes


def validate_startup_source_roots(
    roots: Sequence[str | os.PathLike[str]] | None = None,
    *,
    environ: Mapping[str, str] | None = None,
    private_volumes: Mapping[str, Any] | Callable[[], Mapping[str, Any]] | None = None,
    controlled_base: str | os.PathLike[str] = DEFAULT_SOURCE_ROOT_BASE,
    mounts: Sequence[MountEntry] | None = None,
    mountinfo_text: str | None = None,
    mountinfo_path: str | os.PathLike[str] | None = None,
    platform: str | None = None,
    **validator_kwargs: Any,
) -> tuple[ValidatedSourceRoot, ...]:
    declared = declared_source_roots(environ) if roots is None else tuple(Path(root) for root in roots)
    if not declared:
        return ()
    if not _platform_supported(platform):
        raise SourceRootError('source_root_platform_unsupported',
                              detail=str(sys.platform if platform is None else platform))
    if mounts is None:
        if mountinfo_text is not None:
            mounts = parse_mountinfo(mountinfo_text)
        else:
            mounts = parse_mountinfo(read_mountinfo(
                DEFAULT_MOUNTINFO_PATH if mountinfo_path is None else mountinfo_path))
    volumes = private_volumes() if callable(private_volumes) else private_volumes
    return tuple(
        validate_source_root(
            root,
            controlled_base=controlled_base,
            private_volumes=volumes,
            mounts=mounts,
            platform=platform,
            **validator_kwargs,
        )
        for root in declared
    )
