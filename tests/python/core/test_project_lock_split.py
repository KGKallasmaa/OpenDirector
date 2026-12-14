"""Concurrency and lock-order tests for RFC #833 P1-04 and P1-05."""
from __future__ import annotations

from contextlib import contextmanager
from pathlib import Path
import threading
from uuid import uuid4

from fastapi.testclient import TestClient
from filelock import FileLock
import pytest

from opendirector.application.creation.creation_history import CreationHistory
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.main import create_app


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


def test_ordinary_commit_skips_catalog_lock_and_runs_concurrently_across_projects(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)
    p1 = _create_project(projects, "Alpha").projectId
    p2 = _create_project(projects, "Beta").projectId
    s1, s2 = str(uuid4()), str(uuid4())
    projects.open_canvas(p1, s1, allow_preview=False)
    projects.open_canvas(p2, s2, allow_preview=False)

    events = _track_lock_order(monkeypatch, projects)
    projects.local.lock.timeout = 0.05

    # Hold catalog.lock externally (L4); ordinary commits on both projects must succeed without L4.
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

    # Prove two different projects can execute ordinary commits concurrently (not serialized on a global lock).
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
        except Exception as exc:  # pragma: no cover
            errors.append(exc)

    t1 = threading.Thread(target=worker, args=(p1, s1, "p1"))
    t2 = threading.Thread(target=worker, args=(p2, s2, "p2"))
    t1.start()
    t2.start()
    t1.join(timeout=10)
    t2.join(timeout=10)

    assert not errors
    assert results == {"p1": "applied", "p2": "applied"}


def test_single_project_recovery_skips_catalog_lock_for_ordinary_journal(tmp_path, monkeypatch):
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


def test_directory_changing_recovery_acquires_catalog_lock_under_publication_lock(tmp_path, monkeypatch):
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
    # L2 must be acquired before L4 during directory-changing recovery.
    assert events.index("L2") < events.index("L4")


def test_lock_order_invariants_for_create_rename_trash_and_cleanup(tmp_path, monkeypatch):
    projects = _make_projects(tmp_path)

    # 1. project.create -> L2 -> L4
    events = _track_lock_order(monkeypatch, projects)
    created = _create_project(projects, "Order Check")
    pid = created.projectId
    assert events == ["L2", "L4"]

    # 2. project.rename -> L1 -> L2 -> L3 -> L4
    events.clear()
    rename_cmd = parse_command({
        "type": "project.rename",
        "projectId": str(pid),
        "commandId": str(uuid4()),
        "expectedVersions": [{"objectType": "project", "id": str(pid), "revision": 1}],
        "payload": {"name": "Order Check Renamed"},
    })
    assert projects.execute(rename_cmd).status == "applied"
    assert events[:4] == ["L1", "L2", "L3", "L4"]

    # 3. project.trash -> L1 -> L2 -> L3 -> L4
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

    # 4. cleanup_unreadable -> L1 -> L2 -> L3 -> L4 for a corrupt project with a known ID
    corrupt_pid = _create_project(projects, "Corrupt Me").projectId
    corrupt_path, _ = projects._published_manifest(corrupt_pid)
    # Break head commit file so catalog marks it unreadable while preserving project.json id.
    for commit_file in (corrupt_path / "commits").glob("*.json"):
        commit_file.write_text("{corrupt", encoding="utf-8")

    events.clear()
    result = projects.cleanup_unreadable()
    assert result["removed"] == ["Corrupt Me"]
    # Initial catalog scan uses L4; then per-candidate cleanup acquires L1 -> L2 -> L3 -> L4.
    assert ["L1", "L2", "L3", "L4"] == events[1:5]


def test_asset_delete_acquires_tool_lock_before_publication_lock_without_catalog_lock(tmp_path, monkeypatch):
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


def test_api_ordinary_commit_succeeds_while_catalog_lock_held(tmp_path):
    local = LocalProjects(tmp_path)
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

        local.lock.timeout = 0.05
        external = FileLock(local.lock.lock_file, timeout=1, thread_local=False)
        external.acquire()
        try:
            # Ordinary canvas commit runs on L2 and must succeed while L4 catalog.lock is held.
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

            # Catalog-level create still contends on L4 catalog.lock -> 409 storage_busy.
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
