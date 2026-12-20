import asyncio
import os
import struct
import subprocess
import sys
import threading
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import AsyncMock, patch
from uuid import uuid4

import pytest
from opendirector.agent import owner_rights as rights
from opendirector.agent.directory_links import link_directory, unlink_directory
from process_helpers import directory_link

# Owner rights

# Owner projection keeps the original access policy and confines all ACL edits.


USER = bytes.fromhex('010100000000000515000000')
WORLD = bytes.fromhex('010100000000000100000000')


def acl(*entries):
    return rights._acl(b'\x02\0', list(entries))


def entries(value):
    return rights._entries(value)


@pytest.mark.cpu
def test_owner_projection_leaves_other_acl_verbatim():
    check_owner_projection_leaves_other_acl_verbatim()
    check_owner_projection_keeps_owner_aces_and_excludes_security_authority()
    check_ancestor_projection_never_grants_write_or_inheritance()


def check_owner_projection_leaves_other_acl_verbatim():
    before = acl(rights._ace(0, 3, 0x1F01FF, USER))
    assert rights.owner_entries(before, USER, writable=True) == (before, [])


def check_owner_projection_keeps_owner_aces_and_excludes_security_authority():
    original = rights._ace(0, 3, 0x1F01FF, rights.OWNER)
    before = acl(original)
    after, added = rights.owner_entries(before, USER, writable=True)
    assert original in entries(after)
    assert all(struct.unpack_from('<I', item, 4)[0] & (0xC0000 | 0x40) == 0 for item in added)
    assert all(item[8:] in {USER, rights.CREATOR} for item in added)
    assert all(not item[1] & 3 for item in added if item[8:] == USER)
    assert all(item[1] == 11 for item in added if item[8:] == rights.CREATOR)


def check_ancestor_projection_never_grants_write_or_inheritance():
    before = acl(rights._ace(0, 3, 0x1F01FF, rights.OWNER))
    _, added = rights.owner_entries(before, USER)
    assert added == [rights._ace(0, 0, rights.READ, USER)]


@pytest.mark.cpu
def test_inherited_group_denies_cannot_be_bypassed_by_owner_allow():
    for flags in [0, 16, 19]:
        deny = rights._ace(1, flags, 0x2, WORLD)
        owner = rights._ace(0, 3, 0x1F01FF, rights.OWNER)
        after, added = rights.owner_entries(acl(deny, owner), USER, writable=True)
        assert [item for item in entries(after) if item not in added] == [deny, owner]
        assert not any(item[0] == 0 and item[8:] == USER and struct.unpack_from('<I', item, 4)[0] & 2 for item in added)


@pytest.mark.cpu
def test_owner_denial_is_retained_and_materialized_for_the_same_owner():
    check_owner_denial_is_retained_and_materialized_for_the_same_owner()
    check_inherit_only_does_not_become_effective_on_the_parent()
    check_generic_owner_rights_are_limited_and_repeated_planning_is_idempotent()


def check_owner_denial_is_retained_and_materialized_for_the_same_owner():
    deny = rights._ace(1, 3, 2, rights.OWNER)
    before = acl(deny, rights._ace(0, 3, 0x1F01FF, rights.OWNER))
    after, added = rights.owner_entries(before, USER, writable=True)
    assert deny in entries(after)
    assert rights._ace(1, 0, 2, USER) in added
    assert rights._ace(1, 11, 2, rights.CREATOR) in added
    assert all(not struct.unpack_from('<I', item, 4)[0] & 2 for item in added if item[0] == 0)


def check_inherit_only_does_not_become_effective_on_the_parent():
    before = acl(rights._ace(0, 11, 0x1F01FF, rights.OWNER))
    _, added = rights.owner_entries(before, USER, writable=True)
    assert added == [rights._ace(0, 11, rights.MODIFY, rights.CREATOR)]


def check_generic_owner_rights_are_limited_and_repeated_planning_is_idempotent():
    before = acl(rights._ace(0, 3, 0x10000000, rights.OWNER))
    after, added = rights.owner_entries(before, USER, writable=True)
    assert added and all(struct.unpack_from('<I', item, 4)[0] == rights.MODIFY for item in added)
    assert rights.owner_entries(after, USER, writable=True) == (after, [])


@pytest.mark.cpu
def test_invalid_acl_is_rejected():
    for value in [b'', b'\x02\0\x08\0\x01\0\0\0', b'\x02\0\x09\0\0\0\0\0']:
        with pytest.raises(ValueError): rights.owner_entries(value, USER, writable=True)


