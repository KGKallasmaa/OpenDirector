"""Read and cache the immutable commit chain.

Opening a project serves the head commit. Ancestry is proved by history reads
and by a bounded background warm, never by trusting a bare timestamp.
"""
import json
import os
import stat
import threading
import time
from contextlib import contextmanager, nullcontext
from dataclasses import dataclass
from hashlib import sha256
from pathlib import Path
from uuid import UUID

from opendirector.domain.creation.history import HistoryIndexEntry, snapshot_history_contributions, undo_asset_ids
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_records import CommitRecord, Manifest
from opendirector.infrastructure.directories import directory
from opendirector.infrastructure.local_projects import child, read_json, write_jsonl


# Every history read validates the whole commit chain, and each record holds a
# full project snapshot. The cache must fit a long project's history: below
# that, each read reparses every record from disk and holds the catalog lock
# long enough to expire sessions and interrupt running jobs.
RECORD_CACHE_ENTRIES = 4096
RECORD_CACHE_BYTES = 1024 * 1024 * 1024
# Only the validated head of each open project is kept, so this stays small.
HISTORY_FACT_ENTRIES = 32768
CURRENT_CACHE_ENTRIES = 16
# A head served without replaying its ancestry is validated in the background
# so the first autosave after a cold open reuses the parsed chain. At most a
# couple of warms run at once; more projects simply keep the lazy path.
WARM_CONCURRENCY = 2
WARM_ATTEMPTS = 64
HISTORY_INDEX_NAME = '.opendirector-history-index.jsonl'
HISTORY_INDEX_FORMAT = 'opendirector-history-index'
HISTORY_INDEX_VERSION = 2
HISTORY_INDEX_MAX_BYTES = 16 * 1024 * 1024
HISTORY_INDEX_CACHE_ENTRIES = 16
HISTORY_SIGNATURE_ENTRIES = 16
HEX_DIGITS = frozenset('0123456789abcdef')
EVENT_SOURCES = {'ui', 'agent', 'background', 'external'}
HISTORY_INDEX_LINE_FIELDS = {'format', 'version', 'projectId', 'name', 'head', 'entry', 'historical', 'pins', 'checksum'}
HISTORY_ENTRY_FIELDS = {
    'commandId', 'previousHead', 'cursor', 'commandType', 'source', 'targetCommandId',
    'visible', 'undoAssets', 'signature', 'content',
}


def _history_index_checksum(value):
    body = {key: item for key, item in value.items() if key != 'checksum'}
    encoded = json.dumps(body, sort_keys=True, separators=(',', ':'), ensure_ascii=False).encode('utf-8')
    return sha256(encoded).hexdigest()


def _canonical_uuid(value):
    if not isinstance(value, str) or len(value) != 36:
        raise ValueError('Invalid UUID')
    parsed = UUID(value)
    if str(parsed) != value:
        raise ValueError('Invalid UUID')
    return parsed


def _history_index_entry(record, prior_snapshot, signature, content):
    target = getattr(record.command.payload, 'targetCommandId', None)
    return {
        'commandId': str(record.command.commandId),
        'previousHead': str(record.previousHead) if record.previousHead is not None else None,
        'cursor': record.snapshot.eventCursor,
        'commandType': record.command.type,
        'source': record.event.source if record.event is not None else None,
        'targetCommandId': str(target) if target is not None else None,
        'visible': record.history_entry() is not None,
        'undoAssets': [str(asset_id) for asset_id in undo_asset_ids(record.command, record.snapshot, prior_snapshot)],
        'signature': list(signature),
        'content': content,
    }


def _history_index_line(project_id, name, head, entry, historical, pins):
    value = {
        'format': HISTORY_INDEX_FORMAT,
        'version': HISTORY_INDEX_VERSION,
        'projectId': str(project_id),
        'name': name,
        'head': str(head),
        'entry': entry,
        'historical': sorted(historical),
        'pins': {asset: sorted(refs) for asset, refs in sorted(pins.items()) if refs},
    }
    value['checksum'] = _history_index_checksum(value)
    return value


def _history_index_delta(historical, pins, prior_historical, prior_pins):
    changed = sorted(str(item) for item in historical - prior_historical)
    added_pins = {}
    for asset, refs in pins.items():
        new = refs - prior_pins.get(asset, set())
        if new:
            added_pins[str(asset)] = sorted(str(ref) for ref in new)
    return changed, added_pins


def _read_history_index_file(path):
    try:
        target = child(path, HISTORY_INDEX_NAME)
        info = target.lstat()
    except (OSError, ProjectError):
        return None
    if not stat.S_ISREG(info.st_mode) or info.st_size > HISTORY_INDEX_MAX_BYTES:
        return None
    descriptor = -1
    try:
        descriptor = os.open(target, os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0))
        opened = os.fstat(descriptor)
        if ((opened.st_dev, opened.st_ino) != (info.st_dev, info.st_ino)
                or not stat.S_ISREG(opened.st_mode) or opened.st_size > HISTORY_INDEX_MAX_BYTES):
            return None
        with os.fdopen(descriptor, 'rb') as stream:
            descriptor = -1
            raw = stream.read(HISTORY_INDEX_MAX_BYTES + 1)
    except OSError:
        return None
    finally:
        if descriptor >= 0:
            os.close(descriptor)
    if not raw or len(raw) > HISTORY_INDEX_MAX_BYTES or not raw.endswith(b'\n'):
        return None
    try:
        lines = []
        for chunk in raw.splitlines():
            if not chunk.strip():
                return None
            lines.append(json.loads(chunk.decode('utf-8')))
        return lines or None
    except (UnicodeDecodeError, ValueError, RecursionError):
        return None


def _write_history_index_file(path, lines):
    encoded = b''.join((json.dumps(line, ensure_ascii=False) + '\n').encode('utf-8') for line in lines)
    if len(encoded) > HISTORY_INDEX_MAX_BYTES:
        return False
    write_jsonl(child(path, HISTORY_INDEX_NAME), lines)
    return True


