"""Local catalog lock and edit leases; project facts live in creation commits."""

from contextlib import contextmanager
import json
import os
from pathlib import Path
import sqlite3
import sys
import tempfile
import threading
import time

from filelock import FileLock
from opendirector.domain.projects import ProjectError, identifier

class _DatabaseCoordinator:
    def __init__(self):
        self.lock = threading.RLock()
        self.local = threading.local()


_DB_COORDINATORS_GUARD = threading.Lock()
_DB_COORDINATORS: dict[str, _DatabaseCoordinator] = {}


def _db_coordinator_for(path: Path) -> _DatabaseCoordinator:
    key = os.path.abspath(path)
    with _DB_COORDINATORS_GUARD:
        coordinator = _DB_COORDINATORS.get(key)
        if coordinator is None:
            coordinator = _DatabaseCoordinator()
            _DB_COORDINATORS[key] = coordinator
        return coordinator


def is_transient_sqlite_error(error: sqlite3.Error) -> bool:
    if not isinstance(error, sqlite3.OperationalError):
        return False
    code = getattr(error, "sqlite_errorcode", None)
    if isinstance(code, int) and (code & 0xFF) in {5, 6, 10}:
        return True
    message = str(error).lower()
    return any(token in message for token in ("locked", "busy", "disk i/o error"))


def _retry_sqlite(operation, *, timeout: float = 2.0):
    deadline = time.monotonic() + timeout
    delay = 0.01
    while True:
        try:
            return operation()
        except sqlite3.Error as error:
            remaining = deadline - time.monotonic()
            if not is_transient_sqlite_error(error) or remaining <= 0:
                raise
            time.sleep(min(delay, remaining))
            delay = min(delay * 2, 0.05)

def child(directory: Path, name: str) -> Path:
    # The name often comes from a request, so the join is checked in three steps:
    # reduce it to a base name, normalize the joined path, then confirm the
    # normalized path keeps the directory as its parent. Every path handed back
    # has passed all three, and callers only ever see the normalized form.
    base = os.path.basename(name)
    if base != name or base in ('', '.', '..'):
        raise ProjectError("项目内部文件必须位于项目目录内。", 409)
    root = Path(os.path.abspath(directory))
    target = os.path.abspath(root / base)
    if target.startswith(os.path.join(str(root), '')):
        path = Path(target)
        if path.is_symlink():
            raise ProjectError("项目内部文件不能是符号链接。", 409)
        return path
    raise ProjectError("项目内部文件必须位于项目目录内。", 409)


def read_json(path: Path):
    path = Path(_json_path(path))
    if path.is_symlink():
        raise ProjectError("不能读取符号链接项目文件。", 409)
    return json.loads(path.read_text(encoding="utf-8"))


def _json_path(path: str | Path) -> str:
    # Win32 metadata APIs still apply MAX_PATH on some native installations.
    # This is lexical spelling only; never resolve a link to a different object.
    value = os.path.abspath(path)
    if sys.platform != 'win32' or value.startswith('\\\\?\\'):
        return value
    return '\\\\?\\UNC\\' + value[2:] if value.startswith('\\\\') else '\\\\?\\' + value


def _replace_json(temporary: str, path: Path) -> None:
    # Windows readers/scanners can briefly deny an atomic replacement. Retry
    # only these native errors, using the same already-flushed temporary file.
    # Never unlink the destination or fall back to an in-place write. Persistent
    # permission errors still propagate, and every attempt rechecks the link rule.
    deadline = time.monotonic() + 0.5
    while True:
        if Path(_json_path(path)).is_symlink():
            raise ProjectError("不能覆盖符号链接项目文件。", 409)
        try:
            os.replace(_json_path(temporary), _json_path(path))
            return
        except OSError as error:
            remaining = deadline - time.monotonic()
            if os.name != 'nt' or getattr(error, 'winerror', None) not in {5, 32, 33} or remaining <= 0:
                raise
            time.sleep(min(0.01, remaining))


