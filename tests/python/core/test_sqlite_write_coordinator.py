"""Unit tests for P1-01 SQLite per-database write coordinator, read/write split, and error mapping."""
from __future__ import annotations

import sqlite3
import threading
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient

from opendirector.infrastructure.local_projects import LocalProjects, is_transient_sqlite_error
from opendirector_api.main import create_app


def test_reentrant_savepoint_commits_and_rolls_back_inner_only(tmp_path):
    store = LocalProjects(tmp_path)
    outer_sid = str(uuid4())
    inner_ok_sid = str(uuid4())
    inner_fail_sid = str(uuid4())
    pid = str(uuid4())

    with store.lease_db_write() as outer_db:
        outer_db.execute(
            "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
            (outer_sid, pid, 9_999_999_999.0, ""),
        )
        # Nested write that succeeds should commit into the outer transaction.
        with store.lease_db_write() as inner_db:
            assert inner_db is outer_db
            inner_db.execute(
                "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                (inner_ok_sid, pid, 9_999_999_999.0, ""),
            )
        # Nested write that raises should roll back ONLY its savepoint.
        with pytest.raises(RuntimeError, match="inner boom"):
            with store.lease_db_write() as inner_db:
                inner_db.execute(
                    "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                    (inner_fail_sid, pid, 9_999_999_999.0, ""),
                )
                raise RuntimeError("inner boom")

    with store.lease_db_read() as db:
        ids = {row["id"] for row in db.execute("SELECT id FROM sessions").fetchall()}
    assert outer_sid in ids
    assert inner_ok_sid in ids
    assert inner_fail_sid not in ids


def test_concurrent_multithreaded_writes_serialize_without_database_locked(tmp_path):
    store = LocalProjects(tmp_path)
    pid = str(uuid4())
    barrier = threading.Barrier(8)
    errors: list[Exception] = []

    def writer(idx: int):
        barrier.wait()
        try:
            for step in range(10):
                with store.lease_db_write() as db:
                    db.execute(
                        "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                        (f"{idx}-{step}", pid, 9_999_999_999.0, ""),
                    )
        except Exception as exc:
            errors.append(exc)

    with ThreadPoolExecutor(max_workers=8) as pool:
        futs = [pool.submit(writer, i) for i in range(8)]
        for f in futs:
            f.result()

    assert errors == []
    with store.lease_db_read() as db:
        count = db.execute("SELECT COUNT(*) FROM sessions").fetchone()[0]
    assert count == 80


def test_lease_db_read_enforces_query_only(tmp_path):
    store = LocalProjects(tmp_path)
    with store.lease_db_read() as db:
        with pytest.raises(sqlite3.OperationalError):
            db.execute(
                "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                (str(uuid4()), str(uuid4()), 9_999_999_999.0, ""),
            )


def test_is_transient_sqlite_error_classification():
    assert is_transient_sqlite_error(sqlite3.OperationalError("database is locked")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("database table is busy")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("disk I/O error")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("no such table: foo")) is False
    assert is_transient_sqlite_error(sqlite3.IntegrityError("UNIQUE constraint failed")) is False


def test_fastapi_sqlite_error_handler_maps_transient_to_409_and_fatal_to_503(tmp_path):
    store = LocalProjects(tmp_path)
    app = create_app(store=store)

    @app.get("/_test_sqlite_busy")
    def _busy():
        raise sqlite3.OperationalError("database is locked")

    @app.get("/_test_sqlite_fatal")
    def _fatal():
        raise sqlite3.DatabaseError("database disk image is malformed")

    with TestClient(app, raise_server_exceptions=False) as client:
        r_busy = client.get("/_test_sqlite_busy")
        assert r_busy.status_code == 409
        assert r_busy.json().get("code") == "storage_busy"
        assert r_busy.headers.get("retry-after") == "1"

        r_fatal = client.get("/_test_sqlite_fatal")
        assert r_fatal.status_code == 503
