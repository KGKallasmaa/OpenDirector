import json
import os
import subprocess
import sys
from pathlib import Path
from types import SimpleNamespace

import pytest

from opendirector.infrastructure import source_mounts as mounts

pytestmark = pytest.mark.cpu


def encode_mount_path(path):
    text = str(path)
    return (text.replace('\\', '\\134').replace(' ', '\\040')
            .replace('\t', '\\011').replace('\n', '\\012'))


def mount_line(mount_id, mount_point, device, *, root='/', read_only=True, parent=0):
    options = 'ro,relatime' if read_only else 'rw,relatime'
    return (f'{mount_id} {parent} {device} {encode_mount_path(root)} '
            f'{encode_mount_path(mount_point)} {options} - ext4 source '
            f'{"ro" if read_only else "rw"}')


def device_of(path):
    facts = os.stat(path)
    return f'{os.major(facts.st_dev)}:{os.minor(facts.st_dev)}'


def mount_table(*lines):
    root = mount_line(1, '/', '999:999', read_only=False)
    return '\n'.join([root, *lines]) + '\n'


def library(tmp_path, name='photos'):
    base = tmp_path / 'libraries'
    root = base / name
    root.mkdir(parents=True)
    return base, root


def read_only_kwargs(root, **overrides):
    facts = os.stat(root)
    values = {
        'euid': facts.st_uid + 1,
        'egid': facts.st_gid + 1,
        'groups': [],
        'access': lambda _path, _mode: False,
        'statvfs': lambda _fd: SimpleNamespace(f_flag=os.ST_RDONLY),
    }
    values.update(overrides)
    return values


def snapshot(root):
    entries = {}
    for path in sorted(root.rglob('*')):
        facts = path.lstat()
        entries[str(path.relative_to(root))] = (
            facts.st_mode, facts.st_size, facts.st_mtime_ns, facts.st_ino)
    directory = root.lstat()
    return sorted(item.name for item in root.iterdir()), entries, directory.st_mtime_ns


def assert_error(code, function, *args, **kwargs):
    with pytest.raises(mounts.SourceRootError) as error:
        function(*args, **kwargs)
    assert error.value.code == code
    assert error.value.message_zh and error.value.message_en
    assert error.value.message_zh in str(error.value)
    assert error.value.message_en in str(error.value)
    return error.value


def test_valid_readonly_root_preserves_listing_metadata_and_opens_read_only(tmp_path, monkeypatch):
    base, root = library(tmp_path)
    (root / 'clip.mp4').write_bytes(b'video bytes')
    (root / 'album').mkdir()
    (root / 'album' / 'note.txt').write_text('keep', encoding='utf-8')
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/photos', read_only=True))
    before = snapshot(root)
    flags_seen = []
    original_open = os.open

    def recording_open(path, flags, *args, **kwargs):
        flags_seen.append(flags)
        return original_open(path, flags, *args, **kwargs)

    with monkeypatch.context() as patch:
        patch.setattr(mounts.os, 'open', recording_open)
        result = mounts.validate_source_root(
            root, controlled_base=base, mountinfo_text=table,
            **read_only_kwargs(root))
    assert result.path == Path(str(root))
    assert result.mount_point == str(root)
    assert result.mount_root == '/photos'
    assert result.device == (os.major(os.stat(root).st_dev), os.minor(os.stat(root).st_dev))
    assert flags_seen
    assert all(not (flags & (os.O_WRONLY | os.O_RDWR | os.O_CREAT)) for flags in flags_seen)
    assert snapshot(root) == before


def test_writable_mount_is_rejected(tmp_path):
    base, root = library(tmp_path)
    table = mount_table(mount_line(2, root, device_of(root), root='/', read_only=False))
    assert_error('source_root_writable_mount', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))


@pytest.mark.parametrize('read_only', [True, False])
def test_root_filesystem_mount_is_rejected_even_when_read_only(tmp_path, read_only):
    base, root = library(tmp_path)
    table = mount_line(1, '/', '999:999', read_only=read_only)
    assert_error('source_root_root_filesystem', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))