@pytest.mark.cpu
def test_unsupported_ace_is_not_reinterpreted():
    before = acl(rights._ace(0, 3, 0x1F01FF, rights.OWNER), rights._ace(9, 0, 2, USER))
    with pytest.raises(ValueError, match='Unsupported'): rights.owner_entries(before, USER, writable=True)


@pytest.mark.cpu
@pytest.mark.skipif(os.name != 'nt', reason='requires Windows security descriptors')
class TestWindowsOwnerRights:
    @pytest.fixture
    def prepared(self, tmp_path):
        work = tmp_path / 'work'; work.mkdir()
        nested = work / 'nested'; nested.mkdir(mode=0o700)
        outside = tmp_path / 'outside'; outside.mkdir()
        (outside / 'keep.txt').write_bytes(b'KEEP')
        return work, nested, outside

    def security(self, path):
        directory = path if path.is_dir() else path.parent
        probe = rights._Projection(directory, tree=False)
        try:
            handle = probe.nodes[-1][0]
            if directory == path: return probe.api.security(handle)
            child = probe.api.open(handle, path.name)
            try: return probe.api.security(child)
            finally: probe.api.kernel.CloseHandle(child)
        finally: probe.close()

    def test_original_root_and_outside_acl_survive(self, tmp_path, prepared):
        work, nested, outside = prepared
        before = {p: self.security(p) for p in (tmp_path, outside, outside / 'keep.txt', work, nested)}
        inode = work.stat().st_ino
        async def check():
            async with rights.native_owner_access(work):
                # Files are created after directory initialization, as in the
                # production runtime; their shared ACL is never rewritten.
                (nested / 'existing.txt').write_text('中文 existing', encoding='utf-8')
                assert work.stat().st_ino == inode
                for path in (work, nested):
                    owner, current = self.security(path)
                    assert owner == before[path][0]
                    assert all(item in entries(current) for item in entries(before[path][1]))
                    assert any(item[8:] == rights.OWNER for item in entries(current))
                assert self.security(outside) == before[outside]
                assert self.security(outside / 'keep.txt') == before[outside / 'keep.txt']
                assert (nested / 'existing.txt').read_text(encoding='utf-8') == '中文 existing'
            assert self.security(tmp_path) == before[tmp_path]
            assert self.security(outside) == before[outside]
        asyncio.run(check())

    def test_partial_preparation_is_rolled_back(self, tmp_path, prepared, monkeypatch):
        work, nested, outside = prepared
        before = {p: self.security(p) for p in (tmp_path, work, nested, outside)}
        setter = rights._Windows.set_acl
        calls = 0
        def fail(self, handle, value, **options):
            nonlocal calls
            setter(self, handle, value, **options)
            calls += 1
            if calls == 2: raise OSError('injected after actual ACL write')
        monkeypatch.setattr(rights._Windows, 'set_acl', fail)
        async def check():
            with pytest.raises(OSError, match='injected'):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        asyncio.run(check())
        assert {p: self.security(p) for p in before} == before

    @pytest.mark.parametrize('where', ['root', 'ancestor', 'child'])
    def test_reparse_points_are_never_granted(self, tmp_path, prepared, where):
        work, _, outside = prepared
        before = self.security(outside)
        alias = work / 'alias' if where == 'child' else tmp_path / 'alias'
        directory_link(alias, outside)
        target = work if where == 'child' else alias if where == 'root' else alias / 'unused'
        try:
            async def check():
                with pytest.raises(OSError):
                    async with rights.native_owner_access(target): pytest.fail('must not execute')
            asyncio.run(check())
            assert self.security(outside) == before
            assert (outside / 'keep.txt').read_bytes() == b'KEEP'
        finally: alias.rmdir()

    def test_hard_link_does_not_edit_outside_acl(self, prepared):
        work, _, outside = prepared
        before = self.security(outside / 'keep.txt')
        os.link(outside / 'keep.txt', work / 'linked')
        async def check():
            with pytest.raises(OSError):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        asyncio.run(check())
        assert self.security(outside / 'keep.txt') == before

    def test_foreign_owner_is_rejected_before_any_edit(self, prepared, monkeypatch):
        work, _, _ = prepared
        security = rights._Windows.security
        writes = []
        def foreign(self, handle):
            _, value = security(self, handle)
            return USER, value
        monkeypatch.setattr(rights._Windows, 'security', foreign)
        monkeypatch.setattr(rights._Windows, 'set_acl', lambda *args: writes.append(args))
        async def check():
            with pytest.raises(OSError):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        asyncio.run(check())
        assert writes == []

    def test_cancelled_waiter_does_not_revoke_active_ancestor_access(self, tmp_path, prepared):
        work, _, _ = prepared
        before = self.security(tmp_path)
        async def wait():
            async with rights.native_owner_access(work): pytest.fail('first lease is still active')
        async def normal_waiter():
            async with rights.native_owner_access(work): return True
        async def check():
            async with rights.native_owner_access(work):
                active = self.security(tmp_path)
                task = asyncio.create_task(wait())
                await asyncio.sleep(.15)
                assert not task.done()
                task.cancel()
                with pytest.raises(asyncio.CancelledError): await task
                assert self.security(tmp_path) == active
                third = asyncio.create_task(normal_waiter())
                await asyncio.sleep(.15)
                assert not third.done()
            assert await asyncio.wait_for(third, 5) is True
            assert self.security(tmp_path) == before
        asyncio.run(check())

    def test_failed_tree_enumeration_does_not_leak_handles(self, tmp_path, prepared):
        import ctypes as c
        from ctypes import wintypes as w
        work, _, outside = prepared
        directory_link(work / 'alias', outside)
        api = rights._Windows()
        api.kernel.GetProcessHandleCount.argtypes = [w.HANDLE, c.POINTER(w.DWORD)]
        def count():
            value = w.DWORD()
            assert api.kernel.GetProcessHandleCount(api.kernel.GetCurrentProcess(), c.byref(value))
            return value.value
        try:
            with pytest.raises(OSError): rights._Projection(work)
            before = count()
            samples = []
            for _ in range(50):
                with pytest.raises(OSError): rights._Projection(work)
                samples.append(count())
            assert max(samples) <= before
        finally: (work / 'alias').rmdir()

    def test_replacement_between_lookup_and_edit_never_changes_outside_acl(self, tmp_path, prepared, monkeypatch):
        work, _, outside = prepared
        before = self.security(outside)
        moved = tmp_path / 'moved'
        opener = rights._Windows.open
        changed = False
        attempted = False
        def replace(self, parent, name, **options):
            nonlocal changed, attempted
            if options.get('maximum') and name == 'work' and not changed:
                attempted = True
                work.rename(moved)
                directory_link(work, outside)
                changed = True
            return opener(self, parent, name, **options)
        monkeypatch.setattr(rights._Windows, 'open', replace)
        async def check():
            with pytest.raises((OSError, ExceptionGroup)):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        try:
            asyncio.run(check())
            assert attempted and self.security(outside) == before
            assert (outside / 'keep.txt').read_bytes() == b'KEEP'
        finally:
            if changed: work.rmdir()

    def test_replacement_before_root_lookup_is_rejected(self, tmp_path, prepared, monkeypatch):
        work, _, outside = prepared
        before = self.security(outside)
        opener = rights._Windows.open
        changed = False
        def replace(self, parent, name, **options):
            nonlocal changed
            if name == 'work' and not changed:
                work.rename(tmp_path / 'moved')
                directory_link(work, outside)
                changed = True
            return opener(self, parent, name, **options)
        monkeypatch.setattr(rights._Windows, 'open', replace)
        async def check():
            with pytest.raises(OSError):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        try:
            asyncio.run(check())
            assert changed and self.security(outside) == before
        finally:
            if changed: work.rmdir()

    def test_different_file_identity_cannot_receive_owner_grant(self, prepared, monkeypatch):
        work, _, _ = prepared
        state = rights._Projection(work)
        try:
            target = state.nodes[-1][0]
            identity = state.api.identity
            writes = []
            monkeypatch.setattr(state.api, 'identity', lambda handle: b'changed' if handle != target else identity(handle))
            monkeypatch.setattr(state.api, 'set_acl', lambda *args: writes.append(args))
            with pytest.raises(OSError): state.edit(target, lambda owner, acl: acl)
            assert writes == []
        finally: state.close()

    def test_cleanup_keeps_other_acl_updates(self, tmp_path, prepared):
        work, _, _ = prepared
        owner, before = self.security(tmp_path)
        denial = rights._ace(1, 0, 2, WORLD)
        async def check():
            async with rights.native_owner_access(work):
                probe = rights._Projection(tmp_path, tree=False)
                try:
                    handle = probe.nodes[-1][0]
                    _, active = probe.api.security(handle)
                    probe.edit(handle, lambda owner, current: rights._acl(current, [denial] + entries(current)))
                finally: probe.close()
            current_owner, current = self.security(tmp_path)
            assert current_owner == owner
            assert entries(current) == [denial] + entries(before)
        asyncio.run(check())

    @pytest.mark.parametrize('alias', ['directory', 'lock-hardlink'])
    def test_coordination_aliases_cannot_change_outside_bytes_or_acl(self, tmp_path, prepared, monkeypatch, alias):
        work, _, outside = prepared
        base = tmp_path / 'coordination'; base.mkdir()
        directory = base / '.opendirector-owner-rights'
        before = self.security(outside / 'keep.txt')
        if alias == 'directory': directory_link(directory, outside)
        else:
            directory.mkdir(mode=0o700)
            probe = rights._Projection(work)
            try: key = probe.keys()[0]
            finally: probe.close()
            os.link(outside / 'keep.txt', directory / (key + '.lock'))
        monkeypatch.setattr(rights, '_coordination_directory', lambda api: directory)
        async def check():
            with pytest.raises(OSError):
                async with rights.native_owner_access(work): pytest.fail('must not execute')
        try:
            asyncio.run(check())
            assert (outside / 'keep.txt').read_bytes() == b'KEEP'
            assert self.security(outside / 'keep.txt') == before
        finally:
            if alias == 'directory': directory.rmdir()

    @pytest.mark.parametrize('name', ['work.', 'work ', 'work:stream'])
    def test_dos_aliases_are_rejected_before_normalization(self, tmp_path, prepared, name):
        work, _, _ = prepared
        before = self.security(work)
        with pytest.raises(OSError): rights._Projection(tmp_path / name)
        assert self.security(work) == before


