"""Independent content-addressed storage for the global skill library.

Layout below the application state directory (never shared with the asset
library's blobs)::

    <state_dir>/skill-library/index.json
    <state_dir>/skill-library/blobs/<sha256>
    <state_dir>/skill-library/skill-library.lock

``index.json`` holds immutable version manifests and durable operationId
receipts in one atomic document so a successful write and its receipt commit
together. Blob reads verify the SHA-256 digest instead of trusting the path.
"""
from contextlib import contextmanager
import hashlib
import json
import os
from pathlib import Path
import re
import stat
import tempfile
import threading

from filelock import FileLock
from pydantic import ValidationError

from opendirector.domain.creation.library_skills import SkillIndex, SkillMutationReceipt
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.directories import sync_directory
from opendirector.infrastructure.local_projects import child, staged_json

INDEX = 'index.json'
BLOBS = 'blobs'
LOCK = 'skill-library.lock'
_DIGEST = re.compile(r'^[0-9a-f]{64}$')


def _corrupt_index() -> ProjectError:
    return ProjectError('技能库索引损坏或格式版本不受支持，未覆盖原文件。', 409, code='skill_storage_corrupt')


def _parse_index(raw) -> SkillIndex:
    if not isinstance(raw, dict):
        raise ValueError('Skill index must be an object')
    if set(raw) != {'version', 'revision', 'entries', 'operations'}:
        raise ValueError('Skill index is incomplete or has unknown fields')
    if type(raw['version']) is not int or raw['version'] != 1:
        raise ValueError('Unsupported skill index version')
    if type(raw['revision']) is not int or raw['revision'] < 1:
        raise ValueError('Invalid skill index revision')
    if not isinstance(raw['entries'], dict) or not isinstance(raw['operations'], dict):
        raise ValueError('Invalid skill index collections')
    index = SkillIndex.model_validate(raw)
    for operation in index.operations.values():
        try:
            SkillMutationReceipt.model_validate(operation.response)
        except Exception:
            raise ValueError('Invalid stored skill operation response') from None
    return index