def test_root_path_with_root_controlled_base_is_rejected_as_root_filesystem():
    table = mount_line(1, '/', '999:999', read_only=True)
    assert_error('source_root_root_filesystem', mounts.validate_source_root,
                 '/', controlled_base='/', mountinfo_text=table,
                 **read_only_kwargs(Path('/')))


def test_symlink_escape_and_ancestor_symlink_are_rejected(tmp_path):
    base, root = library(tmp_path)
    outside = tmp_path / 'outside'
    outside.mkdir()
    (outside / 'secret.txt').write_text('private', encoding='utf-8')
    link = base / 'linked-root'
    link.symlink_to(outside, target_is_directory=True)
    table = mount_table(mount_line(2, link, device_of(root), root='/', read_only=True))
    assert_error('source_root_symlink', mounts.validate_source_root,
                 link, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))

    ancestor = base / 'alias'
    ancestor.symlink_to(root, target_is_directory=True)
    child = ancestor / 'album'
    table = mount_table(mount_line(2, child, device_of(root), root='/', read_only=True))
    assert_error('source_root_symlink', mounts.validate_source_root,
                 child, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))


def test_nested_mount_under_authorized_root_is_rejected(tmp_path):
    base, root = library(tmp_path)
    nested = root / 'album'
    nested.mkdir()
    table = mount_table(
        mount_line(2, root, device_of(root), root='/', read_only=True),
        mount_line(3, nested, '888:888', root='/', read_only=True, parent=2),
    )
    error = assert_error('source_root_nested_mount', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         **read_only_kwargs(root))
    assert str(nested) in error.detail


@pytest.mark.parametrize('alias_root', ['/photos', '/photos/sub', '/'])
def test_writable_alias_of_same_device_and_mount_root_is_rejected(tmp_path, alias_root):
    base, root = library(tmp_path)
    device = device_of(root)
    alias = tmp_path / 'writable-alias'
    table = mount_table(
        mount_line(2, root, device, root='/photos', read_only=True),
        mount_line(3, alias, device, root=alias_root, read_only=False, parent=1),
    )
    assert_error('source_root_writable_alias', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))


def test_same_device_nonoverlapping_sibling_subtree_is_allowed(tmp_path):
    base, root = library(tmp_path, 'photos')
    device = device_of(root)
    other = tmp_path / 'projects'
    table = mount_table(
        mount_line(2, root, device, root='/photos', read_only=True),
        mount_line(3, other, device, root='/projects', read_only=False, parent=1),
    )
    result = mounts.validate_source_root(
        root, controlled_base=base, mountinfo_text=table,
        **read_only_kwargs(root))
    assert result.path == Path(str(root))


def test_writable_alias_disjoint_sibling_on_shared_parent_mount_is_allowed(tmp_path):
    base, root = library(tmp_path, 'photos')
    device = device_of(root)
    projects = tmp_path / 'projects'
    table = mount_table(
        mount_line(2, base, device, root='/', read_only=True),
        mount_line(3, projects, device, root='/projects', read_only=False, parent=1),
    )
    result = mounts.validate_source_root(
        root, controlled_base=base, mountinfo_text=table,
        **read_only_kwargs(root))
    assert result.path == Path(str(root))


def test_unrelated_special_mount_root_does_not_block_validation(tmp_path):
    base, root = library(tmp_path)
    namespace = tmp_path / 'namespace'
    namespace.mkdir()
    table = mount_table(
        mount_line(2, root, device_of(root), root='/photos', read_only=True),
        mount_line(3, namespace, '222:222', root='mnt:[4026532298]', read_only=False, parent=1),
    )
    parsed = mounts.parse_mountinfo(table)
    assert any(entry.root == 'mnt:[4026532298]' for entry in parsed)
    result = mounts.validate_source_root(
        root, controlled_base=base, mountinfo_text=table, **read_only_kwargs(root))
    assert result.path == Path(str(root))