@pytest.mark.cpu
def test_generic_execute_projection_never_adds_data_or_ea_reads():
    owner = bytes.fromhex('010100000000000515000000')
    before = rights._acl(b'\x02\0', [rights._ace(0, 11, 0x20000000, rights.OWNER)])
    _, added = rights.owner_entries(before, owner, writable=True)
    assert rights._specific(0x20000000) == 0x1200A0
    assert added == [rights._ace(0, 11, 0x1200A0, rights.CREATOR)]
    assert all(not struct.unpack_from('<I', item, 4)[0] & 9 for item in added)


@pytest.mark.cpu
@pytest.mark.skipif(os.name != 'nt', reason='requires native Windows ACL inheritance')
def test_execute_only_inheritance_does_not_become_readable_after_initialization(tmp_path):
    async def check():
        for projected in (False, True):
            root = tmp_path / str(projected); root.mkdir(mode=0o700)
            state = rights._Projection(root, tree=False)
            try:
                target = state.nodes[-1][0]
                def policy(owner, acl):
                    original = rights._entries(acl)
                    assert any(item[8:] == rights.OWNER for item in original)
                    assert all(item[0] == 0 for item in original)
                    # Full access on this newly owned fixture root only.
                    # New files inherit only the owner's execute permission;
                    # SYSTEM/Administrators do not mask the check via a grant.
                    entries = [rights._ace(0, 0, int.from_bytes(item[4:8], 'little'), item[8:]) for item in original]
                    entries.append(rights._ace(0, 11, 0x20000000, rights.OWNER))
                    return rights._acl(acl, entries)
                state.edit(target, policy)
            finally: state.close()
            file = root / 'execute-only.txt'
            if projected:
                async with rights.native_owner_access(root):
                    assert file.write_bytes(b'KEEP') == 4
                    with pytest.raises(PermissionError): file.read_bytes()
            else:
                assert file.write_bytes(b'KEEP') == 4
                with pytest.raises(PermissionError): file.read_bytes()
    asyncio.run(check())