def write_json(path: Path, value) -> None:
    if Path(_json_path(path)).is_symlink():
        raise ProjectError("不能覆盖符号链接项目文件。", 409)
    fd, temporary = tempfile.mkstemp(prefix=".opendirector-", suffix=".tmp", dir=_json_path(path.parent))
    try:
        with os.fdopen(fd, "w", encoding="utf-8") as stream:
            json.dump(value, stream, ensure_ascii=False, indent=2)
            stream.flush()
            os.fsync(stream.fileno())
        _replace_json(temporary, path)
    finally:
        if os.path.exists(temporary):
            os.unlink(temporary)


class LocalProjects:
    """Coordination only; never reads, migrates or repairs old project data."""
    LEASE_SECONDS = 60
    # A run blocks project moves and deletion like a browser lease. Its
    # separate key lets browsers open or release their own editing session.
    _AGENT_SESSION_PREFIX = "agent:"

    def __init__(self, repository: Path):
        self.repository = repository.resolve()
        self.root = self.repository / "projects"
        self.state_dir = self.repository / ".opendirector"
        self.state_dir.mkdir(parents=True, exist_ok=True)
        self.lock = FileLock(self.state_dir / "catalog.lock", timeout=15)
        self.database = self.state_dir / "catalog.sqlite3"
        self._db_coordinator = _db_coordinator_for(self.database)
        self._db_write_lock = self._db_coordinator.lock
        with self.transaction() as db:
            db.execute("""
                CREATE TABLE IF NOT EXISTS sessions (
                    id TEXT PRIMARY KEY, project_id TEXT NOT NULL, expires REAL NOT NULL,
                    path TEXT NOT NULL DEFAULT '',
                    client_partition TEXT NOT NULL DEFAULT '',
                    conn_count INTEGER NOT NULL DEFAULT 0,
                    detached_at REAL,
                    kind TEXT NOT NULL DEFAULT 'browser'
                )
            """)
            existing_cols = {row["name"] for row in db.execute("PRAGMA table_info(sessions)").fetchall()}
            if "client_partition" not in existing_cols:
                db.execute("ALTER TABLE sessions ADD COLUMN client_partition TEXT NOT NULL DEFAULT ''")
            if "conn_count" not in existing_cols:
                db.execute("ALTER TABLE sessions ADD COLUMN conn_count INTEGER NOT NULL DEFAULT 0")
            if "detached_at" not in existing_cols:
                db.execute("ALTER TABLE sessions ADD COLUMN detached_at REAL")
            if "kind" not in existing_cols:
                db.execute("ALTER TABLE sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'browser'")
            db.execute("CREATE INDEX IF NOT EXISTS sessions_project ON sessions(project_id)")
            db.execute("""
                CREATE TABLE IF NOT EXISTS project_fences (
                    project_id TEXT PRIMARY KEY,
                    fence INTEGER NOT NULL DEFAULT 1,
                    path TEXT NOT NULL DEFAULT ''
                )
            """)
        with self.lease_db_write() as db:
            now = time.time()
            db.execute("DELETE FROM sessions WHERE expires<=?", (now,))
            db.execute(
                "UPDATE sessions SET conn_count = 0, detached_at = COALESCE(detached_at, ?) "
                "WHERE id NOT LIKE ? AND kind='browser'",
                (now, self._AGENT_SESSION_PREFIX + "%"),
            )

    def _connect_db(self, *, readonly: bool = False) -> sqlite3.Connection:
        def open_connection():
            db = sqlite3.connect(self.database, timeout=15, isolation_level=None)
            try:
                db.row_factory = sqlite3.Row
                db.execute("PRAGMA busy_timeout = 15000")
                if readonly:
                    db.execute("PRAGMA query_only = ON")
                return db
            except BaseException:
                db.close()
                raise

        return _retry_sqlite(open_connection)

    @contextmanager
    def lease_db_read(self):
        db = self._connect_db(readonly=True)
        try:
            yield db
        finally:
            db.close()

    @contextmanager
    def lease_db_write(self):
        coordinator = self._db_coordinator
        with coordinator.lock:
            existing = getattr(coordinator.local, "conn", None)
            if existing is not None:
                depth = getattr(coordinator.local, "depth", 1)
                savepoint = f"od_sp_{depth}"
                coordinator.local.depth = depth + 1
                existing.execute(f"SAVEPOINT {savepoint}")
                try:
                    yield existing
                    existing.execute(f"RELEASE SAVEPOINT {savepoint}")
                except BaseException:
                    try:
                        existing.execute(f"ROLLBACK TO SAVEPOINT {savepoint}")
                        existing.execute(f"RELEASE SAVEPOINT {savepoint}")
                    except sqlite3.Error:
                        pass
                    raise
                finally:
                    coordinator.local.depth = depth
                return

            db = self._connect_db(readonly=False)
            try:
                _retry_sqlite(lambda: db.execute("BEGIN IMMEDIATE"))
                coordinator.local.conn = db
                coordinator.local.depth = 1
                yield db
                if db.in_transaction:
                    _retry_sqlite(lambda: db.execute("COMMIT"))
            except BaseException:
                if db.in_transaction:
                    try:
                        db.execute("ROLLBACK")
                    except sqlite3.Error:
                        pass
                raise
            finally:
                coordinator.local.conn = None
                coordinator.local.depth = 0
                db.close()

    @contextmanager
    def transaction(self):
        with self.lock:
            with self.lease_db_write() as db:
                yield db


    def _check_root(self):
        if self.root.is_symlink() or self.root.resolve() != self.root:
            raise ProjectError("projects 不能是符号链接，请使用仓库内的项目文件夹。", 409)
        if self.root.exists() and not self.root.is_dir():
            raise ProjectError("仓库下的 projects 不是文件夹，请检查后重试。", 409)


    @staticmethod
    def _conflict(parent: Path, name: str, source: Path | None = None):
        for entry in parent.iterdir():
            if entry.name.casefold() == name.casefold() and entry != source:
                raise ProjectError("该位置已有同名文件或文件夹，请使用其他名称。", 409)


    def acquire_edit_lease(self, db: sqlite3.Connection, project: dict[str, str], session: str, *,
                           persistent=False, allow_preview=False, client_partition: str = "",
                           kind: str = "browser") -> bool:
        identifier(session)
        now = time.time()
        session_kind = "cli" if kind == "cli" else "browser"
        if session_kind == "cli":
            # Collaborative CLI sessions coexist with an active browser editor without taking over.
            expires = now + self.LEASE_SECONDS
            db.execute(
                "INSERT INTO sessions(id,project_id,expires,path,client_partition,conn_count,detached_at,kind) "
                "VALUES (?,?,?,?,?,0,NULL,'cli') "
                "ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,expires=excluded.expires,"
                "path=excluded.path,kind='cli'",
                (session, project["id"], expires, project["path"], client_partition),
            )
            return True
        editor = self.editor(db, project["id"], now=now)
        if editor and editor["id"] != session:
            partition_matches = (
                bool(client_partition) and editor["client_partition"] == client_partition
            ) or editor["client_partition"] == ""
            can_self_heal = (
                partition_matches
                and int(editor["conn_count"] or 0) == 0
                and editor["detached_at"] is not None
                and (now - float(editor["detached_at"])) >= 2.0
            )
            if can_self_heal:
                db.execute("DELETE FROM sessions WHERE id=?", (editor["id"],))
                editor = None
            else:
                if not allow_preview:
                    raise ProjectError("该项目正在其他窗口中打开，请先关闭后再试。", 409, code="project_open_elsewhere")
                db.execute("DELETE FROM sessions WHERE id=?", (session,))
                return False
        if editor:
            if editor["path"] != project["path"]:
                raise ProjectError("项目目录已在应用外改名或移动，请复制未保存内容并刷新页面。", 409)
            if editor["expires"] == float("inf"):
                if client_partition and editor["client_partition"] != client_partition:
                    db.execute("UPDATE sessions SET client_partition=? WHERE id=?", (client_partition, session))
                return True
        expires = float("inf") if persistent else now + self.LEASE_SECONDS
        db.execute(
            "INSERT INTO sessions(id,project_id,expires,path,client_partition,conn_count,detached_at,kind) "
            "VALUES (?,?,?,?,?,0,NULL,'browser') "
            "ON CONFLICT(id) DO UPDATE SET project_id=excluded.project_id,expires=excluded.expires,"
            "path=excluded.path,kind='browser',client_partition=CASE WHEN excluded.client_partition<>'' THEN excluded.client_partition ELSE sessions.client_partition END",
            (session, project["id"], expires, project["path"], client_partition),
        )
        return True

    def editor(self, db, project_id, *, now=None):
        return db.execute(
            "SELECT id, path, expires, client_partition, conn_count, detached_at, kind FROM sessions "
            "WHERE project_id=? AND id NOT LIKE ? AND kind='browser' AND expires>? LIMIT 1",
            (project_id, self._AGENT_SESSION_PREFIX + "%", time.time() if now is None else now),
        ).fetchone()

    def resolve_session_source(self, db, project_id, session: str | None, *, default: str = "ui") -> str:
        if not session:
            return default
        row = db.execute(
            "SELECT kind FROM sessions WHERE id=? AND project_id=? AND expires>?",
            (session, str(project_id), time.time()),
        ).fetchone()
        if row is not None and row["kind"] == "cli":
            return "external"
        return default

    def attach_stream(self, session: str, project_id) -> None:
        with self.lease_db_write() as db:
            db.execute(
                "UPDATE sessions SET conn_count = conn_count + 1, detached_at = NULL WHERE id=? AND project_id=?",
                (session, str(project_id)),
            )

    def detach_stream(self, session: str, project_id) -> None:
        now = time.time()
        with self.lease_db_write() as db:
            db.execute(
                "UPDATE sessions SET conn_count = CASE WHEN conn_count > 0 THEN conn_count - 1 ELSE 0 END, "
                "detached_at = CASE WHEN conn_count <= 1 THEN ? ELSE detached_at END "
                "WHERE id=? AND project_id=?",
                (now, session, str(project_id)),
            )

    def editing_state(self, db, project_id, session):
        editor = self.editor(db, project_id)
        return {'mode': 'edit' if editor and editor['id'] == session else 'preview'}

    def take_edit_ownership(self, db, project, session, *, persistent=True, client_partition: str = ""):
        editor = self.editor(db, project['id'])
        if editor and editor['id'] != session:
            db.execute("DELETE FROM sessions WHERE id=?", (editor['id'],))
        self.acquire_edit_lease(db, project, session, persistent=persistent, client_partition=client_partition)
        return self.editing_state(db, project['id'], session)

    def agent_session_key(self, session: str) -> str:
        return self._AGENT_SESSION_PREFIX + identifier(session)

    def start_agent_session(self, db, project_id, path: Path, session: str):
        """Called in the transaction that validates the browser lease and accepts the turn."""
        now = time.time()
        db.execute("DELETE FROM sessions WHERE expires<=? AND id LIKE ?",
                   (now, self._AGENT_SESSION_PREFIX + "%"))
        db.execute("INSERT INTO sessions(id,project_id,expires,path) VALUES (?,?,?,?)",
                   (self.agent_session_key(session), str(project_id), now + self.LEASE_SECONDS, str(path)))

    def release_agent_session(self, session: str):
        self.release(self.agent_session_key(session))

    def release(self, session: str):
        with self.lease_db_write() as db:
            db.execute("DELETE FROM sessions WHERE id=?", (session,))

    def bump_project_fence(self, db: sqlite3.Connection, project_id, path: str = "") -> int:
        key = str(project_id)
        db.execute(
            "INSERT INTO project_fences(project_id, fence, path) VALUES (?, 1, ?) "
            "ON CONFLICT(project_id) DO UPDATE SET fence = project_fences.fence + 1, path = excluded.path",
            (key, path),
        )
        row = db.execute("SELECT fence FROM project_fences WHERE project_id=?", (key,)).fetchone()
        return int(row["fence"]) if row else 1

    def project_fence(self, db: sqlite3.Connection, project_id) -> int:
        row = db.execute("SELECT fence FROM project_fences WHERE project_id=?", (str(project_id),)).fetchone()
        return int(row["fence"]) if row else 0

    def remove_project_fence(self, db: sqlite3.Connection, project_id) -> None:
        db.execute("DELETE FROM project_fences WHERE project_id=?", (str(project_id),))