def test_selected_special_mount_root_is_rejected(tmp_path):
    base, root = library(tmp_path)
    table = mount_table(
        mount_line(2, root, device_of(root), root='mnt:[4026532298]', read_only=True))
    error = assert_error('source_root_mount_root_unverifiable', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         **read_only_kwargs(root))
    assert 'mnt:[4026532298]' in error.detail


def test_same_device_alias_with_special_mount_root_is_rejected(tmp_path):
    base, root = library(tmp_path)
    device = device_of(root)
    alias = tmp_path / 'alias'
    table = mount_table(
        mount_line(2, root, device, root='/photos', read_only=True),
        mount_line(3, alias, device, root='mnt:[4026532298]', read_only=False, parent=1),
    )
    error = assert_error('source_root_mount_root_unverifiable', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         **read_only_kwargs(root))
    assert 'mnt:[4026532298]' in error.detail


def test_same_device_private_mount_with_special_mount_root_is_rejected(tmp_path):
    base, root = library(tmp_path, 'travel')
    device = device_of(root)
    private_mount = tmp_path / 'private-volume'
    private_mount.mkdir()
    table = mount_table(
        mount_line(2, base, device, root='/', read_only=True),
        mount_line(3, private_mount, device, root='mnt:[4026532298]', read_only=True, parent=1),
    )
    error = assert_error('source_root_mount_root_unverifiable', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         private_volumes={'workspace': private_mount},
                         **read_only_kwargs(root))
    assert 'mnt:[4026532298]' in error.detail


@pytest.mark.parametrize('name', ['workspace', 'credentials', 'keys', 'guard', 'scratch'])
def test_private_volume_path_overlap_is_rejected(tmp_path, name):
    base, root = library(tmp_path, 'library')
    private = root / 'private'
    table = mount_table(mount_line(2, base, device_of(root), root='/', read_only=True))
    error = assert_error('source_root_private_overlap', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         private_volumes={name: private}, **read_only_kwargs(root))
    assert name in error.detail


@pytest.mark.parametrize('name', ['workspace', 'credentials', 'keys', 'guard', 'scratch'])
def test_private_volume_sibling_on_shared_parent_mount_is_allowed(tmp_path, name):
    base, root = library(tmp_path, 'travel')
    private = base / name
    private.mkdir()
    table = mount_table(mount_line(2, base, device_of(root), root='/', read_only=True))
    result = mounts.validate_source_root(
        root, controlled_base=base, mountinfo_text=table,
        private_volumes={name: private}, **read_only_kwargs(root))
    assert result.path == Path(str(root))


@pytest.mark.parametrize('name', ['workspace', 'credentials', 'keys', 'guard', 'scratch'])
def test_private_volume_mount_subtree_true_overlap_is_rejected(tmp_path, name):
    base, root = library(tmp_path, 'library')
    device = device_of(root)
    private_mount = tmp_path / f'private-{name}'
    private_mount.mkdir()
    table = mount_table(
        mount_line(2, base, device, root='/travel', read_only=True),
        mount_line(3, private_mount, device, root='/travel/library', read_only=True, parent=1),
    )
    error = assert_error('source_root_private_overlap', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=table,
                         private_volumes={name: private_mount}, **read_only_kwargs(root))
    assert name in error.detail


def test_missing_and_non_directory_paths_are_rejected(tmp_path):
    base, root = library(tmp_path)
    table = mount_table(mount_line(2, base, device_of(root), root='/', read_only=True))
    missing = base / 'missing'
    assert_error('source_root_not_found', mounts.validate_source_root,
                 missing, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))
    ordinary = base / 'file.txt'
    ordinary.write_text('not a directory', encoding='utf-8')
    assert_error('source_root_not_directory', mounts.validate_source_root,
                 ordinary, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))


