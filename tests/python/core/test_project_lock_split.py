from __future__ import annotations

import sqlite3
import threading
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from filelock import FileLock
from opendirector.application.creation.creation_history import CreationHistory
from opendirector.application.media_tools import creation_tool_drafts as tool_drafts
from opendirector.application.media_tools.tool_tasks import ToolTasks
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects, is_transient_sqlite_error
from opendirector_api.main import create_app

# Project lock split

def _make_projects(tmp_path: Path) -> CreationProjects:
    return CreationProjects(LocalProjects(tmp_path))


def _create_project(projects: CreationProjects, name: str = "Lock Split"):
    project_id = uuid4()
    command = parse_command({
        "type": "project.create",
        "projectId": str(project_id),
        "commandId": str(uuid4()),
        "payload": {"name": name},
    })
    return projects.execute(command)


def _create_text_node_command(project_id, title: str = "Hello"):
    return parse_command({
        "type": "canvas.show",
        "projectId": str(project_id),
        "commandId": str(uuid4()),
        "payload": {
            "item": {
                "id": str(uuid4()),
                "projectId": str(project_id),
                "kind": "text",
                "title": title,
                "binding": {"role": "empty"},
            },
        },
    })


def _track_lock_order(monkeypatch, projects: CreationProjects) -> list[str]:
    events: list[str] = []
    orig_tool = projects._tool_lock
    orig_pub = projects._publication_lock
    orig_conv = projects._conv_lock
    orig_tx = projects.local.transaction

    class _TrackedLock:
        def __init__(self, inner, label: str):
            self._inner = inner
            self._label = label

        def acquire(self, *args, **kwargs):
            events.append(self._label)
            return self._inner.acquire(*args, **kwargs)

        def __enter__(self):
            events.append(self._label)
            return self._inner.__enter__()

        def __exit__(self, *args):
            return self._inner.__exit__(*args)

    @contextmanager
    def tracked_tx():
        events.append("L4")
        with orig_tx() as db:
            yield db

    monkeypatch.setattr(projects, "_tool_lock", lambda pid: _TrackedLock(orig_tool(pid), "L1"))
    monkeypatch.setattr(projects, "_publication_lock", lambda pid: _TrackedLock(orig_pub(pid), "L2"))
    monkeypatch.setattr(projects, "_conv_lock", lambda pid: _TrackedLock(orig_conv(pid), "L3"))
    monkeypatch.setattr(projects.local, "transaction", tracked_tx)
    return events


