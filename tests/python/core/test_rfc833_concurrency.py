"""Unit tests for RFC #833 concurrency, event hub, RWLock barrier, and upload-lock checks."""
from __future__ import annotations

import asyncio
from uuid import uuid4

import pytest
from filelock import FileLock

from opendirector.agent.gateway import _AsyncRWLock
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.execution_scheduler import ExecutionScheduler
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.event_hub import ProjectEventHub, probe_db_data_version


def test_closed_detects_active_upload_file_lock(tmp_path):
    store = LocalProjects(tmp_path)
    projects = CreationProjects(store)
    pid = uuid4()
    projects.execute(parse_command({
        "commandId": uuid4(),
        "projectId": pid,
        "type": "project.create",
        "payload": {"name": "UploadLockTest"},
    }))
    snap = projects.snapshot(pid)
    lock_path = store.state_dir / f"creation-upload-{pid}-abc.lock"
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    fl = FileLock(lock_path, timeout=0, thread_local=False)
    fl.acquire()
    try:
        with store.transaction() as db:
            with pytest.raises(ProjectError, match="上传任务"):
                projects._closed(db, pid, snap)
    finally:
        fl.release()
    with store.transaction() as db:
        projects._closed(db, pid, snap)


def test_probe_db_data_version_detects_sqlite_mutation(tmp_path):
    store = LocalProjects(tmp_path)
    pid = str(uuid4())
    before = probe_db_data_version(store)
    with store.transaction() as db:
        store.acquire_edit_lease(db, {"id": pid, "path": ""}, str(uuid4()), kind="cli")
    after = probe_db_data_version(store)
    assert after is not None
    assert after != before


@pytest.mark.anyio
async def test_event_hub_coalesces_dirty_flags():
    hub = ProjectEventHub()
    pid = uuid4()
    sub = hub.subscribe(pid, session_id="sess-1")
    hub.publish_commit(pid)
    hub.publish_commit(pid)
    hub.publish_edit_session(pid)
    hub.publish_job_phase(pid, "job-1", "running")
    hub.publish_job_phase(pid, "job-1", "complete")
    hub.publish_assistant_runs(pid, {"runs": [{"id": "turn-1"}]})
    commit, edit, runs, phases, deleted = hub.drain(sub)
    assert commit is True
    assert edit is True
    assert runs == {"runs": [{"id": "turn-1"}]}
    assert phases == {"job-1": "complete"}
    assert deleted is False
    hub.unsubscribe(sub)


@pytest.mark.anyio
async def test_async_rwlock_excludes_barrier_against_readers():
    rw = _AsyncRWLock()
    events: list[str] = []
    reader_entered = asyncio.Event()
    release_reader = asyncio.Event()

    async def reader():
        async with rw.read_lock():
            events.append("r_in")
            reader_entered.set()
            await release_reader.wait()
            events.append("r_out")

    async def writer():
        await reader_entered.wait()
        async with rw.write_lock():
            events.append("w_in")
            await asyncio.sleep(0.01)
            events.append("w_out")

    r_task = asyncio.create_task(reader())
    w_task = asyncio.create_task(writer())
    await reader_entered.wait()
    await asyncio.sleep(0.01)
    assert events == ["r_in"]
    release_reader.set()
    await asyncio.gather(r_task, w_task)
    assert events == ["r_in", "r_out", "w_in", "w_out"]


@pytest.mark.anyio
async def test_execution_scheduler_gpu_slot_and_aimd_backoff():
    sched = ExecutionScheduler()
    sched.record_rate_limit("provider-a")
    assert sched._bucket("provider-a").limit >= 1
    order: list[str] = []

    async def gpu_job(name: str):
        async with sched.gpu_slot("local-gpu"):
            order.append(f"{name}_start")
            await asyncio.sleep(0.01)
            order.append(f"{name}_end")

    await asyncio.gather(gpu_job("a"), gpu_job("b"))
    assert order in (
        ["a_start", "a_end", "b_start", "b_end"],
        ["b_start", "b_end", "a_start", "a_end"],
    )