def test_path_syntax_controlled_base_and_device_mismatch(tmp_path):
    base, root = library(tmp_path)
    device = device_of(root)
    table = mount_table(mount_line(2, base, device, root='/', read_only=True))
    assert_error('source_root_invalid_path', mounts.validate_source_root,
                 'libraries/photos', controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))
    assert_error('source_root_invalid_path', mounts.validate_source_root,
                 str(base / '..' / 'escape'), controlled_base=base,
                 mountinfo_text=table, **read_only_kwargs(root))
    assert_error('source_root_outside_base', mounts.validate_source_root,
                 tmp_path / 'outside', controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root))

    parent_mount = tmp_path
    outside_mount_table = mount_table(
        mount_line(2, parent_mount, device, root='/', read_only=True))
    assert_error('source_root_outside_base', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=outside_mount_table,
                 **read_only_kwargs(root))

    mismatch_table = mount_table(mount_line(2, base, '777:777', root='/', read_only=True))
    error = assert_error('source_root_mount_mismatch', mounts.validate_source_root,
                         root, controlled_base=base, mountinfo_text=mismatch_table,
                         **read_only_kwargs(root))
    assert '777:777' in error.detail


def test_mountinfo_octal_escapes_longest_prefix_and_mount_selection(tmp_path):
    parsed = mounts.parse_mountinfo(
        mount_line(2, '/mount point\twith\nchars\\x', '8:9', root='/root with space', read_only=True))
    assert parsed[0].mount_point == '/mount point\twith\nchars\\x'
    assert parsed[0].root == '/root with space'
    assert parsed[0].read_only is True

    base, root = library(tmp_path, 'travel photos')
    parent = base
    table = mount_table(
        mount_line(2, parent, '111:111', root='/', read_only=False),
        mount_line(3, root, device_of(root), root='/photos', read_only=True, parent=2),
    )
    result = mounts.validate_source_root(
        root, controlled_base=base, mountinfo_text=table,
        **read_only_kwargs(root))
    assert result.mount_point == str(root)
    assert result.device == tuple(int(part) for part in device_of(root).split(':'))


def test_mountinfo_malformed_is_rejected():
    assert_error('source_root_mountinfo_invalid', mounts.parse_mountinfo, 'broken line\n')
    assert_error('source_root_mountinfo_invalid', mounts.parse_mountinfo,
                 '1 0 bad / / rw - ext4 source rw\n')


def test_effective_permission_and_statvfs_write_checks_are_enforced(tmp_path):
    base, root = library(tmp_path)
    root.chmod(0o755)
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/', read_only=True))
    facts = os.stat(root)

    assert_error('source_root_writable_permission', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root, euid=facts.st_uid, egid=facts.st_gid + 1, groups=[]))

    try:
        root.chmod(0o775)
        assert_error('source_root_writable_permission', mounts.validate_source_root,
                     root, controlled_base=base, mountinfo_text=table,
                     **read_only_kwargs(root, euid=facts.st_uid + 1,
                                        egid=facts.st_gid, groups=[]))
    finally:
        root.chmod(0o755)

    assert_error('source_root_writable_permission', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root, access=lambda _path, _mode: True))
    assert_error('source_root_writable_filesystem', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root, statvfs=lambda _fd: SimpleNamespace(f_flag=0)))
    assert_error('source_root_readonly_unverified', mounts.validate_source_root,
                 root, controlled_base=base, mountinfo_text=table,
                 **read_only_kwargs(root, statvfs=lambda _fd: SimpleNamespace()))


def test_unreadable_directory_is_rejected(tmp_path):
    if os.geteuid() == 0:
        pytest.skip('root bypasses directory permission bits; covered by injected identity/access checks')
    base, root = library(tmp_path)
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/', read_only=True))
    root.chmod(0o000)
    try:
        assert_error('source_root_permission', mounts.validate_source_root,
                     root, controlled_base=base, mountinfo_text=table,
                     **read_only_kwargs(root))
    finally:
        root.chmod(0o755)