# Owner rights journal

# Deterministic journaling checks; native races live in lifecycle tests.


def failure(code):
    error = OSError('controlled native failure')
    error.winerror = code
    return error


def projection(monkeypatch, stage):
    owner = bytes.fromhex('010100000000000515000000')
    ancestor = rights._acl(b'\x02\0', [rights._ace(1, 0, 2, rights.OWNER),
        rights._ace(0, 3, 0x1F01FF, rights.OWNER)])
    work = rights._acl(b'\x02\0', [rights._ace(0, 3, 0x1F01FF, rights.OWNER)])
    external = rights._ace(1, 0, 2, owner)
    acls, writes, closed, races = {1: ancestor, 2: work}, [], [], []
    def write(handle, acl, *, before_write=None, on_write=None):
        if before_write is not None: before_write()
        if stage == 'setter_failure': raise failure(5)
        acls[handle % 100] = acl
        writes.append((handle % 100, acl))
        if on_write is not None: on_write()
    api = SimpleNamespace(owner=owner, c=SimpleNamespace(WinError=failure),
        kernel=SimpleNamespace(CloseHandle=closed.append),
        checked=lambda handle: True, children=lambda handle: (),
        identity=lambda handle: bytes([handle % 100]),
        security=lambda handle: (owner, acls[handle % 100]),
        open=lambda parent, name, **options: name + 100,
        set_acl=write)
    @contextmanager
    def guard(api, handle):
        # Read/transform check, native pre-write check, then post-write check.
        checks = 0
        def unchanged():
            nonlocal checks
            checks += 1
            if (handle % 100 == 1 and not races
                    and checks == (1 if stage == 'before_write' else 3)
                    and stage != 'setter_failure'):
                races.append({'writesBeforeConflict': len(writes)})
                current = acls[1]
                acls[1] = rights._acl(current, [external] + rights._entries(current))
                raise failure(995)
        try: yield unchanged
        finally: closed.append(handle)
    monkeypatch.setitem(sys.modules, 'opendirector.agent.windows_acl_guard',
        SimpleNamespace(descriptor_guard=guard))
    state = object.__new__(rights._Projection)
    state.api, state.nodes, state.changes = api, [(1, False), (2, True)], []
    state.unconfirmed = {}
    state.locations, state.applied = {1: (0, 1), 2: (0, 2)}, False
    state.initialized = False
    return state, acls, ancestor, work, external, races, closed