def test_ordinary_commit_skips_catalog_lock_and_runs_concurrently_across_projects(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_ordinary_commit_skips_catalog_lock_and_runs_concurrently_across_projects(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_single_project_recovery_skips_catalog_lock_for_ordinary_journal(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_rename_recovery_acquires_catalog_lock_under_publication_lock(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_asset_delete_acquires_tool_lock_before_publication_lock_without_catalog_lock(tmp_path, monkeypatch)


def check_ordinary_commit_skips_catalog_lock_and_runs_concurrently_across_projects(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    p1 = _create_project(projects, "Alpha").projectId
    p2 = _create_project(projects, "Beta").projectId
    s1, s2 = str(uuid4()), str(uuid4())
    projects.open_canvas(p1, s1, allow_preview=False)
    projects.open_canvas(p2, s2, allow_preview=False)

    events = _track_lock_order(monkeypatch, projects)
    projects.local.lock.timeout = 0.05

    external = FileLock(projects.local.lock.lock_file, timeout=1, thread_local=False)
    external.acquire()
    try:
        r1 = projects.execute(_create_text_node_command(p1, "A"), session=s1)
        r2 = projects.execute(_create_text_node_command(p2, "B"), session=s2)
    finally:
        external.release()

    assert r1.status == "applied"
    assert r2.status == "applied"
    assert "L4" not in events
    assert events.count("L2") >= 2

    entered = threading.Barrier(2, timeout=5)
    orig_checkpoint = projects._checkpoint

    def synced_checkpoint(stage):
        if stage == "journaled":
            entered.wait()
        orig_checkpoint(stage)

    monkeypatch.setattr(projects, "_checkpoint", synced_checkpoint)
    results: dict[str, str] = {}
    errors: list[Exception] = []

    def worker(pid, sess, key):
        try:
            receipt = projects.execute(_create_text_node_command(pid, key), session=sess)
            results[key] = receipt.status
        except Exception as exc:
            errors.append(exc)

    t1 = threading.Thread(target=worker, args=(p1, s1, "p1"))
    t2 = threading.Thread(target=worker, args=(p2, s2, "p2"))
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)

    assert not errors
    assert results == {"p1": "applied", "p2": "applied"}


def check_single_project_recovery_skips_catalog_lock_for_ordinary_journal(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Recover Ordinary").projectId
    session = str(uuid4())
    projects.open_canvas(pid, session, allow_preview=False)

    cmd = _create_text_node_command(pid, "Crashed after journal")

    def fail_after_journal(stage):
        if stage == "journaled":
            raise RuntimeError("simulated crash after journal")

    monkeypatch.setattr(projects, "_checkpoint", fail_after_journal)
    with pytest.raises(RuntimeError, match="simulated crash"):
        projects.execute(cmd, session=session)
    assert projects._journal(pid).exists()

    monkeypatch.setattr(projects, "_checkpoint", lambda stage: None)
    events = _track_lock_order(monkeypatch, projects)
    projects.local.lock.timeout = 0.05

    external = FileLock(projects.local.lock.lock_file, timeout=1, thread_local=False)
    external.acquire()
    try:
        snapshot = projects.snapshot(pid)
    finally:
        external.release()

    assert not projects._journal(pid).exists()
    assert len(snapshot.canvasItems) == 1
    assert "L4" not in events
    assert "L2" in events


def check_rename_recovery_acquires_catalog_lock_under_publication_lock(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Before Rename").projectId

    rename_cmd = parse_command({
        "type": "project.rename",
        "projectId": str(pid),
        "commandId": str(uuid4()),
        "expectedVersions": [{"objectType": "project", "id": str(pid), "revision": 1}],
        "payload": {"name": "After Rename"},
    })

    def fail_after_journal(stage):
        if stage == "journaled":
            raise RuntimeError("simulated crash during rename")

    monkeypatch.setattr(projects, "_checkpoint", fail_after_journal)
    with pytest.raises(RuntimeError, match="simulated crash"):
        projects.execute(rename_cmd)
    assert projects._journal(pid).exists()

    monkeypatch.setattr(projects, "_checkpoint", lambda stage: None)
    events = _track_lock_order(monkeypatch, projects)
    snapshot = projects.snapshot(pid)

    assert not projects._journal(pid).exists()
    assert snapshot.project.name == "After Rename"
    assert events.index("L2") < events.index("L4")


def test_lock_order_invariants_for_create_rename_trash_and_cleanup(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)

    events = _track_lock_order(monkeypatch, projects)
    created = _create_project(projects, "Order Check")
    pid = created.projectId
    assert events == ["L2", "L4"]

    events.clear()
    rename_cmd = parse_command({
        "type": "project.rename",
        "projectId": str(pid),
        "commandId": str(uuid4()),
        "expectedVersions": [{"objectType": "project", "id": str(pid), "revision": 1}],
        "payload": {"name": "Order Check Renamed"},
    })
    assert projects.execute(rename_cmd).status == "applied"
    assert events == ["L2", "L4", "L4"]

    events.clear()
    trash_cmd = parse_command({
        "type": "project.trash",
        "projectId": str(pid),
        "commandId": str(uuid4()),
        "expectedVersions": [{"objectType": "project", "id": str(pid), "revision": 2}],
        "payload": {},
    })
    assert projects.execute(trash_cmd).status == "noop"
    assert events[:4] == ["L1", "L2", "L3", "L4"]

    corrupt_pid = _create_project(projects, "Corrupt Me").projectId
    corrupt_path, _ = projects._published_manifest(corrupt_pid)
    for commit_file in (corrupt_path / "commits").glob("*.json"):
        commit_file.write_text("{corrupt", encoding="utf-8")

    events.clear()
    result = projects.cleanup_unreadable()
    assert result["removed"] == ["Corrupt Me"]
    assert ["L1", "L2", "L3", "L4"] == events[1:5]


def check_asset_delete_acquires_tool_lock_before_publication_lock_without_catalog_lock(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Delete Order").projectId
    session = str(uuid4())
    projects.open_canvas(pid, session, allow_preview=False)

    events = _track_lock_order(monkeypatch, projects)
    history = CreationHistory(projects)
    missing_asset_id = str(uuid4())
    delete_cmd = parse_command({
        "type": "asset.delete",
        "projectId": str(pid),
        "commandId": str(uuid4()),
        "expectedVersions": [{"objectType": "asset", "id": missing_asset_id, "revision": 1}],
        "expectedPreview": "0" * 64,
        "payload": {"assetIds": [missing_asset_id], "clearHistory": False},
    })
    receipt = history._delete(delete_cmd, session=session, source="ui")
    assert receipt.status == "rejected"
    assert "L4" not in events
    assert events.index("L1") < events.index("L2")


def test_tool_prepare_holds_l1_then_l2_during_final_acceptance_and_blocks_concurrent_canvas_commit(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_tool_prepare_holds_l1_then_l2_during_final_acceptance_and_blocks_concurrent_canvas_commit(tmp_path, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        check_close_and_tool_ledger_writes_serialize_under_l5_lease_check(tmp_path, monkeypatch)


def check_tool_prepare_holds_l1_then_l2_during_final_acceptance_and_blocks_concurrent_canvas_commit(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Tool Prepare Serialization").projectId
    session = str(uuid4())
    projects.open_canvas(pid, session, allow_preview=False)

    class _StubAvailability:
        def prepare_many(self, configs):
            return [None for _ in configs]

    tasks = ToolTasks(projects.local, configs=None, assets=None, projects=projects, availability=_StubAvailability())
    events = _track_lock_order(monkeypatch, projects)

    in_final_accept = threading.Event()
    release_final_accept = threading.Event()
    order: list[str] = []

    def fake_prepare_locked(project_id, value, sess, *, inspect=False, prepared=None):
        if inspect:
            return {}
        cursor_before = projects.snapshot(project_id).eventCursor
        in_final_accept.set()
        assert release_final_accept.wait(timeout=5)
        cursor_after = projects.snapshot(project_id).eventCursor
        assert cursor_after == cursor_before
        order.append("tool_accepted")
        return {"id": value["id"], "status": "queued"}, tmp_path, {}

    monkeypatch.setattr(tasks, "_prepare_locked", fake_prepare_locked)

    prepare_result: list[dict] = []
    errors: list[Exception] = []

    def run_prepare():
        try:
            task, _, _ = tasks._prepare(str(pid), {"id": str(uuid4()), "tool": "upscale"}, session)
            prepare_result.append(task)
        except Exception as exc:
            errors.append(exc)

    prep_thread = threading.Thread(target=run_prepare)
    prep_thread.start()
    assert in_final_accept.wait(timeout=5)

    commit_started = threading.Event()
    commit_done = threading.Event()

    def run_canvas_commit():
        try:
            commit_started.set()
            receipt = projects.execute(_create_text_node_command(pid, "Concurrent Update"), session=session)
            assert receipt.status == "applied"
            order.append("canvas_committed")
        except Exception as exc:
            errors.append(exc)
        finally:
            commit_done.set()

    commit_thread = threading.Thread(target=run_canvas_commit)
    commit_thread.start()
    assert commit_started.wait(timeout=5)
    assert not commit_done.wait(timeout=0.15)

    release_final_accept.set()
    prep_thread.join(timeout=5)
    commit_thread.join(timeout=5)

    assert not errors
    assert len(prepare_result) == 1
    assert order == ["tool_accepted", "canvas_committed"]
    assert "L4" not in events
    assert events[:3] == ["L1", "L1", "L2"]


def test_close_and_ordinary_save_serialize_around_durable_intent(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Close vs Save").projectId
    session = str(uuid4())
    projects.open_canvas(pid, session, allow_preview=False)

    apply_entered = threading.Event()
    allow_apply_finish = threading.Event()
    save_error: list[Exception] = []

    def slow_apply(snapshot):
        apply_entered.set()
        assert allow_apply_finish.wait(timeout=5)
        return snapshot

    cmd_rejected = _create_text_node_command(pid, "After Close")

    def run_save_before_close():
        try:
            projects.commit(cmd_rejected, slow_apply, session=session, source="ui")
        except Exception as exc:
            save_error.append(exc)

    t1 = threading.Thread(target=run_save_before_close)
    t1.start()
    assert apply_entered.wait(timeout=5)

    projects.local.release(session)
    allow_apply_finish.set()
    t1.join(timeout=5)

    assert len(save_error) == 1
    assert isinstance(save_error[0], ProjectError)
    assert save_error[0].code == "session_expired"
    assert not projects._journal(pid).exists()
    assert projects.snapshot(pid).eventCursor == 1

    session2 = str(uuid4())
    projects.open_canvas(pid, session2, allow_preview=False)
    intent_entered = threading.Event()
    allow_intent_finish = threading.Event()
    orig_write_intent = projects._write_intent

    def paused_write_intent(intent):
        orig_write_intent(intent)
        intent_entered.set()
        assert allow_intent_finish.wait(timeout=5)

    monkeypatch.setattr(projects, "_write_intent", paused_write_intent)
    order: list[str] = []
    errors: list[Exception] = []

    def run_committed_save():
        try:
            receipt = projects.execute(_create_text_node_command(pid, "Before Close"), session=session2)
            assert receipt.status == "applied"
            order.append("save_applied")
        except Exception as exc:
            errors.append(exc)

    save_thread = threading.Thread(target=run_committed_save)
    save_thread.start()
    assert intent_entered.wait(timeout=5)

    close_done = threading.Event()

    def run_close():
        try:
            projects.local.release(session2)
            order.append("close_done")
        except Exception as exc:
            errors.append(exc)
        finally:
            close_done.set()

    close_thread = threading.Thread(target=run_close)
    close_thread.start()
    assert not close_done.wait(timeout=0.15)
    assert projects._journal(pid).exists()

    allow_intent_finish.set()
    save_thread.join(timeout=5)
    close_thread.join(timeout=5)

    assert not errors
    assert projects.snapshot(pid).eventCursor == 2


def check_close_and_tool_ledger_writes_serialize_under_l5_lease_check(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    pid = _create_project(projects, "Close vs Tool Ledger").projectId
    session = str(uuid4())
    projects.open_canvas(pid, session, allow_preview=False)
    project_path, _ = projects._published_manifest(pid)

    tasks = ToolTasks(projects.local, configs=None, assets=None, projects=projects, availability=object())
    cancel_task_id = str(uuid4())
    tasks._write(project_path, {
        "schemaVersion": 1,
        "id": cancel_task_id,
        "projectId": str(pid),
        "tool": "upscale",
        "status": "running",
        "cancelRequested": False,
        "modelCalls": [],
        "placement": "pending",
        "revision": 1,
        "createdAt": "2026-12-14T00:00:00Z",
    })

    orig_get = tasks.get

    def get_then_close(*args, **kwargs):
        result = orig_get(*args, **kwargs)
        projects.local.release(session)
        return result

    monkeypatch.setattr(tasks, "get", get_then_close)
    with pytest.raises(ProjectError) as cancel_err:
        tasks._request_cancel(str(pid), cancel_task_id, session)
    assert cancel_err.value.code == "session_expired"
    monkeypatch.setattr(tasks, "get", orig_get)
    assert tasks.get(str(pid), cancel_task_id)["cancelRequested"] is False

    session2 = str(uuid4())
    projects.open_canvas(pid, session2, allow_preview=False)
    place_task_id = str(uuid4())
    tasks._write(project_path, {
        "schemaVersion": 1,
        "id": place_task_id,
        "projectId": str(pid),
        "tool": "upscale",
        "status": "succeeded",
        "outputs": [],
        "cancelRequested": False,
        "modelCalls": [],
        "placement": "pending",
        "revision": 1,
        "createdAt": "2026-12-14T00:00:00Z",
    })

    def get_then_close_2(*args, **kwargs):
        result = orig_get(*args, **kwargs)
        projects.local.release(session2)
        return result

    monkeypatch.setattr(tasks, "get", get_then_close_2)
    with pytest.raises(ProjectError) as place_err:
        tasks.placement(str(pid), place_task_id, "unplaced", session2)
    assert place_err.value.code == "session_expired"
    monkeypatch.setattr(tasks, "get", orig_get)
    assert tasks.get(str(pid), place_task_id)["placement"] == "pending"

    session3 = str(uuid4())
    projects.open_canvas(pid, session3, allow_preview=False)
    placed_task_id = str(uuid4())
    tasks._write(project_path, {
        "schemaVersion": 1,
        "id": placed_task_id,
        "projectId": str(pid),
        "tool": "upscale",
        "status": "succeeded",
        "outputs": [],
        "cancelRequested": False,
        "modelCalls": [],
        "placement": "pending",
        "revision": 1,
        "createdAt": "2026-12-14T00:00:00Z",
    })

    def publish_then_close(service, task, sess, policy, *, operation_id=None):
        receipt = projects.execute(_create_text_node_command(pid, "Published Output"), session=sess)
        assert receipt.status == "applied"
        projects.local.release(sess)
        return "placed"

    monkeypatch.setattr(tool_drafts, "publish_outputs", publish_then_close)
    settled = tasks.placement(str(pid), placed_task_id, "placed", session3)
    assert settled["placement"] == "placed"
    assert tasks.get(str(pid), placed_task_id)["placement"] == "placed"
    assert len(projects.snapshot(pid).canvasItems) == 1


def test_api_ordinary_commit_succeeds_while_catalog_lock_held(tmp_path):
    local = LocalProjects(tmp_path)
    local.lock = FileLock(local.lock.lock_file, timeout=0.05)
    app = create_app(local)
    with TestClient(app, headers={"X-OpenDirector-Request": "1"}) as client:
        pid = str(uuid4())
        created = client.post(
            f"/api/creation/projects/{pid}/commands",
            json={
                "type": "project.create",
                "projectId": pid,
                "commandId": str(uuid4()),
                "payload": {"name": "API Lock Split"},
            },
        )
        assert created.status_code == 200, created.text

        session = str(uuid4())
        opened = client.post(
            f"/api/creation/projects/{pid}/open",
            headers={"X-OpenDirector-Session": session},
        )
        assert opened.status_code == 200, opened.text

        external = FileLock(local.lock.lock_file, timeout=1, thread_local=False)
        external.acquire()
        try:
            cmd_resp = client.post(
                f"/api/creation/projects/{pid}/commands",
                headers={"X-OpenDirector-Session": session},
                json={
                    "type": "canvas.show",
                    "projectId": pid,
                    "commandId": str(uuid4()),
                    "payload": {
                        "item": {
                            "id": str(uuid4()),
                            "projectId": pid,
                            "kind": "text",
                            "title": "Under L4",
                            "binding": {"role": "empty"},
                        },
                    },
                },
            )
            assert cmd_resp.status_code == 200, cmd_resp.text
            assert cmd_resp.json()["status"] == "applied"

            other_pid = str(uuid4())
            blocked_create = client.post(
                f"/api/creation/projects/{other_pid}/commands",
                json={
                    "type": "project.create",
                    "projectId": other_pid,
                    "commandId": str(uuid4()),
                    "payload": {"name": "Blocked Under L4"},
                },
            )
            assert blocked_create.status_code == 409, blocked_create.text
            assert blocked_create.json()["code"] == "storage_busy"
        finally:
            external.release()


# Sqlite write coordinator

def _api_headers(session: str, language: str = "en-US") -> dict[str, str]:
    return {
        "X-OpenDirector-Request": "1",
        "X-OpenDirector-Session": session,
        "Accept-Language": language,
    }


def _create_and_open_project(client: TestClient, session: str) -> str:
    pid = str(uuid4())
    created = client.post(
        f"/api/creation/projects/{pid}/commands",
        headers=_api_headers(session),
        json={
            "type": "project.create",
            "projectId": pid,
            "commandId": str(uuid4()),
            "payload": {"name": f"Coord-{pid[:8]}"},
        },
    )
    assert created.status_code == 200, created.text
    opened = client.post(
        f"/api/creation/projects/{pid}/open",
        headers=_api_headers(session),
    )
    assert opened.status_code == 200, opened.text
    return pid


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
        with store.lease_db_write() as inner_db:
            assert inner_db is outer_db
            inner_db.execute(
                "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                (inner_ok_sid, pid, 9_999_999_999.0, ""),
            )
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


def test_coordinator_lock_wait_is_bounded_by_timeout(tmp_path):
    store = LocalProjects(tmp_path)
    entered = threading.Event()
    release = threading.Event()

    def holder():
        with store.lease_db_write():
            entered.set()
            release.wait(timeout=5.0)

    thread = threading.Thread(target=holder, daemon=True)
    thread.start()
    assert entered.wait(timeout=2.0)
    try:
        t0 = time.monotonic()
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            with store.lease_db_write(timeout=0.3):
                pass
        assert time.monotonic() - t0 < 1.5
    finally:
        release.set()
        thread.join(timeout=2.0)


def test_lease_db_read_enforces_query_only(tmp_path):
    store = LocalProjects(tmp_path)
    with store.lease_db_read() as db:
        with pytest.raises(sqlite3.OperationalError):
            db.execute(
                "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
                (str(uuid4()), str(uuid4()), 9_999_999_999.0, ""),
            )


def test_lease_db_read_waits_for_short_exclusive_lock_within_budget(tmp_path):
    store = LocalProjects(tmp_path)
    session_id = str(uuid4())
    with store.lease_db_write() as db:
        db.execute(
            "INSERT INTO sessions(id, project_id, expires, path) VALUES (?, ?, ?, ?)",
            (session_id, str(uuid4()), 9_999_999_999.0, "project"),
        )

    locked = threading.Event()
    query_ready = threading.Event()
    holder_errors: list[Exception] = []

    def hold_exclusive_lock():
        blocker = sqlite3.connect(store.database, isolation_level=None)
        try:
            blocker.execute("BEGIN EXCLUSIVE")
            locked.set()
            if not query_ready.wait(timeout=5.0):
                raise TimeoutError("reader did not start its query")
            time.sleep(0.35)
            blocker.execute("ROLLBACK")
        except Exception as exc:
            holder_errors.append(exc)
        finally:
            blocker.close()

    holder = threading.Thread(target=hold_exclusive_lock)
    holder.start()
    assert locked.wait(timeout=5.0)
    try:
        with store.lease_db_read() as db:
            query_ready.set()
            row = db.execute("SELECT path, kind FROM sessions WHERE id=?", (session_id,)).fetchone()
    finally:
        holder.join(timeout=5.0)

    assert not holder.is_alive()
    assert holder_errors == []
    assert row is not None
    assert row["path"] == "project"
    assert row["kind"] == "browser"


def test_lease_db_read_honors_short_timeout_under_persistent_exclusive_lock(tmp_path):
    store = LocalProjects(tmp_path)
    blocker = sqlite3.connect(store.database, isolation_level=None)
    blocker.execute("BEGIN EXCLUSIVE")
    try:
        started = time.monotonic()
        with pytest.raises(sqlite3.OperationalError, match="locked"):
            with store.lease_db_read(timeout=0.2) as db:
                db.execute("SELECT path, kind FROM sessions WHERE id=?", (str(uuid4()),)).fetchone()
        elapsed = time.monotonic() - started
    finally:
        blocker.execute("ROLLBACK")
        blocker.close()

    assert elapsed >= 0.15
    assert elapsed < 1.5


def test_is_transient_sqlite_error_classification():
    assert is_transient_sqlite_error(sqlite3.OperationalError("database is locked")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("database table is busy")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("disk I/O error")) is True
    assert is_transient_sqlite_error(sqlite3.OperationalError("no such table: foo")) is False
    assert is_transient_sqlite_error(sqlite3.IntegrityError("UNIQUE constraint failed")) is False


def test_real_edit_session_get_succeeds_during_external_write_reservation(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_real_edit_session_get_succeeds_during_external_write_reservation(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_real_session_release_returns_bilingual_409_under_lock_and_releases_on_retry(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_fastapi_sqlite_fatal_error_returns_bilingual_503(tmp_path)


def check_real_edit_session_get_succeeds_during_external_write_reservation(tmp_path):
    store = LocalProjects(tmp_path)
    app = create_app(store=store)
    session = str(uuid4())

    with TestClient(app, raise_server_exceptions=False) as client:
        pid = _create_and_open_project(client, session)
        blocker = sqlite3.connect(store.database, isolation_level=None)
        blocker.execute("BEGIN IMMEDIATE")
        try:
            response = client.get(
                f"/api/creation/projects/{pid}/edit-session",
                headers=_api_headers(session, "en-US"),
            )
            assert response.status_code == 200
            assert response.json()["mode"] == "edit"
        finally:
            blocker.execute("ROLLBACK")
            blocker.close()


def check_real_session_release_returns_bilingual_409_under_lock_and_releases_on_retry(tmp_path):
    store = LocalProjects(tmp_path)
    app = create_app(store=store)
    session = str(uuid4())

    with TestClient(app, raise_server_exceptions=False) as client:
        _create_and_open_project(client, session)
        blocker = sqlite3.connect(store.database, isolation_level=None)
        blocker.execute("BEGIN EXCLUSIVE")
        try:
            t0 = time.monotonic()
            r_en = client.delete(
                f"/api/creation/sessions/{session}",
                headers=_api_headers(session, "en-US"),
            )
            elapsed_en = time.monotonic() - t0
            assert elapsed_en < 4.0
            assert r_en.status_code == 409
            assert r_en.headers.get("retry-after") == "1"
            assert r_en.json() == {
                "detail": "Project storage is busy. Try again shortly.",
                "code": "storage_busy",
            }

            r_zh = client.delete(
                f"/api/creation/sessions/{session}",
                headers=_api_headers(session, "zh-CN"),
            )
            assert r_zh.status_code == 409
            assert r_zh.json() == {
                "detail": "项目存储正忙，请稍后重试。",
                "code": "storage_busy",
            }
        finally:
            blocker.execute("ROLLBACK")
            blocker.close()

        with store.lease_db_read() as db:
            still_held = db.execute("SELECT id FROM sessions WHERE id=?", (session,)).fetchone()
        assert still_held is not None

        retried = client.delete(
            f"/api/creation/sessions/{session}",
            headers=_api_headers(session, "en-US"),
        )
        assert retried.status_code == 200
        assert retried.json() == {"ok": True}

        with store.lease_db_read() as db:
            after_retry = db.execute("SELECT id FROM sessions WHERE id=?", (session,)).fetchone()
        assert after_retry is None


def check_fastapi_sqlite_fatal_error_returns_bilingual_503(tmp_path):
    store = LocalProjects(tmp_path)
    app = create_app(store=store)

    @app.get("/_test_sqlite_fatal")
    def _fatal():
        raise sqlite3.DatabaseError("database disk image is malformed")

    with TestClient(app, raise_server_exceptions=False) as client:
        r_en = client.get("/_test_sqlite_fatal", headers={"Accept-Language": "en-US"})
        assert r_en.status_code == 503
        assert r_en.json()["code"] == "catalog_storage_error"
        assert "catalog database" in r_en.json()["detail"].lower()
        assert "restore the file" not in r_en.json()["detail"].lower()

        r_zh = client.get("/_test_sqlite_fatal", headers={"Accept-Language": "zh-CN"})
        assert r_zh.status_code == 503
        assert r_zh.json()["code"] == "catalog_storage_error"
        assert "项目目录数据库操作失败" in r_zh.json()["detail"]