def test_declared_source_roots_accepts_pathsep_json_and_rejects_invalid_values():
    assert mounts.declared_source_roots({}) == ()
    assert mounts.declared_source_roots({mounts.SOURCE_ROOTS_ENV: '   '}) == ()
    assert mounts.declared_source_roots({
        mounts.SOURCE_ROOTS_ENV: f'/alpha{os.pathsep}/beta path'}) == (
            Path('/alpha'), Path('/beta path'))
    assert mounts.declared_source_roots({
        mounts.SOURCE_ROOTS_ENV: json.dumps(['/alpha', '/beta path'])}) == (
            Path('/alpha'), Path('/beta path'))
    assert mounts.declared_source_roots({mounts.SOURCE_ROOTS_ENV: '[]'}) == ()
    for invalid in ['[', '{"path": "/alpha"}', '[1, 2]', '["/alpha", ""]', '[""]',
                    '["/alpha", "   "]', f'/alpha{os.pathsep}', f'{os.pathsep}/alpha',
                    os.pathsep]:
        assert_error('source_roots_invalid', mounts.declared_source_roots,
                     {mounts.SOURCE_ROOTS_ENV: invalid})


def test_startup_empty_roots_is_side_effect_free(monkeypatch):
    def fail(*_args, **_kwargs):
        raise AssertionError('empty source root startup must not inspect mounts or files')

    monkeypatch.setattr(mounts, 'read_mountinfo', fail)
    monkeypatch.setattr(mounts, 'parse_mountinfo', fail)
    monkeypatch.setattr(mounts, '_open_directory_no_symlinks', fail)
    assert mounts.validate_startup_source_roots(environ={}) == ()
    assert mounts.validate_startup_source_roots(
        environ={mounts.SOURCE_ROOTS_ENV: ''}) == ()
    assert mounts.validate_startup_source_roots(roots=[], environ={
        mounts.SOURCE_ROOTS_ENV: '/ignored'}) == ()


def test_shared_startup_helper_passes_and_fails_closed(tmp_path):
    base, root = library(tmp_path)
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/photos', read_only=True))
    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    results = mounts.validate_startup_source_roots(
        [root], environ={}, private_volumes={'workspace': workspace},
        controlled_base=base, mountinfo_text=table, platform='linux',
        **read_only_kwargs(root))
    assert len(results) == 1
    assert results[0].path == Path(str(root))

    bad = mount_table(mount_line(2, root, device, root='/photos', read_only=False))
    assert_error('source_root_writable_mount', mounts.validate_startup_source_roots,
                 [root], environ={}, private_volumes={'workspace': workspace},
                 controlled_base=base, mountinfo_text=bad, platform='linux',
                 **read_only_kwargs(root))


def test_container_startup_rejects_declared_invalid_roots_and_skips_when_empty(tmp_path, monkeypatch):
    from opendirector_api.server import validate_container_source_roots

    workspace = tmp_path / 'workspace'
    guard = tmp_path / 'guard'
    workspace.mkdir()
    guard.mkdir()

    def fail(*_args, **_kwargs):
        raise AssertionError('no declared roots must not read mountinfo')

    monkeypatch.setattr(mounts, 'read_mountinfo', fail)
    assert validate_container_source_roots(workspace, guard, environ={}) == ()

    base, root = library(tmp_path)
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/photos', read_only=True))
    scratch = tmp_path / 'scratch'
    results = validate_container_source_roots(
        workspace, guard, environ={mounts.SOURCE_ROOTS_ENV: str(root)}, scratch=scratch,
        controlled_base=base, mountinfo_text=table, platform='linux',
        **read_only_kwargs(root))
    assert [item.path for item in results] == [Path(str(root))]

    assert_error('source_root_writable_mount', validate_container_source_roots,
                 workspace, guard, environ={mounts.SOURCE_ROOTS_ENV: str(root)},
                 scratch=scratch, controlled_base=base, mountinfo_text=mount_table(
                     mount_line(2, root, device, root='/photos', read_only=False)),
                 platform='linux', **read_only_kwargs(root))
    assert_error('source_root_not_found', validate_container_source_roots,
                 workspace, guard,
                 environ={mounts.SOURCE_ROOTS_ENV: str(base / 'missing')},
                 scratch=scratch, controlled_base=base, mountinfo_text=table, platform='linux',
                 **read_only_kwargs(root))