class SkillLibraryStore:
    """Reads and atomically commits the global skill-library index and blobs."""

    def __init__(self, state_dir: Path):
        self.root = Path(state_dir) / 'skill-library'
        self.blobs = self.root / BLOBS
        self.index_path = self.root / INDEX
        self._thread_lock = threading.RLock()
        self._tx_local = threading.local()
        self._cache_lock = threading.Lock()
        self._index_cache = None
        self.lock = FileLock(self.root / LOCK, timeout=30)

    def _ensure_dirs(self) -> None:
        for path in (self.root, self.blobs):
            if path.is_symlink():
                raise ProjectError('技能库存储目录不能是符号链接。', 409, code='skill_storage_corrupt')
            path.mkdir(parents=True, exist_ok=True)
            if not path.is_dir():
                raise ProjectError('技能库存储目录被占用。', 409, code='skill_storage_corrupt')

    def _checkpoint(self, stage: str) -> None:
        """Fault-injection boundary used by storage recovery tests."""

    # -- index -------------------------------------------------------------

    def _signature(self):
        try:
            info = os.lstat(self.index_path)
        except FileNotFoundError:
            return None
        return (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def read(self) -> SkillIndex:
        if not os.path.lexists(self.index_path):
            with self._cache_lock:
                self._index_cache = None
            return SkillIndex()
        signature = self._signature()
        if signature is not None:
            with self._cache_lock:
                cached = self._index_cache
            if cached is not None and cached[0] == signature:
                return cached[1]
        try:
            if self.index_path.is_symlink() or not self.index_path.is_file():
                raise ValueError('Invalid skill index file')
            raw = json.loads(self.index_path.read_text(encoding='utf-8'))
            index = _parse_index(raw)
        except (OSError, ValueError, TypeError, UnicodeDecodeError, ValidationError, RecursionError):
            with self._cache_lock:
                self._index_cache = None
            raise _corrupt_index() from None
        if signature is not None:
            with self._cache_lock:
                self._index_cache = (signature, index)
        return index

    def write(self, index: SkillIndex, *, transaction=None) -> None:
        self._ensure_dirs()
        payload = index.model_dump(mode='json', exclude_none=False)
        with staged_json(self.index_path, payload) as publish:
            self._checkpoint('index_before_replace')
            publish()
        if transaction is not None:
            transaction.published = True
        sync_directory(self.root)
        signature = self._signature()
        with self._cache_lock:
            self._index_cache = (signature, index) if signature is not None else None

    class _Transaction:
        def __init__(self, store: 'SkillLibraryStore'):
            self.store = store
            self.index: SkillIndex | None = None
            self.published = False

        def __enter__(self):
            self.store._thread_lock.acquire()
            try:
                self.store._ensure_dirs()
                self.store.lock.acquire()
            except BaseException:
                self.store._thread_lock.release()
                raise
            try:
                self.index = self.store.read()
                self.store._tx_local.new_blobs = []
            except BaseException:
                self.store.lock.release()
                self.store._thread_lock.release()
                raise
            return self

        def __exit__(self, kind, value, traceback):
            created = list(getattr(self.store._tx_local, 'new_blobs', []))
            try:
                if kind is None:
                    self.store.write(self.index, transaction=self)
                elif not self.published:
                    self._cleanup(created)
            except BaseException:
                if kind is None and not self.published:
                    self._cleanup(created)
                raise
            finally:
                try:
                    del self.store._tx_local.new_blobs
                except AttributeError:
                    pass
                self.store.lock.release()
                self.store._thread_lock.release()
            return False

        def _cleanup(self, shas):
            for sha in shas:
                try:
                    path = self.store.blob_path(sha)
                except ProjectError:
                    continue
                if path.exists() and not path.is_symlink():
                    try:
                        path.unlink()
                    except OSError:
                        pass

    @contextmanager
    def transaction(self):
        with self._Transaction(self) as tx:
            yield tx

    # -- blobs -------------------------------------------------------------

    def blob_path(self, sha: str) -> Path:
        if not isinstance(sha, str) or not _DIGEST.fullmatch(sha):
            raise ProjectError('技能内容标识无效。', 409, code='skill_blob_corrupt')
        try:
            return child(self.blobs, sha)
        except ProjectError:
            raise ProjectError('技能内容路径无效。', 409, code='skill_blob_corrupt') from None

    def has_blob(self, sha: str) -> bool:
        try:
            path = self.blob_path(sha)
        except ProjectError:
            return False
        return path.is_file() and not path.is_symlink()

    def put_blob(self, data: bytes) -> str:
        self._ensure_dirs()
        sha = hashlib.sha256(data).hexdigest()
        path = self.blob_path(sha)
        if path.exists():
            # Never reuse a path whose bytes no longer match its content address.
            existing = self.read_blob(sha)
            if existing != data:
                raise ProjectError('技能内容校验失败，已保留原内容。', 409, code='skill_blob_corrupt')
            return sha
        fd, temporary = tempfile.mkstemp(prefix='.skill-library-', suffix='.tmp', dir=self.blobs)
        try:
            with os.fdopen(fd, 'wb') as stream:
                stream.write(data)
                stream.flush()
                os.fsync(stream.fileno())
            self._checkpoint('blob_before_replace')
            os.replace(temporary, path)
            created = getattr(self._tx_local, 'new_blobs', None)
            if created is not None:
                created.append(sha)
            sync_directory(self.blobs)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)
        return sha

    def read_blob(self, sha: str) -> bytes:
        path = self.blob_path(sha)
        flags = os.O_RDONLY | getattr(os, 'O_NOFOLLOW', 0) | getattr(os, 'O_BINARY', 0)
        try:
            fd = os.open(path, flags)
        except FileNotFoundError:
            raise ProjectError('技能内容已丢失，请重新导入技能。', 410, code='skill_blob_missing') from None
        except OSError as error:
            if path.is_symlink():
                raise ProjectError('技能内容校验失败，请重新导入。', 409, code='skill_blob_corrupt') from None
            raise error
        try:
            with os.fdopen(fd, 'rb') as stream:
                info = os.fstat(stream.fileno())
                if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1:
                    raise ProjectError('技能内容校验失败，请重新导入。', 409, code='skill_blob_corrupt')
                data = stream.read()
        except ProjectError:
            raise
        except OSError:
            raise
        if hashlib.sha256(data).hexdigest() != sha:
            raise ProjectError('技能内容校验失败，请重新导入。', 409, code='skill_blob_corrupt')
        return data