def _append_history_index_file(path, line):
    encoded = (json.dumps(line, ensure_ascii=False) + '\n').encode('utf-8')
    target = child(path, HISTORY_INDEX_NAME)
    flags = os.O_RDWR | os.O_APPEND | getattr(os, 'O_NOFOLLOW', 0)
    try:
        descriptor = os.open(target, flags)
    except OSError:
        return False
    try:
        info = os.fstat(descriptor)
        if (not stat.S_ISREG(info.st_mode)
                or info.st_size + len(encoded) > HISTORY_INDEX_MAX_BYTES):
            return False
        if info.st_size:
            os.lseek(descriptor, -1, os.SEEK_END)
            if os.read(descriptor, 1) != b'\n':
                return False
        view = memoryview(encoded)
        while view:
            written = os.write(descriptor, view)
            if written <= 0:
                return False
            view = view[written:]
        os.fsync(descriptor)
        return True
    except OSError:
        return False
    finally:
        os.close(descriptor)


@dataclass(frozen=True, slots=True)
class HistoryIndex:
    project_id: UUID
    name: str
    head: UUID
    historical: frozenset
    pins: dict
    entries: tuple
    raw_records: tuple
    command_ids: frozenset
    checksum: str
    version: tuple


@dataclass(frozen=True, slots=True)
class HistoryBasis:
    head: CommitRecord
    path: Path
    index: HistoryIndex | None
    records: tuple | None
    version: tuple


def _file_signature(file):
    stat = file.stat(follow_symlinks=False)
    return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns


def _head_signature(path, head, verify_bytes=False):
    """Cheap identity of a commit file, or None when it cannot be read."""
    file = child(directory(child(path, 'commits')), f'{head}.json')
    return _commit_signature(file, verify_bytes)


def _commit_signature(file, verify_bytes):
    try:
        signature = _file_signature(file)
        if verify_bytes:
            content = sha256(file.read_bytes()).digest()
            if _file_signature(file) != signature:
                return None
            return (*signature, content)
        return signature
    except OSError:
        return None


@dataclass(frozen=True, slots=True)
class HistoryFact:
    command_id: UUID
    previous_head: UUID | None
    project_id: UUID
    project_name: str
    cursor: int
    command_type: str
    event_source: str | None
    target_command_id: UUID | None
    visible_in_history: bool
    media_bindings: tuple[tuple[UUID, UUID | None, UUID | None], ...] = ()

    @classmethod
    def from_record(cls, record, *, index_media=False):
        return cls(record.command.commandId, record.previousHead,
                   record.snapshot.project.id, record.snapshot.project.name,
                   record.snapshot.eventCursor, record.command.type,
                   record.event.source if record.event else None,
                   getattr(record.command.payload, 'targetCommandId', None),
                   record.history_entry() is not None,
                   cls._media_bindings(record) if index_media else ())

    @staticmethod
    def _media_bindings(record):
        """Record node/spec ownership and adopted media when either can change."""
        if record.event is None:
            return ()
        items, specs, results = (set(), set(), set())
        changed = {'canvas_item': items, 'generation_spec': specs, 'result': results}
        for entry in record.event.changed:
            ids = changed.get(entry.version.objectType)
            if ids is not None:
                ids.add(entry.version.id)
        if not (items or specs or results):
            return ()
        snapshot = record.snapshot
        selections = {spec.id: spec.currentResultId for spec in snapshot.generationSpecs}
        outputs = {result.id: result.asset.assetId for result in snapshot.results}
        bindings = []
        for item in snapshot.canvasItems:
            if item.kind not in {'text', 'image', 'video', 'audio'}:
                continue
            binding = item.binding
            owner = binding.objectRef if binding.role == 'generation' else binding.draftSpec if binding.role == 'empty' else None
            spec_id = owner.id if owner else None
            result_id = selections.get(spec_id)
            if item.id not in items and spec_id not in specs and result_id not in results:
                continue
            material = binding.objectRef if binding.role == 'material' else binding.materialOverride if binding.role == 'generation' else None
            bindings.append((item.id, spec_id, material.assetId if material else outputs.get(result_id)))
        return tuple(bindings)