def test_desktop_startup_noop_and_unsupported_platform_rejection(tmp_path, monkeypatch):
    from opendirector_api import desktop as desktop_api

    workspace = tmp_path / 'workspace'
    workspace.mkdir()
    folder = SimpleNamespace(repository=workspace)
    calls = []

    def fail(*_args, **_kwargs):
        raise AssertionError('must not be called')

    def gettempdir():
        calls.append('tempdir')
        return str(tmp_path / 'temp')

    original_parse_mountinfo = mounts.parse_mountinfo
    original_open = mounts._open_directory_no_symlinks
    monkeypatch.setattr(mounts, 'read_mountinfo', fail)
    monkeypatch.setattr(mounts, 'parse_mountinfo', fail)
    monkeypatch.setattr(mounts, '_open_directory_no_symlinks', fail)
    monkeypatch.setattr(desktop_api.tempfile, 'gettempdir', gettempdir)

    assert desktop_api.validate_desktop_source_roots(folder, environ={}) == ()
    assert desktop_api.validate_desktop_source_roots(
        folder, environ={mounts.SOURCE_ROOTS_ENV: ''}) == ()
    assert calls == []

    error = assert_error('source_root_platform_unsupported',
                         desktop_api.validate_desktop_source_roots,
                         folder, environ={mounts.SOURCE_ROOTS_ENV: str(tmp_path / 'library')},
                         platform='darwin')
    assert 'darwin' in error.detail
    assert calls == []

    monkeypatch.setattr(mounts, 'parse_mountinfo', original_parse_mountinfo)
    monkeypatch.setattr(mounts, '_open_directory_no_symlinks', original_open)
    base, root = library(tmp_path)
    device = device_of(root)
    table = mount_table(mount_line(2, root, device, root='/photos', read_only=True))
    results = desktop_api.validate_desktop_source_roots(
        folder, environ={mounts.SOURCE_ROOTS_ENV: str(root)}, platform='linux',
        controlled_base=base, mountinfo_text=table, **read_only_kwargs(root))
    assert [item.path for item in results] == [Path(str(root))]
    assert calls == ['tempdir']

    assert_error('source_root_writable_mount', desktop_api.validate_desktop_source_roots,
                 folder, environ={mounts.SOURCE_ROOTS_ENV: str(root)}, platform='linux',
                 controlled_base=base, mountinfo_text=mount_table(
                     mount_line(2, root, device, root='/photos', read_only=False)),
                 **read_only_kwargs(root))
def test_desktop_host_startup_emits_fatal_for_invalid_declared_source_root(tmp_path):
    data = tmp_path / 'data'
    desktop_data = tmp_path / 'desktop-data'
    env = {
        **os.environ,
        'OPENDIRECTOR_ROOT': str(data),
        'OPENDIRECTOR_DESKTOP_DATA': str(desktop_data),
        'OPENDIRECTOR_SOURCE_ROOTS': 'relative/library',
        'PYTHONPATH': os.pathsep.join([
            str(Path(__file__).resolve().parents[3] / 'packages' / 'core' / 'src'),
            str(Path(__file__).resolve().parents[3] / 'apps' / 'api' / 'src'),
        ]),
    }
    process = subprocess.run(
        [sys.executable, '-m', 'opendirector_api.desktop'],
        input=json.dumps({'type': 'initialize', 'version': 1}) + '\n',
        capture_output=True, text=True, timeout=20, env=env)
    assert process.returncode == 1
    events = [json.loads(line) for line in process.stdout.splitlines() if line.startswith('{')]
    assert events[0] == {'type': 'starting', 'version': 1}
    assert events[-1]['type'] == 'fatal'
    assert '源目录路径必须是' in events[-1]['message']
    assert 'Source root must be an absolute path' in events[-1]['message']
    assert not desktop_data.exists()
    assert not data.exists()
