import errno
import os
from pathlib import Path
from types import SimpleNamespace

import pytest
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure import execution_files as files
from opendirector.infrastructure.execution_files import execution_file

pytestmark = pytest.mark.cpu


# Execution files

# Exercise real files/handles, including Windows reparse and replacement boundaries.


def test_execution_file_rejects_a_hardlink_to_an_outside_file(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_execution_file_rejects_a_hardlink_to_an_outside_file(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_nested_unicode_file_roundtrip_and_exclusive_creation(tmp_path)


def check_execution_file_rejects_a_hardlink_to_an_outside_file(tmp_path):
    work = tmp_path / 'work'
    work.mkdir()
    outside = tmp_path / 'private'
    outside.write_bytes(b'outside bytes')
    os.link(outside, work / 'input')
    with pytest.raises(ProjectError) as error:
        with execution_file(work, 'input'):
            pytest.fail('Hardlinked outside input was accepted')
    assert error.value.status == 403 and error.value.code == 'execution_file_link'
    assert outside.read_bytes() == b'outside bytes'


def check_nested_unicode_file_roundtrip_and_exclusive_creation(tmp_path):
    work = tmp_path / 'work'; work.mkdir()
    (work / 'nested').mkdir()
    name = 'nested/中文 🎬 包.zip'
    content = bytes(range(256)) * 4096
    with execution_file(work, name, create=True) as stream:
        assert not os.get_inheritable(stream.fileno())
        stream.write(content)
    with execution_file(work, str(work / name)) as stream:
        assert not os.get_inheritable(stream.fileno())
        assert stream.read() == content
        assert stream.seek(12) == 12
    with pytest.raises(OSError):
        with execution_file(work, name, create=True):
            pytest.fail('Existing output must not be overwritten')
    assert (work / name).read_bytes() == content


def test_lexical_escape_and_root_are_rejected(tmp_path_factory):
    for create in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        work = tmp_path / 'work'; work.mkdir()
        outside = tmp_path / 'outside.zip'; outside.write_bytes(b'outside')
        for name in ['../outside.zip', str(outside), str(work), '.']:
            with pytest.raises(ProjectError, match='本轮执行目录'):
                with execution_file(work, name, create=create):
                    pytest.fail('Outside path was opened')
        assert outside.read_bytes() == b'outside'


def test_failed_create_and_flush_preserve_platform_output_ownership(tmp_path, monkeypatch):
    work = tmp_path / 'work'; work.mkdir()
    preserved = work / 'preserved'; preserved.write_bytes(b'keep')
    with pytest.raises(RuntimeError, match='copy failed'):
        with execution_file(work, 'partial.zip', create=True) as stream:
            stream.write(b'partial')
            raise RuntimeError('copy failed')
    if os.name == 'nt': assert not (work / 'partial.zip').exists()
    else:
        assert (work / 'partial.zip').read_bytes() == b'partial'
        with pytest.raises(FileExistsError):
            with execution_file(work, 'partial.zip', create=True):
                pytest.fail('Retry overwrote incomplete output')
    def failed_sync(fd):
        raise OSError('flush failed')
    monkeypatch.setattr(os, 'fsync', failed_sync)
    with pytest.raises(OSError, match='flush failed'):
        with execution_file(work, 'flush.zip', create=True) as stream:
            stream.write(b'partial')
    if os.name == 'nt': assert not (work / 'flush.zip').exists()
    else:
        assert (work / 'flush.zip').read_bytes() == b'partial'
        (work / 'partial.zip').unlink(); (work / 'flush.zip').unlink()
    assert preserved.read_bytes() == b'keep'
    # Every directory handle is released, including on error.
    preserved.unlink(); work.rmdir()


def test_empty_files_and_directories_are_rejected(tmp_path):
    (tmp_path / 'empty').touch()
    (tmp_path / 'folder').mkdir()
    for name in ['empty', 'folder']:
        with pytest.raises(ProjectError, match='非空普通文件'):
            with execution_file(tmp_path, name):
                pytest.fail('Not a nonempty ordinary file')


def test_symbolic_links_are_not_followed(tmp_path):
    work = tmp_path / 'work'; work.mkdir()
    outside = tmp_path / 'outside'; outside.mkdir()
    target = outside / 'input'; target.write_bytes(b'outside')
    try:
        (work / 'link').symlink_to(target)
        (work / 'directory-link').symlink_to(outside, target_is_directory=True)
    except OSError as error:
        if getattr(error, 'winerror', None) == 1314:
            pytest.skip('Windows symlink privilege unavailable; junction tests run separately')
        raise
    for name, create in [('link', False), ('link', True), ('directory-link/input', False), ('directory-link/output', True)]:
        with pytest.raises(OSError):
            with execution_file(work, name, create=create):
                pytest.fail('Link traversal was allowed')
    assert target.read_bytes() == b'outside'
    assert not (outside / 'output').exists()


@pytest.mark.skipif(os.name != 'nt', reason='Windows file namespace')
@pytest.mark.parametrize('name', ['input:stream', 'input::$DATA', 'NUL', 'NUL.zip', 'CON',
                                  'COM1', 'LPT9.txt', 'trailing.', 'trailing ', 'sub/NUL/file',
                                  'sub./output', 'sub /output'])
def test_windows_device_aliases_and_alternate_streams_are_rejected(tmp_path, name):
    source = tmp_path / 'input'; source.write_bytes(b'keep')
    for create in [False, True]:
        with pytest.raises(OSError):
            with execution_file(tmp_path, name, create=create):
                pytest.fail('Special Windows filename was opened')
    assert source.read_bytes() == b'keep'
    assert sorted(p.name for p in tmp_path.iterdir()) == ['input']


@pytest.mark.skipif(os.name != 'nt', reason='Windows junctions need no symlink privilege')
def test_windows_junctions_are_rejected_even_when_the_target_is_inside_work(tmp_path):
    import _winapi
    work = tmp_path / 'work'; work.mkdir()
    for target in [tmp_path / 'outside', work / 'inside']:
        target.mkdir()
        (target / 'input').write_bytes(b'original')
        alias = work / 'alias'
        _winapi.CreateJunction(str(target), str(alias))
        try:
            for name, create in [('alias/input', False), ('alias/output', True)]:
                with pytest.raises(OSError):
                    with execution_file(work, name, create=create):
                        pytest.fail('Junction traversal was allowed')
            assert not (target / 'output').exists()
            assert (target / 'input').read_bytes() == b'original'
        finally:
            alias.rmdir()


@pytest.mark.skipif(os.name != 'nt', reason='Windows handle sharing')
def test_windows_open_directories_cannot_be_replaced_during_lookup(tmp_path, monkeypatch):
    from opendirector.infrastructure import windows_execution_files as windows
    child = tmp_path / 'nested'; child.mkdir()
    original = windows._open_relative
    attempted = []
    def open_then_replace(parent, name, **options):
        handle = original(parent, name, **options)
        if options.get('directory') and name == 'nested':
            with pytest.raises(OSError):
                child.rename(tmp_path / 'moved')
            attempted.append(name)
        return handle
    monkeypatch.setattr(windows, '_open_relative', open_then_replace)
    with execution_file(tmp_path, 'nested/output', create=True) as stream:
        stream.write(b'owned')
        with pytest.raises(OSError):
            (child / 'output').rename(child / 'replaced')
    assert attempted == ['nested']
    assert (child / 'output').read_bytes() == b'owned'
    child.rename(tmp_path / 'moved')  # No leaked ancestor handles.


@pytest.mark.skipif(os.name != 'nt', reason='Windows handle sharing')
def test_windows_input_cannot_be_rewritten_or_deleted_until_closed(tmp_path):
    target = tmp_path / 'input'; target.write_bytes(b'original')
    with execution_file(tmp_path, 'input') as stream:
        with pytest.raises(OSError): target.write_bytes(b'changed')
        with pytest.raises(OSError): target.unlink()
        assert stream.read() == b'original'
    target.write_bytes(b'after close')
    assert target.read_bytes() == b'after close'


def test_execution_root_and_ancestors_cannot_redirect_file_access(tmp_path_factory):
    for absolute in [False, True]:
        for create in [False, True]:
            for component in ['work', 'turn', 'agent-runs']:
                tmp_path = tmp_path_factory.mktemp('case')
                from process_helpers import directory_link
                work = tmp_path / 'project/agent-runs/turn/work'
                work.mkdir(parents=True)
                anchor = {'work': work, 'turn': work.parent, 'agent-runs': work.parent.parent}[component]
                outside = tmp_path / 'outside'
                outside_work = outside / work.relative_to(anchor)
                outside_work.mkdir(parents=True)
                sentinel = outside_work / 'input'
                sentinel.write_bytes(b'outside must stay private')
                anchor.rename(anchor.with_name(anchor.name + '-original'))
                directory_link(anchor, outside)
                name = 'output' if create else 'input'
                try:
                    with pytest.raises(OSError):
                        with execution_file(work, str(work / name) if absolute else name, create=create):
                            pytest.fail('Redirected root was accepted')
                    assert sentinel.read_bytes() == b'outside must stay private'
                    assert not (outside_work / 'output').exists()
                finally:
                    anchor.rmdir() if os.name == 'nt' else anchor.unlink()


def test_root_replacement_during_component_lookup_never_reaches_outside(tmp_path_factory):
    for create in [False, True]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_root_replacement_during_component_lookup_never_reaches_outside(tmp_path, monkeypatch, create)


def check_root_replacement_during_component_lookup_never_reaches_outside(tmp_path, monkeypatch, create):
    from opendirector.infrastructure import execution_files as files
    from process_helpers import directory_link
    work = tmp_path / 'work'; work.mkdir()
    (work / 'input').write_bytes(b'owned')
    moved = tmp_path / 'moved'
    outside = tmp_path / 'outside'; outside.mkdir()
    (outside / 'input').write_bytes(b'outside')
    state = dict(attempted=False, linked=False, blocked=False)
    if os.name == 'nt':
        from opendirector.infrastructure import windows_execution_files as implementation
        original = implementation._open_relative
        attribute = '_open_relative'
    else:
        implementation, original, attribute = files.os, files.os.open, 'open'
    def replacing(name_or_parent, *args, **kwargs):
        name = args[0] if os.name == 'nt' else name_or_parent
        if name == 'work' and not state['attempted']:
            state['attempted'] = True
            try:
                work.rename(moved)
                directory_link(work, outside)
                state['linked'] = True
            except OSError:
                state['blocked'] = True
        return original(name_or_parent, *args, **kwargs)
    monkeypatch.setattr(implementation, attribute, replacing)
    if os.name != 'nt':
        monkeypatch.setattr(files.os, 'supports_dir_fd', {*os.supports_dir_fd, replacing})
    try:
        try:
            with execution_file(work, 'output' if create else 'input', create=create) as stream:
                assert state['blocked'] and not state['linked']
                if create:
                    stream.write(b'owned output')
                else:
                    assert stream.read() == b'owned'
        except OSError:
            assert state['attempted']
        assert state['attempted']
        assert (outside / 'input').read_bytes() == b'outside'
        assert not (outside / 'output').exists()
    finally:
        if state['linked']:
            work.rmdir() if os.name == 'nt' else work.unlink()


def test_bound_root_survives_ancestor_replacement_before_file_open(tmp_path_factory):
    for create in [False, True]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_bound_root_survives_ancestor_replacement_before_file_open(tmp_path, monkeypatch, create)


def check_bound_root_survives_ancestor_replacement_before_file_open(tmp_path, monkeypatch, create):
    from opendirector.infrastructure import execution_files as files
    from process_helpers import directory_link
    turn = tmp_path / 'turn'
    work = turn / 'work'; work.mkdir(parents=True)
    (work / 'input').write_bytes(b'owned')
    outside = tmp_path / 'outside'
    (outside / 'work').mkdir(parents=True)
    (outside / 'work/input').write_bytes(b'outside')
    moved = tmp_path / 'moved'
    state = dict(attempted=False, linked=False, moved=False)
    filename = 'output' if create else 'input'
    if os.name == 'nt':
        from opendirector.infrastructure import windows_execution_files as implementation
        original, attribute = implementation._open_relative, '_open_relative'
    else:
        implementation, original, attribute = files.os, files.os.open, 'open'
    def replacing(name_or_parent, *args, **kwargs):
        name = args[0] if os.name == 'nt' else name_or_parent
        if name == filename and not state['attempted']:
            state['attempted'] = True
            try:
                turn.rename(moved)
                state['moved'] = True
                directory_link(turn, outside)
                state['linked'] = True
            except OSError:
                pass  # Windows may block renaming an ancestor of the pinned root.
        return original(name_or_parent, *args, **kwargs)
    monkeypatch.setattr(implementation, attribute, replacing)
    if os.name != 'nt':
        monkeypatch.setattr(files.os, 'supports_dir_fd', {*os.supports_dir_fd, replacing})
    try:
        with execution_file(work, filename, create=create) as stream:
            if create:
                stream.write(b'owned output')
            else:
                assert stream.read() == b'owned'
        assert state['attempted']
        actual_work = moved / 'work' if state['moved'] else work
        assert (actual_work / 'input').read_bytes() == b'owned'
        if create:
            assert (actual_work / 'output').read_bytes() == b'owned output'
        assert (outside / 'work/input').read_bytes() == b'outside'
        assert not (outside / 'work/output').exists()
    finally:
        if state['linked']:
            turn.rmdir() if os.name == 'nt' else turn.unlink()


# Posix execution files

# POSIX ownership/error paths use real syscalls on POSIX, a dir-fd adapter on Windows.
#
# The Windows adapter exercises Python control flow and real CRT descriptors; it
# is explicitly not evidence that Linux/macOS syscalls have been tested.


def make_posix_files_case(monkeypatch):
    actual = os
    proxy = SimpleNamespace(**{name: getattr(actual, name) for name in dir(actual) if not name.startswith('__')})
    opened, duplicated, closed, paths = [], [], [], {}
    if os.name == 'nt':
        import ctypes
        import msvcrt

        from opendirector.infrastructure.windows_execution_files import kernel
        def opening(path, flags, mode=0o600, *, dir_fd=None):
            path = Path(path) if dir_fd is None else paths[dir_fd] / path
            creating = bool(flags & actual.O_CREAT)
            handle = kernel.CreateFileW(str(path), 0x40000000 if creating else 0x80000000,
                7, None, 1 if creating else 3, 0x02000000 | 0x00200000, None)
            if handle == ctypes.c_void_p(-1).value:
                raise ctypes.WinError(ctypes.get_last_error())
            fd = msvcrt.open_osfhandle(handle, actual.O_WRONLY if creating else actual.O_RDONLY)
            paths[fd] = path
            opened.append(fd)
            return fd
        def unlinking(path, *, dir_fd=None):
            (Path(path) if dir_fd is None else paths[dir_fd] / path).unlink()
        proxy.name = 'posix'
        proxy.O_NOFOLLOW = 1 << 26
        proxy.O_DIRECTORY = 1 << 27
        proxy.O_NONBLOCK = 0
        proxy.unlink = unlinking
    else:
        def opening(*args, **kwargs):
            fd = actual.open(*args, **kwargs)
            opened.append(fd)
            return fd
    def duplicating(fd):
        duplicate = actual.dup(fd)
        duplicated.append(duplicate)
        return duplicate
    def closing(fd):
        actual.close(fd)
        closed.append(fd)
    proxy.open, proxy.dup, proxy.close = opening, duplicating, closing
    proxy.supports_dir_fd = {*actual.supports_dir_fd, opening}
    monkeypatch.setattr(files, 'os', proxy)
    return proxy, opened, duplicated, closed


@pytest.fixture
def posix_files(monkeypatch):
    return make_posix_files_case(monkeypatch)


def test_posix_rejects_non_regular_or_empty_inputs_before_dup(tmp_path_factory):
    for kind in ['directory', 'empty']:
        with pytest.MonkeyPatch.context() as monkeypatch:
            posix_files = make_posix_files_case(monkeypatch)
            tmp_path = tmp_path_factory.mktemp('case')
            proxy, opened, duplicated, closed = posix_files
            target = tmp_path / 'input'
            target.mkdir() if kind == 'directory' else target.touch()
            for _ in range(100):
                with pytest.raises(ProjectError, match='非空普通文件'):
                    with files.execution_file(tmp_path, 'input'):
                        pytest.fail('Invalid input was yielded')
            assert duplicated == []
            assert len(opened) == len(closed)


def test_posix_fdopen_failures_close_original_and_duplicate(tmp_path_factory):
    for failure in [OSError, RuntimeError]:
        for create in [False, True]:
            with pytest.MonkeyPatch.context() as monkeypatch:
                posix_files = make_posix_files_case(monkeypatch)
                tmp_path = tmp_path_factory.mktemp('case')
                check_posix_fdopen_failures_close_original_and_duplicate(tmp_path, posix_files, create, failure)


def check_posix_fdopen_failures_close_original_and_duplicate(tmp_path, posix_files, create, failure):
    proxy, opened, duplicated, closed = posix_files
    if not create:
        (tmp_path / 'input').write_bytes(b'owned')
    sentinel = tmp_path / 'preserved'; sentinel.write_bytes(b'keep')
    def failed_fdopen(*args):
        raise failure('fdopen failed')
    proxy.fdopen = failed_fdopen
    for _ in range(30):
        with pytest.raises(failure, match='fdopen failed'):
            with files.execution_file(tmp_path, 'output' if create else 'input', create=create):
                pytest.fail('Failed wrapper was yielded')
        if create:
            assert (tmp_path / 'output').read_bytes() == b''
            (tmp_path / 'output').unlink()
    assert len(duplicated) == 30
    assert len(closed) == len(opened) + len(duplicated)
    for fd in set(opened + duplicated):
        with pytest.raises(OSError) as error:
            os.fstat(fd)
        assert error.value.errno == errno.EBADF
    assert sentinel.read_bytes() == b'keep'


def test_posix_dup_failure_releases_directories_and_file(tmp_path_factory):
    for create in [False, True]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            posix_files = make_posix_files_case(monkeypatch)
            tmp_path = tmp_path_factory.mktemp('case')
            check_posix_dup_failure_releases_directories_and_file(tmp_path, posix_files, create)


def check_posix_dup_failure_releases_directories_and_file(tmp_path, posix_files, create):
    proxy, opened, duplicated, closed = posix_files
    (tmp_path / 'input').write_bytes(b'keep')
    def failed_dup(fd):
        raise OSError('dup failed')
    proxy.dup = failed_dup
    with pytest.raises(OSError, match='dup failed'):
        with files.execution_file(tmp_path, 'output' if create else 'input', create=create):
            pytest.fail('Failed duplicate was yielded')
    assert duplicated == []
    assert len(opened) == len(closed)
    if create: assert (tmp_path / 'output').read_bytes() == b''
    else: assert not (tmp_path / 'output').exists()
    assert (tmp_path / 'input').read_bytes() == b'keep'


def test_posix_regular_binary_file_roundtrip_and_exclusive_creation(tmp_path, posix_files):
    _, opened, duplicated, _ = posix_files
    content = b'\x00\r\n\xff' * 4096
    with files.execution_file(tmp_path, '中文.bin', create=True) as stream:
        assert not os.get_inheritable(stream.fileno())
        stream.write(content)
    with files.execution_file(tmp_path, '中文.bin') as stream:
        assert not os.get_inheritable(stream.fileno())
        assert stream.read() == content
    with pytest.raises(OSError):
        with files.execution_file(tmp_path, '中文.bin', create=True):
            pytest.fail('Existing file was overwritten')
    assert (tmp_path / '中文.bin').read_bytes() == content
    for fd in set(opened + duplicated):
        with pytest.raises(OSError):
            os.fstat(fd)


@pytest.mark.skipif(os.name == 'nt', reason='requires POSIX rename of an open file')
@pytest.mark.parametrize('replacement', [False, True])
def test_posix_failed_output_never_unlinks_a_replaced_name(tmp_path, posix_files, replacement):
    _, opened, duplicated, _ = posix_files
    target, moved = tmp_path / 'output', tmp_path / 'moved'
    with pytest.raises(RuntimeError, match='export failed'):
        with files.execution_file(tmp_path, 'output', create=True) as stream:
            stream.write(b'owned partial output')
            target.rename(moved)
            if replacement: target.write_bytes(b'other writer bytes')
            raise RuntimeError('export failed')
    assert moved.read_bytes() == b'owned partial output'
    if replacement:
        assert target.read_bytes() == b'other writer bytes'
        with pytest.raises(FileExistsError):
            with files.execution_file(tmp_path, 'output', create=True):
                pytest.fail('Retry overwrote another writer')
    else: assert not target.exists()
    for fd in set(opened + duplicated):
        with pytest.raises(OSError): os.fstat(fd)