@pytest.mark.cpu
def test_journal_distinguishes_unwritten_retry_from_unconfirmed_installation():
    for completed in [False, True]:
        for stage in ['before_write', 'after_write']:
            with pytest.MonkeyPatch.context() as monkeypatch:
                check_journal_distinguishes_unwritten_retry_from_unconfirmed_installation(monkeypatch, stage, completed)


def check_journal_distinguishes_unwritten_retry_from_unconfirmed_installation(monkeypatch, stage, completed):
    state, acls, ancestor, work, external, races, closed = projection(monkeypatch, stage)
    if stage == 'after_write':
        with pytest.raises(rights.InstallationUnconfirmedError): state.apply()
    else: state.apply()
    assert races == [{'writesBeforeConflict': 0 if stage == 'before_write' else 1}]
    recorded = [entry for handle, writable, added in state.changes if not writable for entry in added]
    assert recorded.count(external) == (0 if stage == 'before_write' else 1)
    if stage == 'after_write':
        # Post-ack installation conflicts now reject execution, even when this
        # particular writer happened to preserve the original installation.
        # The host cannot distinguish that from an identical replacement.
        before_close = acls[1]
        with pytest.raises(ExceptionGroup) as error: state.close()
        assert all(isinstance(item, rights.InstallationUnconfirmedError) for item in error.value.exceptions)
        assert acls[1] == before_close and rights._entries(acls[1]).count(external) == 2
        assert acls[2] == work and not state.applied
    else:
        state.applied = completed
        state.close()
        assert rights._entries(acls[1]) == [external] + rights._entries(ancestor)
        if completed: assert acls[2] != work
        else: assert acls[2] == work
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes


@pytest.mark.cpu
def test_cleanup_after_final_check_cannot_silently_accept_a_replayed_grant():
    for completed in [False, True]:
        for replay_stale in [False, True]:
            with pytest.MonkeyPatch.context() as monkeypatch:
                check_cleanup_after_final_check_cannot_silently_accept_a_replayed_grant(monkeypatch, replay_stale, completed)