class CommitLog:
    """Validated commit records, the head cache, and history queries."""

    def _remember_history_fact(self, file, signature, record):
        fact = HistoryFact.from_record(record, index_media=True)
        with self._cache_lock:
            self._history_facts_cache[file] = (signature, fact)
            self._history_facts_cache.move_to_end(file)
            while len(self._history_facts_cache) > HISTORY_FACT_ENTRIES:
                self._history_facts_cache.popitem(last=False)
        return fact

    def _record(self, path, head, *, commits=None, history_scan=False, facts_only=False):
        file = child(commits if commits is not None else directory(child(path, 'commits')), f'{head}.json')
        try:
            if facts_only:
                with self._cache_lock:
                    known = self._history_facts_cache.get(file)
                if known is not None:
                    signature = _commit_signature(file, self._verify_record_bytes)
                    if known[0] == signature:
                        return known[1]
                    if self._verify_record_bytes and signature is not None and known[0][:-1] == signature[:-1]:
                        raise ValueError('Commit content changed')
            before = _file_signature(file)
            signatures = getattr(self._history_collector, 'signatures', None)
            if signatures is not None and not self._verify_record_bytes:
                signatures.append((str(head), before))
            with self._cache_lock:
                cached = self._records_cache.get(file)
                if cached is not None:
                    self._records_cache.move_to_end(file)
            # On platforms with reliable change times, a rewrite changes the
            # signature (ctime/mtime/size/inode). Re-reading and re-hashing every
            # historical commit on each read cost ~13 s per history query for a
            # project with hundreds of commits, holding the catalog lock past the
            # 15 s contention budget of unrelated saves. On Windows, verify bytes
            # because the file signature can remain unchanged after a rewrite.
            if cached and cached[0] == before and not self._verify_record_bytes:
                # Private repository records are read-only. Public query
                # boundaries copy returned values, not every historical snapshot.
                return self._remember_history_fact(file, before, cached[1]) if facts_only else cached[1]
            raw = file.read_bytes()
            content = sha256(raw).digest() if self._verify_record_bytes else None
            if self._verify_record_bytes:
                if _file_signature(file) != before:
                    raise ValueError('Commit changed during read')
                if signatures is not None:
                    signatures.append((str(head), before, content))
            if cached and cached[0] == before and cached[2] is not None:
                if content != cached[2]:
                    raise ValueError('Commit content changed')
                return self._remember_history_fact(file, (*before, content), cached[1]) if facts_only else cached[1]
            if cached:
                with self._cache_lock:
                    removed = self._records_cache.pop(file, None)
                    if removed is not None:
                        self._records_cache_bytes -= removed[0][2]
            record = CommitRecord.model_validate_json(raw)
            if _file_signature(file) != before:
                raise ValueError('Commit changed during read')
            signature = (*before, content) if self._verify_record_bytes else before
            fact = self._remember_history_fact(file, signature, record)
            if facts_only:
                return fact
            if before[2] <= 8 * 1024 * 1024:
                with self._cache_lock:
                    # Another reader (a warm or a caught-up changes() poll) may
                    # have installed this record while we parsed it; replacing
                    # it must subtract the replaced size or the budget drifts.
                    replaced = self._records_cache.pop(file, None)
                    if replaced is not None:
                        self._records_cache_bytes -= replaced[0][2]
                    has_room = (len(self._records_cache) < RECORD_CACHE_ENTRIES
                                and self._records_cache_bytes + before[2] <= RECORD_CACHE_BYTES)
                    if has_room or not history_scan:
                        self._records_cache[file] = (before, record, content)
                        self._records_cache_bytes += before[2]
                        while len(self._records_cache) > RECORD_CACHE_ENTRIES or self._records_cache_bytes > RECORD_CACHE_BYTES:
                            _, removed = self._records_cache.popitem(last=False)
                            self._records_cache_bytes -= removed[0][2]
            return record
        except (ValueError, TypeError, KeyError, FileNotFoundError):
            raise ProjectError('工程提交记录缺失或损坏，已阻止自动覆盖。', 409, code='storage_unavailable') from None

    def _history(self, path, manifest):
        return self._walk_history(path, manifest, facts_only=False)

    def _history_facts(self, path, manifest):
        return self._walk_history(path, manifest, facts_only=True)

    def _walk_history(self, path, manifest, *, facts_only):
        records, seen, head = [], set(), manifest.head
        commits = directory(child(path, 'commits'))
        newer = None
        first = None
        last_yield = time.perf_counter()
        while head is not None:
            if head in seen:
                raise ProjectError('工程提交历史存在循环，原文件已保留。', 409, code='storage_unavailable')
            seen.add(head)
            record = (self._record(path, head, commits=commits, facts_only=True) if facts_only
                      else self._record(path, head, commits=commits, history_scan=True))
            fact = record if facts_only else HistoryFact.from_record(record)
            if fact.command_id != head or fact.project_id != manifest.id:
                raise ProjectError('工程提交身份不一致，原文件已保留。', 409, code='storage_unavailable')
            if newer and newer.cursor != fact.cursor + bool(newer.event_source):
                raise ProjectError('工程变更游标不连续，原文件已保留。', 409, code='storage_unavailable')
            if first is None:
                first = fact
            records.append(record)
            newer, head = fact, fact.previous_head
            now = time.perf_counter()
            if now - last_yield >= 0.025:
                # Periodically release the GIL during long cold-history parses so
                # the ASGI event loop can keep serving static assets and opens.
                time.sleep(0.001)
                last_yield = time.perf_counter()
        if (first is None or newer.command_type != 'project.create' or newer.cursor != 1
                or first.project_name != manifest.name):
            raise ProjectError('工程提交历史与清单不一致，原文件已保留。', 409, code='storage_unavailable')
        # The chain behind this head is now proven; a head served earlier by
        # the head-only fast path may be reused by caught-up change polling.
        self._mark_validated(path, first.command_id)
        return records

    def _load(self, db, project_id):
        path, manifest = self._find(db, project_id)
        records = self._history(path, manifest)
        return path, manifest, records

    def _remember_current(self, path, record):
        signature = _head_signature(path, record.command.commandId, self._verify_record_bytes)
        if signature is None:
            return
        key = (str(path), str(record.command.commandId), signature)
        with self._cache_lock:
            self._current_cache[key] = (record, True)
            self._current_cache.move_to_end(key)
            while len(self._current_cache) > CURRENT_CACHE_ENTRIES:
                self._current_cache.popitem(last=False)

    def _mark_validated(self, path, head):
        """A full replay proved this head; caught-up polling may now trust it."""
        prefix = (str(path), str(head))
        with self._cache_lock:
            for key, value in list(self._current_cache.items()):
                if key[0] == prefix[0] and key[1] == prefix[1] and not value[1]:
                    self._current_cache[key] = (value[0], True)

    def _schedule_warm(self, path, manifest):
        """Validate the ancestry behind a head that was served without replay.

        The first autosave after a cold open replays the chain; warming it in
        the background right after the open read keeps that save cheap. The
        work is coalesced per (project, head) and bounded, never holds the
        catalog lock and never changes a read result: a failed warm just
        leaves the lazy path, and is not remembered as a successful proof.
        """
        key = (str(manifest.id), str(manifest.head))
        with self._warm_lock:
            if key in self._warming or key in self._warmed or len(self._warming) >= WARM_CONCURRENCY:
                return
            event = threading.Event()
            self._warming[key] = event
        thread = threading.Thread(target=self._warm, args=(path, manifest, key, event),
                                  name='creation-history-warm', daemon=True)
        try:
            thread.start()
        except BaseException:
            # A start failure must not leave a key that every later await waits
            # out. Anyone who already observed this event is released too.
            with self._warm_lock:
                if self._warming.get(key) is event:
                    self._warming.pop(key, None)
            event.set()
            raise

    def _await_warm(self, project_id, head, timeout=30):
        """Join validation of this head instead of replaying its chain twice.

        A warm of a different head is ignored. The wait stays outside the
        catalog lock, so a first autosave races one validation rather than
        parsing every snapshot twice at once.
        """
        if head is None:
            return
        with self._warm_lock:
            event = self._warming.get((str(project_id), str(head)))
        if event is not None:
            event.wait(timeout)

    def _await_current_warm(self, project_id, timeout=30):
        """Wait for a warm of the head this caller is about to read.

        When nothing is in flight this returns without taking the catalog
        lock. A missing project is left for the caller's own transaction.
        """
        project = str(project_id)
        with self._warm_lock:
            inflight = any(key[0] == project for key in self._warming)
        if not inflight:
            return
        try:
            head = self._published_manifest(project_id)[1].head
        except ProjectError:
            return
        self._await_warm(project_id, head, timeout)

    def _history_with_signatures(self, path, manifest):
        signatures = []
        previous = getattr(self._history_collector, 'signatures', None)
        self._history_collector.signatures = signatures
        try:
            records = self._history(path, manifest)
        finally:
            self._history_collector.signatures = previous
        return records, signatures

    def _warm(self, path, manifest, key, event):
        validated = False
        try:
            head = self._record(path, manifest.head)
            if self._validated_history_index(path, manifest, head) is not None:
                self._mark_validated(path, manifest.head)
                validated = True
            else:
                records, signatures = self._history_with_signatures(path, manifest)
                self._rebuild_history_index(path, records, signatures)
                validated = True
        except BaseException:
            # Reads stay correct: every path that needs the chain replays it
            # itself and reports the integrity failure there. Leaving the key
            # out of _warmed lets the next open retry a transient failure.
            pass
        finally:
            with self._warm_lock:
                if self._warming.get(key) is event:
                    self._warming.pop(key, None)
                if validated:
                    self._warmed[key] = True
                    self._warmed.move_to_end(key)
                    while len(self._warmed) > WARM_ATTEMPTS:
                        self._warmed.popitem(last=False)
            event.set()

    def _history_index_cache_key(self, path):
        try:
            info = child(path, HISTORY_INDEX_NAME).lstat()
        except (OSError, ProjectError):
            return None
        if not stat.S_ISREG(info.st_mode) or info.st_size > HISTORY_INDEX_MAX_BYTES:
            return None
        return (str(path), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def _store_history_index_cache(self, key, index):
        if key is None:
            return
        with self._cache_lock:
            self._history_index_cache[key] = index
            self._history_index_cache.move_to_end(key)
            while len(self._history_index_cache) > HISTORY_INDEX_CACHE_ENTRIES:
                self._history_index_cache.popitem(last=False)

    def _validated_history_index(self, path, manifest, head_record, *, recheck=True):
        loaded_at = time.monotonic_ns()
        key = self._history_index_cache_key(path)
        cached = None
        if key is not None:
            with self._cache_lock:
                cached = self._history_index_cache.get(key)
                if cached is not None:
                    self._history_index_cache.move_to_end(key)
        if cached is not None:
            try:
                matches = (self._cached_history_index_matches(path, manifest, head_record, cached) if recheck
                           else self._history_index_identity_matches(cached, manifest, head_record))
            except (OSError, ProjectError, ValueError, TypeError, KeyError):
                matches = False
            if matches:
                return HistoryIndex(
                    cached.project_id, cached.name, cached.head, cached.historical, cached.pins,
                    cached.entries, cached.raw_records, cached.command_ids, cached.checksum,
                    (cached.checksum, loaded_at),
                )
            with self._cache_lock:
                if self._history_index_cache.get(key) is cached:
                    del self._history_index_cache[key]
        with self._index_lock:
            value = _read_history_index_file(path)
            key = self._history_index_cache_key(path)
        if value is None:
            return None
        try:
            if not isinstance(value, list) or not value:
                return None
            if (head_record.command.commandId != manifest.head or head_record.snapshot.project.id != manifest.id
                    or head_record.snapshot.project.name != manifest.name):
                return None
            entries = []
            raw_entries = []
            command_ids = set()
            historical = set()
            pins = {}
            previous_entry = None
            name = None
            checksum = None
            for line in value:
                if not isinstance(line, dict) or set(line) != HISTORY_INDEX_LINE_FIELDS:
                    return None
                if line['format'] != HISTORY_INDEX_FORMAT or line['version'] != HISTORY_INDEX_VERSION:
                    return None
                project_id = _canonical_uuid(line['projectId'])
                head = _canonical_uuid(line['head'])
                line_name = line['name']
                line_checksum = line['checksum']
                if (project_id != manifest.id or not isinstance(line_name, str) or not line_name
                        or not isinstance(line_checksum, str) or len(line_checksum) != 64
                        or any(character not in HEX_DIGITS for character in line_checksum)):
                    return None
                if _history_index_checksum(line) != line_checksum:
                    return None
                raw_item = line['entry']
                if not isinstance(raw_item, dict) or set(raw_item) != HISTORY_ENTRY_FIELDS:
                    return None
                command_id = _canonical_uuid(raw_item['commandId'])
                previous_head = None if raw_item['previousHead'] is None else _canonical_uuid(raw_item['previousHead'])
                cursor = raw_item['cursor']
                command_type = raw_item['commandType']
                source = raw_item['source']
                target = None if raw_item['targetCommandId'] is None else _canonical_uuid(raw_item['targetCommandId'])
                visible = raw_item['visible']
                raw_undo = raw_item['undoAssets']
                signature = raw_item['signature']
                content = raw_item['content']
                if (head != command_id or type(cursor) is not int or cursor < 1
                        or not isinstance(command_type, str) or not command_type
                        or not (source is None or source in EVENT_SOURCES)
                        or type(visible) is not bool
                        or not isinstance(raw_undo, list)
                        or not isinstance(signature, list) or len(signature) != 5
                        or any(type(part) is not int for part in signature)
                        or not isinstance(content, str) or len(content) != 64
                        or any(character not in HEX_DIGITS for character in content)
                        or command_id in command_ids):
                    return None
                undo_assets = tuple(_canonical_uuid(asset) for asset in raw_undo)
                if len(set(undo_assets)) != len(undo_assets):
                    return None
                entry = HistoryIndexEntry(
                    command_id, previous_head, cursor, command_type, source, target, visible, undo_assets,
                )
                if previous_entry is None:
                    if previous_head is not None or command_type != 'project.create' or cursor != 1:
                        return None
                elif (previous_head != previous_entry.command_id
                        or cursor != previous_entry.cursor + bool(source)):
                    return None
                raw_historical = line['historical']
                if not isinstance(raw_historical, list):
                    return None
                line_historical = [_canonical_uuid(item) for item in raw_historical]
                if len(set(line_historical)) != len(line_historical):
                    return None
                raw_pins = line['pins']
                if not isinstance(raw_pins, dict):
                    return None
                line_pins = {}
                for asset_key, ref_keys in raw_pins.items():
                    asset_id = _canonical_uuid(asset_key)
                    if not isinstance(ref_keys, list) or asset_id in line_pins:
                        return None
                    ref_ids = [_canonical_uuid(item) for item in ref_keys]
                    if len(set(ref_ids)) != len(ref_ids):
                        return None
                    line_pins[asset_id] = ref_ids
                historical.update(line_historical)
                for asset_id, ref_ids in line_pins.items():
                    pins.setdefault(asset_id, set()).update(ref_ids)
                entries.append(entry)
                raw_entries.append(raw_item)
                command_ids.add(command_id)
                previous_entry = entry
                name = line_name
                checksum = line_checksum
            if name != manifest.name or not self._history_index_head_matches(head_record, entries[-1]):
                return None
            commits = directory(child(path, 'commits'))
            for raw_item, entry in zip(raw_entries, entries):
                file = commits / f'{entry.command_id}.json'
                if self._verify_record_bytes:
                    signature_value = _commit_signature(file, True)
                    if (signature_value is None or tuple(raw_item['signature']) != signature_value[:5]
                            or signature_value[5].hex() != raw_item['content']):
                        return None
                else:
                    try:
                        signature_value = _file_signature(file)
                    except OSError:
                        return None
                    if tuple(raw_item['signature']) != signature_value:
                        return None
            result = HistoryIndex(
                manifest.id, name, manifest.head, frozenset(historical),
                {asset: frozenset(refs) for asset, refs in pins.items()},
                tuple(reversed(entries)), tuple(reversed(raw_entries)), frozenset(command_ids),
                checksum, (checksum, loaded_at),
            )
            self._store_history_index_cache(key, result)
            return result
        except (ValueError, TypeError, KeyError, ProjectError, OSError, RecursionError, AttributeError):
            return None

    def _history_index_identity_matches(self, cached, manifest, head_record):
        return (cached.project_id == manifest.id and cached.name == manifest.name
                and cached.head == manifest.head and bool(cached.entries)
                and bool(cached.raw_records)
                and self._history_index_head_matches(head_record, cached.entries[0]))

    @staticmethod
    def _history_index_head_matches(head_record, entry):
        target = getattr(head_record.command.payload, 'targetCommandId', None)
        return (entry.command_id == head_record.command.commandId
                and entry.previous_head == head_record.previousHead
                and entry.cursor == head_record.snapshot.eventCursor
                and entry.command_type == head_record.command.type
                and entry.source == (head_record.event.source if head_record.event is not None else None)
                and entry.target_command_id == target
                and entry.visible == (head_record.history_entry() is not None))

    def _cached_history_index_matches(self, path, manifest, head_record, cached):
        if (cached.project_id != manifest.id or cached.name != manifest.name or cached.head != manifest.head
                or not cached.entries or not self._history_index_head_matches(head_record, cached.entries[0])):
            return False
        commits = directory(child(path, 'commits'))
        for raw_item, entry in zip(cached.raw_records, cached.entries):
            file = commits / f'{entry.command_id}.json'
            if self._verify_record_bytes:
                signature = _commit_signature(file, True)
                if (signature is None or tuple(raw_item['signature']) != signature[:5]
                        or signature[5].hex() != raw_item['content']):
                    return False
            else:
                try:
                    signature = _file_signature(file)
                except OSError:
                    return False
                if tuple(raw_item['signature']) != signature:
                    return False
        return True

    def _rebuild_history_index(self, path, records, expected_signatures=None, *, publication_locked=False):
        try:
            if not records:
                return
            expected = None
            if expected_signatures is not None:
                expected = {}
                for item in expected_signatures:
                    if len(item) not in (2, 3):
                        return
                    head_id = item[0]
                    signature = tuple(item[1])
                    if head_id in expected:
                        return
                    expected[head_id] = (signature, item[2] if len(item) == 3 else None)
                if len(expected) != len(records):
                    return
            commits = directory(child(path, 'commits'))
            lines = []
            entries = []
            raw_entries = []
            command_ids = set()
            historical = set()
            pins = {}
            prior_historical = set()
            prior_pins = {}
            prior_snapshot = None
            for record in reversed(records):
                file = commits / f'{record.command.commandId}.json'
                before = _file_signature(file)
                want = expected.get(str(record.command.commandId)) if expected is not None else None
                if expected is not None and (want is None or want[0] != before):
                    return
                raw = file.read_bytes()
                if _file_signature(file) != before:
                    return
                content = sha256(raw).digest()
                if want is not None and want[1] is not None and content != want[1]:
                    return
                entry = _history_index_entry(record, prior_snapshot, before, content.hex())
                contributions, new_pins = snapshot_history_contributions(record.snapshot)
                changed, added_pins = _history_index_delta(contributions, new_pins, prior_historical, prior_pins)
                lines.append(_history_index_line(
                    record.snapshot.project.id, record.snapshot.project.name, record.command.commandId,
                    entry, changed, added_pins,
                ))
                target = getattr(record.command.payload, 'targetCommandId', None)
                entries.append(HistoryIndexEntry(
                    record.command.commandId, record.previousHead, record.snapshot.eventCursor,
                    record.command.type, record.event.source if record.event is not None else None,
                    target, record.history_entry() is not None,
                    tuple(UUID(item) for item in entry['undoAssets']),
                ))
                raw_entries.append(entry)
                command_ids.add(record.command.commandId)
                historical.update(contributions)
                for key, values in new_pins.items():
                    pins.setdefault(key, set()).update(values)
                prior_historical = set(contributions)
                prior_pins = {key: set(values) for key, values in new_pins.items()}
                prior_snapshot = record.snapshot
            head = records[0]
            publication_lock = (nullcontext() if publication_locked
                                else self._publication_lock(head.snapshot.project.id))
            with publication_lock, self._index_lock:
                current = Manifest.model_validate(read_json(child(path, 'project.json')))
                if (current.id != head.snapshot.project.id or current.name != head.snapshot.project.name
                        or current.head != head.command.commandId):
                    return
                if not _write_history_index_file(path, lines):
                    return
                key = self._history_index_cache_key(path)
            checksum = lines[-1]['checksum']
            self._store_history_index_cache(key, HistoryIndex(
                head.snapshot.project.id, head.snapshot.project.name, head.command.commandId,
                frozenset(historical), {key: frozenset(value) for key, value in pins.items()},
                tuple(reversed(entries)), tuple(reversed(raw_entries)), frozenset(command_ids),
                checksum, (checksum, time.monotonic_ns()),
            ))
        except (OSError, ProjectError, ValueError, TypeError):
            return

    def _update_history_index(self, path, record, previous=None, *, prior_records=None):
        try:
            project_id = record.snapshot.project.id
            if prior_records and record.previousHead is not None and not child(path, HISTORY_INDEX_NAME).exists():
                self._rebuild_history_index(path, (record, *prior_records), publication_locked=True)
                return
            file = child(directory(child(path, 'commits')), f'{record.command.commandId}.json')
            before = _file_signature(file)
            raw = file.read_bytes()
            if _file_signature(file) != before:
                return
            contributions, new_pins = snapshot_history_contributions(record.snapshot)
            if record.previousHead is None:
                changed, added_pins = _history_index_delta(contributions, new_pins, set(), {})
                entry = _history_index_entry(record, None, before, sha256(raw).hexdigest())
                line = _history_index_line(
                    project_id, record.snapshot.project.name, record.command.commandId,
                    entry, changed, added_pins,
                )
                with self._index_lock:
                    current = Manifest.model_validate(read_json(child(path, 'project.json')))
                    if (current.id != project_id or current.name != record.snapshot.project.name
                            or current.head != record.command.commandId):
                        return
                    if not _write_history_index_file(path, [line]):
                        return
                    key = self._history_index_cache_key(path)
                target = getattr(record.command.payload, 'targetCommandId', None)
                self._store_history_index_cache(key, HistoryIndex(
                    project_id, record.snapshot.project.name, record.command.commandId,
                    frozenset(contributions), {asset: frozenset(refs) for asset, refs in new_pins.items()},
                    (HistoryIndexEntry(
                        record.command.commandId, None, record.snapshot.eventCursor, record.command.type,
                        record.event.source if record.event is not None else None, target,
                        record.history_entry() is not None,
                        tuple(UUID(item) for item in entry['undoAssets']),
                    ),), (entry,), frozenset((record.command.commandId,)), line['checksum'],
                    (line['checksum'], time.monotonic_ns()),
                ))
                return
            if previous is None:
                previous = self._record(path, record.previousHead)
            prior_manifest = Manifest(
                id=project_id, name=previous.snapshot.project.name, head=record.previousHead,
            )
            prior = None
            key = self._history_index_cache_key(path)
            if key is not None:
                with self._cache_lock:
                    cached = self._history_index_cache.get(key)
                    if cached is not None:
                        self._history_index_cache.move_to_end(key)
                if cached is not None and self._history_index_identity_matches(cached, prior_manifest, previous):
                    loaded_at = time.monotonic_ns()
                    prior = HistoryIndex(
                        cached.project_id, cached.name, cached.head, cached.historical, cached.pins,
                        cached.entries, cached.raw_records, cached.command_ids, cached.checksum,
                        (cached.checksum, loaded_at),
                    )
            prior_historical, prior_pins = snapshot_history_contributions(previous.snapshot)
            changed, added_pins = _history_index_delta(contributions, new_pins, prior_historical, prior_pins)
            entry = _history_index_entry(record, previous.snapshot, before, sha256(raw).hexdigest())
            line = _history_index_line(
                project_id, record.snapshot.project.name, record.command.commandId,
                entry, changed, added_pins,
            )
            with self._index_lock:
                if prior is None:
                    lines = _read_history_index_file(path)
                    if not isinstance(lines, list) or not lines:
                        return
                    last = lines[-1]
                    if (not isinstance(last, dict) or last.get('format') != HISTORY_INDEX_FORMAT
                            or last.get('version') != HISTORY_INDEX_VERSION
                            or last.get('projectId') != str(project_id)
                            or _history_index_checksum(last) != last.get('checksum')):
                        return
                    try:
                        last_head = _canonical_uuid(last.get('head'))
                    except (ValueError, TypeError):
                        return
                    if last_head == record.command.commandId:
                        return
                    if last_head != record.previousHead:
                        return
                current = Manifest.model_validate(read_json(child(path, 'project.json')))
                if (current.id != project_id or current.name != record.snapshot.project.name
                        or current.head != record.command.commandId):
                    return
                if not _append_history_index_file(path, line):
                    return
                new_key = self._history_index_cache_key(path)
            if prior is None:
                return
            target = getattr(record.command.payload, 'targetCommandId', None)
            entry_object = HistoryIndexEntry(
                record.command.commandId, record.previousHead, record.snapshot.eventCursor,
                record.command.type, record.event.source if record.event is not None else None,
                target, record.history_entry() is not None,
                tuple(UUID(item) for item in entry['undoAssets']),
            )
            historical = set(prior.historical) | set(contributions)
            pins = {asset: set(refs) for asset, refs in prior.pins.items()}
            for asset, refs in new_pins.items():
                pins.setdefault(asset, set()).update(refs)
            checksum = line['checksum']
            self._store_history_index_cache(new_key, HistoryIndex(
                project_id, record.snapshot.project.name, record.command.commandId,
                frozenset(historical), {asset: frozenset(refs) for asset, refs in pins.items()},
                (entry_object, *prior.entries), (entry, *prior.raw_records),
                prior.command_ids | {record.command.commandId}, checksum, (checksum, time.monotonic_ns()),
            ))
        except (OSError, ProjectError, ValueError, TypeError):
            return

    def _current_record_detail(self, db, project_id, path, manifest, *, want_index=False,
                               recheck=True, signature=None):
        if signature is None:
            signature = _head_signature(path, manifest.head, self._verify_record_bytes)
        key = (str(path), str(manifest.head), signature)
        cached = None
        if signature is not None:
            with self._cache_lock:
                cached = self._current_cache.get(key)
                if cached is not None:
                    self._current_cache.move_to_end(key)
        if cached is not None:
            record, validated = cached
            if not want_index:
                return record, validated, None
            index = self._validated_history_index(path, manifest, record, recheck=recheck)
            if index is not None:
                if not validated:
                    with self._cache_lock:
                        existing = self._current_cache.get(key)
                        if existing is not None:
                            self._current_cache[key] = (existing[0], True)
                return record, True, index
            return record, validated, None
        record = self._record(path, manifest.head)
        if (record.command.commandId != manifest.head or record.snapshot.project.id != manifest.id
                or record.snapshot.project.name != manifest.name):
            raise ProjectError('工程提交身份不一致，原文件已保留。', 409, code='storage_unavailable')
        validated = record.previousHead is None
        if validated and (record.command.type != 'project.create' or record.snapshot.eventCursor != 1):
            raise ProjectError('工程提交历史与清单不一致，原文件已保留。', 409, code='storage_unavailable')
        index = None
        if want_index:
            index = self._validated_history_index(path, manifest, record, recheck=recheck)
            if index is not None:
                validated = True
        if signature is not None:
            with self._cache_lock:
                existing = self._current_cache.get(key)
                state = validated or (existing is not None and existing[1])
                self._current_cache[key] = (record, state)
                self._current_cache.move_to_end(key)
                while len(self._current_cache) > CURRENT_CACHE_ENTRIES:
                    self._current_cache.popitem(last=False)
            validated = state
        return record, validated, index

    def history_basis(self, project_id):
        path, manifest = self._published_manifest(project_id)
        retried = False
        while True:
            try:
                self._await_warm(project_id, manifest.head)
                before = self._history_index_cache_key(path)
                head, _, index = self._current_record_detail(None, project_id, path, manifest, want_index=True)
                if index is not None:
                    return HistoryBasis(head, path, index, None, index.version)
                current = self._published_manifest(project_id)
                if current != (path, manifest):
                    path, manifest = current
                    retried = False
                    continue
                if not retried:
                    retried = True
                    with self._publication_lock(project_id):
                        current = self._published_manifest(project_id)
                        if current == (path, manifest) and self._history_index_cache_key(path) != before:
                            head, _, index = self._current_record_detail(None, project_id, path, manifest, want_index=True)
                    if index is not None:
                        return HistoryBasis(head, path, index, None, index.version)
                    if current != (path, manifest):
                        path, manifest = current
                        retried = False
                        continue
                records, actual_path, version = self._read_history_with_path(project_id, path, manifest)
                with self._cache_lock:
                    signatures = self._history_signatures.get(version[0])
                self._rebuild_history_index(actual_path, records, signatures)
                return HistoryBasis(records[0], actual_path, None, records, version)
            except (OSError, ProjectError):
                current = self._published_manifest(project_id)
                if current == (path, manifest):
                    raise
                path, manifest = current
                retried = False

    def _current_record(self, db, project_id, path, manifest):
        record, validated, _ = self._current_record_detail(db, project_id, path, manifest)
        return record, validated

    def _current(self, db, project_id, path, manifest):
        """The head commit, reused while its file is untouched.

        Replaying and re-validating the whole chain for every read made opening
        a canvas take about a second. A commit leaves the old files alone and
        moves the head, and an outside rewrite changes the head file's
        signature, so both are noticed without trusting a bare timestamp.
        """
        return self._current_record(db, project_id, path, manifest)[0]

    def _read_snapshot(self, project_id, known_head=None):
        path, manifest = self._published_manifest(project_id)
        while True:
            try:
                record, _ = self._current_record(None, project_id, path, manifest)
                head = record.command.commandId
                if known_head is not None and head == known_head:
                    return head, None
                return head, record.snapshot.model_copy(deep=True)
            except (OSError, ProjectError):
                current = self._published_manifest(project_id)
                if current == (path, manifest):
                    raise
                path, manifest = current

    def snapshot(self, project_id):
        return self._read_snapshot(project_id)[1]

    def snapshot_if_changed(self, project_id, known_head):
        return self._read_snapshot(project_id, known_head)

    def head(self, project_id):
        """The current head commit, cheap enough to gate content-addressed caches.

        It skips the journal recovery that snapshot() runs: a caller only uses
        this to notice that a cached read is stale.
        """
        return self._find(None, project_id)[1].head

    def _read_manifest(self, project_id):
        """Resolve the current head under the catalog lock.

        Commit files are immutable once published, so the chain behind this head
        can be walked without holding the lock: a slow read only delays itself,
        not the saves and status polls that share the catalog.
        """
        with self.local.transaction() as db:
            self._recover()
            return self._find(db, project_id)

    def _prime_history_index(self, project_id):
        try:
            path, manifest = self._published_manifest(project_id)
            signature = _head_signature(path, manifest.head, self._verify_record_bytes)
            if signature is None:
                return
            self._current_record_detail(None, project_id, path, manifest, want_index=True,
                                        recheck=True, signature=signature)
        except (OSError, ProjectError, ValueError, TypeError, KeyError):
            pass

    def _load_write_basis(self, path, manifest, command_id, *, with_history):
        signature = _head_signature(path, manifest.head, self._verify_record_bytes)
        if with_history is False:
            head, _, index = self._current_record_detail(
                None, manifest.id, path, manifest, want_index=True, recheck=False, signature=signature,
            )
            if index is not None:
                known = command_id
                try:
                    if not isinstance(known, UUID):
                        known = UUID(str(known))
                except (ValueError, TypeError):
                    known = None
                duplicate = self._record(path, command_id) if known in index.command_ids else None
                return signature, head, (), duplicate
            records = self._history(path, manifest)
            head = records[0]
            duplicate = next((r for r in records if r.command.commandId == command_id), None)
        elif with_history == 'facts':
            head = self._record(path, manifest.head)
            facts = self._history_facts(path, manifest)
            records = facts
            duplicate = self._record(path, command_id) if any(f.command_id == command_id for f in facts) else None
        else:
            records = self._history(path, manifest)
            head = records[0]
            duplicate = next((r for r in records if r.command.commandId == command_id), None)
        return signature, head, records, duplicate

    def _assert_head_signature(self, path, manifest, signature):
        if signature is None or signature != _head_signature(path, manifest.head, self._verify_record_bytes):
            raise ProjectError('工程提交身份不一致，原文件已保留。', 409, code='storage_unavailable')

    @contextmanager
    def _write_basis(self, project_id, command_id, *, with_history, catalog_lock=False):
        if not catalog_lock:
            self._recover_project(project_id)
            path, manifest = self._find(None, project_id)
            signature, head, records, duplicate = self._load_write_basis(path, manifest, command_id, with_history=with_history)
            self._assert_head_signature(path, manifest, signature)
            yield None, path, manifest, head, records, duplicate
            return
        while True:
            path, manifest = self._read_manifest(project_id)
            try:
                signature, head, records, duplicate = self._load_write_basis(path, manifest, command_id, with_history=with_history)
            except (OSError, ProjectError):
                if (path, manifest) != self._read_manifest(project_id):
                    continue
                raise
            with self.local.transaction() as db:
                self._recover()
                if (path, manifest) != self._find(db, project_id):
                    continue
                self._assert_head_signature(path, manifest, signature)
                yield db, path, manifest, head, records, duplicate
                return

    def records_with_path(self, project_id):
        """Private commit records plus the resolved project directory for read-only scans."""
        records, path, _ = self.records_snapshot(project_id)
        return records, path

    def records_snapshot(self, project_id):
        path, manifest = self._published_manifest(project_id)
        return self._read_history_with_path(project_id, path, manifest)

    def records(self, project_id):
        """Private commit records for read-only scans; callers must not mutate them.

        history() deep-copies every snapshot for callers that keep the records
        around. Scans that only count versions or owners would copy hundreds of
        megabytes for long histories, so they read the shared records directly.
        """
        return self.records_with_path(project_id)[0]

    def _read_history_with_path(self, project_id, path, manifest):
        while True:
            self._await_warm(project_id, manifest.head)
            key = (str(path), str(manifest.head))
            leader = False
            with self._warm_lock:
                inflight = self._history_inflight.get(key)
                if inflight is None:
                    inflight = threading.Event()
                    self._history_inflight[key] = inflight
                    leader = True
            if not leader:
                inflight.wait(30)
            try:
                signatures = []
                previous = getattr(self._history_collector, 'signatures', None)
                self._history_collector.signatures = signatures
                loaded_at = time.monotonic_ns()
                try:
                    records = tuple(self._history(path, manifest))
                finally:
                    self._history_collector.signatures = previous
                digest = sha256(repr(signatures).encode()).hexdigest()
                with self._cache_lock:
                    self._history_signatures[digest] = tuple(signatures)
                    self._history_signatures.move_to_end(digest)
                    while len(self._history_signatures) > HISTORY_SIGNATURE_ENTRIES:
                        self._history_signatures.popitem(last=False)
                version = (digest, loaded_at)
                return records, path, version
            except (OSError, ProjectError):
                # The immutable files can move together when a project is renamed.
                current = self._published_manifest(project_id)
                if current == (path, manifest):
                    raise
                path, manifest = current
            finally:
                if leader:
                    with self._warm_lock:
                        if self._history_inflight.get(key) is inflight:
                            self._history_inflight.pop(key, None)
                    inflight.set()

    def _read_history(self, project_id, path, manifest):
        return list(self._read_history_with_path(project_id, path, manifest)[0])

    def history(self, project_id):
        records = self.records(project_id)
        # Private records are never mutated. Copy for the public caller after
        # releasing the global lock so large history reads do not block saves.
        return tuple(record.model_copy(deep=True) for record in records)

    def snapshot_with_history_facts(self, project_id):
        """Read the shared head and its compact history from one validated chain."""
        path, manifest = self._published_manifest(project_id)
        while True:
            try:
                self._await_warm(project_id, manifest.head)
                head = self._record(path, manifest.head)
                records = self._history_facts(path, manifest)
                break
            except (OSError, ProjectError):
                current = self._published_manifest(project_id)
                if current == (path, manifest):
                    raise
                path, manifest = current
        return head.snapshot, records, path

    def history_index(self, project_id):
        """Small detached event metadata; toolbar queries need no snapshots."""
        basis = self.history_basis(project_id)
        if basis.index is not None:
            return basis.head.snapshot.undoClearedThrough, tuple(dict(
                commandId=entry.command_id, type=entry.command_type, cursor=entry.cursor,
                source=entry.source, targetCommandId=entry.target_command_id,
            ) for entry in basis.index.entries if entry.visible)
        records = basis.records
        return basis.head.snapshot.undoClearedThrough, tuple(dict(
            commandId=r.command.commandId, type=r.command.type, cursor=r.snapshot.eventCursor,
            source=r.event.source if r.event is not None else None,
            targetCommandId=getattr(r.command.payload, 'targetCommandId', None),
        ) for r in records if r.history_entry() is not None)

    def receipt(self, project_id, command_id):
        return self.receipt_any(project_id, (command_id,))

    def receipt_any(self, project_id, command_ids):
        by_id = {str(record.command.commandId): record.receipt for record in self.records(project_id)}
        for command_id in command_ids:
            found = by_id.get(str(command_id))
            if found is not None:
                return found.model_copy(deep=True)
        raise ProjectError('没有该命令的已提交回执。', 404, code='missing_receipt')

    def changes(self, project_id, *, after=0, limit=100):
        if type(after) is not int or after < 0 or type(limit) is not int or not 1 <= limit <= 200:
            raise ProjectError('变更游标或分页大小无效。')
        # open() may already be proving this head. Joining that warm before the
        # catalog lock keeps a caught-up subscriber from replaying the same
        # chain while the lock is held.
        self._await_current_warm(project_id)
        path, manifest = self._published_manifest(project_id)
        head, validated = self._current_record(None, project_id, path, manifest)
        cursor = head.snapshot.eventCursor
        if after > cursor:
            raise ProjectError('变更游标超出当前工程，请重新读取快照。', 409)
        if after == cursor and validated:
            return dict(events=[], nextCursor=after, currentCursor=cursor, hasMore=False)
        records = self._read_history(project_id, path, manifest)
        cursor = records[0].snapshot.eventCursor
        if after > cursor:
            raise ProjectError('变更游标超出当前工程，请重新读取快照。', 409)
        events = [record.event for record in reversed(records) if record.event and record.event.cursor > after][:limit]
        events = [event.model_copy(deep=True) for event in events]
        return dict(events=events, nextCursor=events[-1].cursor if events else after,
                    currentCursor=cursor, hasMore=bool(events and events[-1].cursor < cursor))