def check_cleanup_after_final_check_cannot_silently_accept_a_replayed_grant(monkeypatch, replay_stale, completed):
    state, acls, ancestor, work, external, _, closed = projection(monkeypatch, 'setter_failure')
    unrelated = rights._ace(1, 0, 4, bytes.fromhex('010100000000000516000000'))
    cleanup, raced, broken = False, False, False
    queued, events, removals = [], [], []
    def write(handle, acl, *, before_write=None, on_write=None):
        nonlocal raced, broken
        if before_write is not None: before_write()
        if cleanup and handle % 100 == 1 and not raced:
            events.append('after_final_check')
            snapshot = acls[1] if replay_stale else acl
            queued.append(rights._acl(snapshot, [unrelated] + rights._entries(snapshot)))
            raced = broken = True
        acls[handle % 100] = acl
        if cleanup and handle % 100 == 1: removals.append(acl)
        if on_write is not None: on_write()
        if broken: events.append('native_success')
    @contextmanager
    def guard(api, handle):
        nonlocal broken
        def unchanged():
            if broken: raise failure(995)
        try: yield unchanged
        finally:
            closed.append(handle)
            if broken:
                # A real writer waits for acknowledgment, then writes its
                # saved descriptor. Do not replay it before native removal.
                acls[1] = queued.pop()
                broken = False
                events.append('writer_replayed')
    state.api.set_acl = write
    monkeypatch.setitem(sys.modules, 'opendirector.agent.windows_acl_guard', SimpleNamespace(descriptor_guard=guard))
    state.apply()
    acls[1] = rights._acl(acls[1], [external] + rights._entries(acls[1]))
    before = acls[1]
    state.applied, cleanup = completed, True
    if replay_stale:
        with pytest.raises(ExceptionGroup) as error: state.close()
        assert len(error.value.exceptions) == 1
        assert isinstance(error.value.exceptions[0], rights.CleanupUnconfirmedError)
    else: state.close()
    assert events == ['after_final_check', 'native_success', 'writer_replayed']
    assert len(removals) == 1, 'A committed removal must not be spent twice'
    expected = before if replay_stale else rights._acl(ancestor, [external] + rights._entries(ancestor))
    assert acls[1] == rights._acl(expected, [unrelated] + rights._entries(expected))
    assert (acls[2] != work) is completed
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes


@pytest.mark.cpu
def test_failed_setter_does_not_commit_a_proposed_change(monkeypatch):
    state, acls, ancestor, work, _, _, _ = projection(monkeypatch, 'setter_failure')
    try:
        with pytest.raises(OSError) as error: state.apply()
        assert error.value.winerror == 5
        assert state.changes == []
    finally: state.close()
    assert acls == {1: ancestor, 2: work}


@pytest.mark.cpu
def test_post_ack_setter_error_with_confirmed_guard_still_rolls_back():
    for failure_type in [OSError, asyncio.CancelledError, KeyboardInterrupt]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            check_post_ack_setter_error_with_confirmed_guard_still_rolls_back(monkeypatch, failure_type)


def check_post_ack_setter_error_with_confirmed_guard_still_rolls_back(monkeypatch, failure_type):
    state, acls, ancestor, work, _, _, closed = projection(monkeypatch, 'setter_failure')
    failed = False
    def write(handle, acl, *, before_write=None, on_write=None):
        nonlocal failed
        if before_write is not None: before_write()
        acls[handle % 100] = acl
        if on_write is not None: on_write()
        if handle % 100 == 2 and not failed:
            failed = True
            raise failure_type('injected after actual ACL write')
    state.api.set_acl = write
    with pytest.raises(failure_type, match='injected after actual ACL write'): state.apply()
    state.close()
    assert failed and acls == {1: ancestor, 2: work}
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes and not state.unconfirmed


@pytest.mark.cpu
def test_unconfirmed_workspace_does_not_block_confirmed_ancestor_cleanup(monkeypatch):
    state, acls, ancestor, _, _, _, closed = projection(monkeypatch, 'setter_failure')
    receipts, replay = [], []
    def write(handle, acl, *, before_write=None, on_write=None):
        if before_write is not None: before_write()
        acls[handle % 100] = acl
        if on_write is not None: on_write()
        receipts.append(handle % 100)
    @contextmanager
    def guard(api, handle):
        def unchanged():
            if handle % 100 == 2 and 2 in receipts and not replay:
                replay.append(acls[2])
                raise failure(995)
        try: yield unchanged
        finally: closed.append(handle)
    state.api.set_acl = write
    monkeypatch.setitem(sys.modules, 'opendirector.agent.windows_acl_guard', SimpleNamespace(descriptor_guard=guard))
    with pytest.raises(rights.InstallationUnconfirmedError): state.apply()
    with pytest.raises(ExceptionGroup) as error: state.close()
    assert len(error.value.exceptions) == 1 and isinstance(error.value.exceptions[0], rights.InstallationUnconfirmedError)
    assert acls == {1: ancestor, 2: replay[0]}
    assert receipts == [1, 2, 1], 'Only the confirmed ancestor installation may be removed'
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes and not state.unconfirmed


@pytest.mark.cpu
def test_installation_break_after_ack_never_spends_uncertain_ownership():
    for writer_policy in ['stale_without_read', 'stale_equal_counts', 'additive']:
        for stage in ['after_native_ack', 'after_final_post_check', 'after_ack_exception']:
            with pytest.MonkeyPatch.context() as monkeypatch:
                check_installation_break_after_ack_never_spends_uncertain_ownership(monkeypatch, stage, writer_policy)


def check_installation_break_after_ack_never_spends_uncertain_ownership(monkeypatch, stage, writer_policy):
    state, acls, ancestor, work, external, _, closed = projection(monkeypatch, 'setter_failure')
    receipts, events, snapshots = [], [], []
    broken = False
    def compete():
        nonlocal broken
        entries = rights._entries(acls[1] if writer_policy == 'additive' else ancestor)
        entries.insert(0, external)
        if writer_policy == 'stale_equal_counts':
            entries.append(rights._ace(0, 0, rights.READ, state.api.owner))
        snapshots.append(rights._acl(ancestor, entries))
        broken = True
        events.append(stage)
    def write(handle, acl, *, before_write=None, on_write=None):
        if before_write is not None: before_write()
        acls[handle % 100] = acl
        if on_write is not None: on_write()
        receipts.append(handle % 100)
        if handle % 100 == 1 and not events and stage == 'after_ack_exception':
            compete()
            raise OSError('setter instrumentation failed after native acknowledgment')
    @contextmanager
    def guard(api, handle):
        nonlocal broken
        returned = False
        def unchanged():
            if handle % 100 == 1 and receipts and not events and stage == 'after_native_ack':
                compete()
            if broken: raise failure(995)
        try:
            yield unchanged
            returned = True
        finally:
            if handle % 100 == 1 and receipts and not events and stage == 'after_final_post_check':
                compete()
            closed.append(handle)
            if broken:
                # The single independent writer commits only after the guard
                # is released. Its saved descriptor can replace our receipt's
                # ACEs, including an indistinguishable same-count replacement.
                acls[1] = snapshots[0]
                broken = False
                if returned: raise failure(995)
    state.api.set_acl = write
    monkeypatch.setitem(sys.modules, 'opendirector.agent.windows_acl_guard', SimpleNamespace(descriptor_guard=guard))
    application_error = cleanup_error = None
    try: state.apply()
    except BaseException as error: application_error = error
    recorded = [item for handle, writable, added in state.changes if handle == 1 for item in added]
    try: state.close()
    except BaseException as error: cleanup_error = error
    assert isinstance(application_error, rights.InstallationUnconfirmedError)
    assert isinstance(cleanup_error, ExceptionGroup)
    assert all(isinstance(error, rights.InstallationUnconfirmedError) for error in cleanup_error.exceptions)
    assert recorded.count(external) == 1, 'Preserve the actual native install receipt'
    assert receipts == [1], 'Unconfirmed installation must not retry or attempt removal'
    assert events == [stage]
    assert acls[1] == snapshots[0], 'Never remove an ACE from the independent writer'
    assert rights._entries(acls[1]).count(external) == (2 if writer_policy == 'additive' else 1)
    assert acls[2] == work and not state.applied
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes


@pytest.mark.cpu
def test_cleanup_consumes_only_its_committed_removal():
    for completed in [False, True]:
        for stage in ['before_write', 'after_write', 'setter_conflict']:
            with pytest.MonkeyPatch.context() as monkeypatch:
                check_cleanup_consumes_only_its_committed_removal(monkeypatch, stage, completed)


def check_cleanup_consumes_only_its_committed_removal(monkeypatch, stage, completed):
    # Exercise the real apply/edit/close loop; only WinAPI/oplock boundaries
    # are controlled here. Native lifecycle coverage lives in its own module.
    state, acls, ancestor, work, external, _, closed = projection(monkeypatch, 'setter_failure')
    cleanup, raced = False, False
    unrelated = rights._ace(1, 0, 4, bytes.fromhex('010100000000000516000000'))
    writes = []
    def compete():
        nonlocal raced
        raced = True
        acls[1] = rights._acl(acls[1], [unrelated] + rights._entries(acls[1]))
        raise failure(995)
    def write(handle, acl, *, before_write=None, on_write=None):
        if before_write is not None: before_write()
        acls[handle % 100] = acl
        if on_write is not None: on_write()
        if cleanup and handle % 100 == 1:
            writes.append(rights._entries(acl).count(external))
            if stage == 'setter_conflict' and not raced: compete()
    @contextmanager
    def guard(api, handle):
        # Keep after_write injection after the native acknowledgment, not the
        # additional validation immediately preceding that native write.
        checks = 0
        def unchanged():
            nonlocal checks
            checks += 1
            if (cleanup and handle % 100 == 1 and not raced
                    and stage != 'setter_conflict'
                    and checks == (1 if stage == 'before_write' else 3)):
                compete()
        try: yield unchanged
        finally: closed.append(handle)
    state.api.set_acl = write
    monkeypatch.setitem(sys.modules, 'opendirector.agent.windows_acl_guard',
        SimpleNamespace(descriptor_guard=guard))
    state.apply()
    acls[1] = rights._acl(acls[1], [external] + rights._entries(acls[1]))
    assert rights._entries(acls[1]).count(external) == 2
    state.applied, cleanup = completed, True
    state.close()
    assert raced
    assert rights._entries(acls[1]) == [unrelated, external] + rights._entries(ancestor)
    assert writes == [1], 'A successful removal must never run a second time'
    assert (acls[2] != work) is completed
    assert closed.count(1) == closed.count(2) == 1
    assert not state.changes and not state.nodes


# Directory links

# Harness aliases must work without elevation and preserve their targets.


@pytest.mark.cpu
def test_directory_alias_roundtrip_and_dangling_cleanup(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_directory_alias_roundtrip_and_dangling_cleanup(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_directory_alias_never_replaces_real_files_or_directories(tmp_path)


def check_directory_alias_roundtrip_and_dangling_cleanup(tmp_path):
    target = tmp_path / 'private skills'
    target.mkdir()
    sentinel = target / 'resource.txt'
    sentinel.write_text('keep')
    alias = tmp_path / 'alias'
    link_directory(alias, target)
    assert (alias / sentinel.name).read_text() == 'keep'
    unlink_directory(alias)
    assert sentinel.read_text() == 'keep'
    link_directory(alias, target)
    sentinel.unlink()
    target.rmdir()
    unlink_directory(alias)
    assert not alias.exists()
    unlink_directory(alias)  # Missing aliases are harmless.


def check_directory_alias_never_replaces_real_files_or_directories(tmp_path):
    target = tmp_path / 'target'
    target.mkdir()
    occupied = tmp_path / 'occupied'
    occupied.mkdir()
    sentinel = occupied / 'user.txt'
    sentinel.write_text('keep')
    with pytest.raises(OSError):
        link_directory(occupied, target)
    with pytest.raises(FileExistsError):
        unlink_directory(occupied)
    assert sentinel.read_text() == 'keep'
    with pytest.raises(FileExistsError):
        unlink_directory(sentinel)
    assert sentinel.read_text() == 'keep'


# Windows git control pipe

# Windows desktop control-pipe regression for the bundled OpenCode worktree.


def run_host(directory):
    from opendirector.agent import native
    from opendirector.agent.context import RunContext

    # The desktop keeps its control reader blocked while the Agent starts.
    reading = threading.Event()

    def read_control():
        reading.set()
        os.read(0, 1)

    threading.Thread(target=read_control, daemon=True).start()
    assert reading.wait(5)
    runtime_root = directory / '.opendirector' / 'agent-work'
    run = RunContext(runtime='default', project_id=uuid4(), turn_id=uuid4(),
                     session='test', directory=directory, runtime_root=runtime_root,
                     config=None, messages=[], selected_skills=[])
    work = runtime_root / str(run.project_id) / str(run.turn_id) / 'work'

    class Initialized(Exception):
        pass

    async def start():
        # Stop at the next startup step, before any model or CLI is needed.
        with patch.object(native, 'prepare_skills', side_effect=Initialized):
            with pytest.raises(Initialized):
                await anext(native.NativeRuntime().stream(run, SimpleNamespace(close=AsyncMock())))
        assert (work / '.git' / 'HEAD').is_file()

    asyncio.run(start())


@pytest.mark.cpu
@pytest.mark.merge
@pytest.mark.skipif(sys.platform != 'win32', reason='Windows desktop control pipe')
def test_git_init_finishes_while_desktop_reads_control_pipe(tmp_path):
    with subprocess.Popen([sys.executable, __file__, str(tmp_path)], stdin=subprocess.PIPE) as host:
        try:
            # Keep the writer open and idle, as Electron does between commands.
            assert host.wait(timeout=15) == 0
        except subprocess.TimeoutExpired:
            work, = (tmp_path / '.opendirector' / 'agent-work').glob('*/*/work')
            assert not (work / '.git' / 'HEAD').exists(), 'host stalled after git init'
            pytest.fail('git init stalled while the desktop control pipe was open')
        finally:
            host.stdin.close()
            if host.poll() is None:
                # Closing the writer releases the reader and lets Git exit.
                try:
                    host.wait(timeout=5)
                except subprocess.TimeoutExpired:
                    subprocess.run(['taskkill', '/F', '/T', '/PID', str(host.pid)], check=True)


if __name__ == '__main__':
    run_host(Path(sys.argv[1]))
