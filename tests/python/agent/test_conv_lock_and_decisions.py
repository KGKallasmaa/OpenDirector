"""Concurrency and lock-hierarchy tests for P1-06 (L3 _conv_lock, DecisionStore, public_state)."""
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
import json
import threading
from uuid import uuid4, uuid5

import pytest

from opendirector.agent.decisions import AskUserInput, DecisionStore, UpdatePlanInput
from opendirector.application.creation.creation_history import CreationHistory
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.agent import Conversations, Draft

pytestmark = pytest.mark.cpu

SAMPLE_QUESTION = {
    'id': 'duration',
    'question': 'Target video duration?',
    'options': [
        {'id': '8s', 'label': '8s (recommended)', 'impact': 'standard'},
        {'id': '5s', 'label': '5s', 'impact': 'fast'},
    ],
}


@pytest.fixture
def project_env(tmp_path):
    projects = CreationProjects(LocalProjects(tmp_path))
    pid, session = uuid4(), str(uuid4())
    receipt = projects.execute(parse_command({
        'type': 'project.create',
        'commandId': uuid4(),
        'projectId': pid,
        'payload': {'name': 'ConvLock'},
    }))
    assert receipt.status == 'applied'
    projects.open(pid, session)
    return projects, pid, session


def _write_text_asset(projects: CreationProjects, pid, session: str, name: str):
    receipt = projects.execute(parse_command({
        'type': 'asset.writeText',
        'commandId': uuid4(),
        'projectId': pid,
        'payload': {'name': name, 'text': 'Original brief'},
    }), session=session)
    assert receipt.status == 'applied'
    return projects.snapshot(pid).assets[-1]


def _delete_asset(projects: CreationProjects, pid, session: str, asset):
    preview = CreationHistory(projects).delete_preview(pid, [asset.id], clear_history=False)
    receipt = projects.execute(parse_command({
        'type': 'asset.delete',
        'commandId': uuid4(),
        'projectId': pid,
        'payload': {'assetIds': [asset.id], 'clearHistory': False},
        'expectedVersions': [{'objectType': 'asset', 'id': asset.id, 'revision': asset.revision}],
        'expectedPreview': preview['fingerprint'],
    }), session=session)
    assert receipt.status == 'applied'


def test_conversations_and_decision_store_bypass_catalog_lock(project_env):
    """L3 _conv_lock operations and DecisionStore must not contend on global catalog.lock (L4)."""
    projects, pid, session = project_env
    conversations = Conversations(projects)
    store = DecisionStore(projects)
    cid = uuid5(pid, 'assistant')
    turn_id = uuid4()

    with projects.local.transaction():
        # Hold global L4 catalog.lock across all conversation & decision operations.
        drafted = conversations.update(pid, session, draft=Draft(draft='No catalog lock'))
        assert drafted['draft'] == 'No catalog lock'

        listed = conversations.list(pid)
        assert listed['activeId'] == str(cid)

        renamed = conversations.rename(pid, cid, 'Renamed under L4', session)
        assert renamed['title'] == 'Renamed under L4'

        queued = conversations.queue(pid, session, {'id': str(turn_id), 'role': 'user', 'text': 'Queued msg'})
        assert queued['status'] == 'queued'

        dispatched = conversations.dispatch(pid, session)
        assert dispatched is not None and dispatched['message']['id'] == str(turn_id)

        assert conversations.conversation_of(pid, turn_id) == str(cid)
        assert len(conversations.trace(pid, cid)['turns']) == 1

        task = store.begin_task(pid, cid, turn_id, mode='ask', runtime='default', referenced_asset_ids=[])
        assert store.get_task(pid, turn_id)['taskId'] == task['taskId']
        assert store.task_for_turn(pid, turn_id)['taskId'] == task['taskId']

        updated = store.save_plan(pid, turn_id, UpdatePlanInput(summary='Plan under L4'))
        assert updated['plan']['summary'] == 'Plan under L4'
        assert store.public_state(pid, cid)['tasks'][0]['taskId'] == task['taskId']


def test_narrowed_decision_1_allows_draft_under_l2_and_serializes_snapshot_reads(project_env):
    """Ordinary draft/list run on L3 alone while revisionOf/finish_turn_id acquire L2 -> L3."""
    projects, pid, session = project_env
    conversations = Conversations(projects)

    # Seed an initial streaming turn for finish_turn_id, then stop it to test revisionOf.
    first_turn = uuid4()
    conversations.update(pid, session, begin={'id': str(first_turn), 'role': 'user', 'text': 'First'})
    first_reply = str(uuid5(first_turn, 'assistant'))

    l2_held = threading.Event()
    release_l2 = threading.Event()

    def hold_l2():
        with projects._publication_lock(pid):
            l2_held.set()
            assert release_l2.wait(10)

    with ThreadPoolExecutor(max_workers=2) as pool:
        holder = pool.submit(hold_l2)
        try:
            assert l2_held.wait(5)

            # Ordinary draft & list only need L3, so they succeed immediately while L2 is held.
            saved = conversations.update(pid, session, draft=Draft(draft='Concurrent L3 draft'))
            assert saved['draft'] == 'Concurrent L3 draft'
            assert conversations.list(pid)['activeId'] == saved['conversationId']

            # finish with finish_turn_id needs a consistent snapshot -> must wait on L2.
            finish_future = pool.submit(
                conversations.update,
                pid,
                session,
                finish={'id': first_reply, 'role': 'assistant', 'text': 'Stopped', 'status': 'stopped'},
                finish_turn_id=first_turn,
            )
            assert not finish_future.done()
        finally:
            release_l2.set()

        holder.result(timeout=5)
        finish_result = finish_future.result(timeout=5)
        assert any(m['id'] == first_reply and m['status'] == 'stopped' for m in finish_result['messages'])

    # Now hold L2 again and verify revisionOf also waits on L2 before reading snapshot.jobs.
    l2_held.clear()
    release_l2.clear()
    with ThreadPoolExecutor(max_workers=2) as pool:
        holder = pool.submit(hold_l2)
        try:
            assert l2_held.wait(5)
            rev_turn = uuid4()
            rev_future = pool.submit(
                conversations.update,
                pid,
                session,
                begin={'id': str(rev_turn), 'role': 'user', 'text': 'Revise', 'revisionOf': str(first_turn)},
            )
            assert not rev_future.done()
        finally:
            release_l2.set()

        holder.result(timeout=5)
        rev_result = rev_future.result(timeout=5)
        assert any(m['id'] == str(rev_turn) for m in rev_result['messages'])


def test_l3_never_inverts_into_l2_even_on_missing_project(project_env, monkeypatch):
    """Calling L3 entrypoints must never acquire L2 _publication_lock while holding L3 _conv_lock."""
    projects, pid, _ = project_env
    conversations = Conversations(projects)
    store = DecisionStore(projects)

    holding_l3 = threading.local()
    orig_conv_lock = projects._conv_lock
    orig_pub_lock = projects._publication_lock

    @contextmanager
    def tracked_conv_lock(project_id):
        with orig_conv_lock(project_id):
            holding_l3.active = True
            try:
                yield
            finally:
                holding_l3.active = False

    class TrackedPubLock:
        def __init__(self, inner):
            self._inner = inner
            self.timeout = inner.timeout

        def _assert_not_under_l3(self):
            assert not getattr(holding_l3, 'active', False), 'AB-BA lock inversion: L2 acquired while holding L3!'

        def __enter__(self):
            self._assert_not_under_l3()
            return self._inner.__enter__()

        def __exit__(self, *exc):
            return self._inner.__exit__(*exc)

        @contextmanager
        def acquire(self, *args, **kwargs):
            self._assert_not_under_l3()
            with self._inner.acquire(*args, **kwargs):
                yield

    monkeypatch.setattr(projects, '_conv_lock', tracked_conv_lock)
    monkeypatch.setattr(projects, '_publication_lock', lambda project_id: TrackedPubLock(orig_pub_lock(project_id)))

    missing = uuid4()
    with pytest.raises(ProjectError) as exc:
        conversations.list(missing)
    assert exc.value.status == 404

    with pytest.raises(ProjectError) as exc:
        store.get_task(missing, uuid4())
    assert exc.value.status == 404

    assert store.task_for_turn(missing, uuid4()) is None

    with pytest.raises(ProjectError) as exc:
        store.public_state(missing, uuid4())
    assert exc.value.status == 404

    # Normal existing project paths also obey L2 -> L3 strictly.
    assert conversations.list(pid)['activeId'] == str(uuid5(pid, 'assistant'))
    assert store.public_state(pid, uuid5(pid, 'assistant')) == {'tasks': [], 'decisions': []}


def test_public_state_reevaluates_under_l2_l3_without_clobbering_concurrent_write(project_env, monkeypatch):
    """public_state() must re-read & re-evaluate under L2->L3 so a concurrent writer is never clobbered."""
    projects, pid, session = project_env
    store = DecisionStore(projects)
    cid = uuid5(pid, 'assistant')
    tid = uuid4()

    asset = _write_text_asset(projects, pid, session, 'brief.txt')
    store.begin_task(pid, cid, tid, mode='ask', runtime='default', referenced_asset_ids=[str(asset.id)])
    recorded = store.record_question(pid, tid, 'call-1', AskUserInput(questions=[SAMPLE_QUESTION]))
    assert recorded['decision']['status'] == 'waiting_input'

    # Deleting the referenced asset makes the pending decision stale so public_state() wants to persist invalidation.
    _delete_asset(projects, pid, session, asset)

    # Inject a concurrent DecisionStore write right between public_state()'s L3 fast read and its L2->L3 persist phase.
    concurrent_tid = uuid4()
    injected = False
    orig_pub_lock = projects._publication_lock

    def inject_concurrent_write(project_id):
        nonlocal injected
        if not injected:
            injected = True
            # Another task is created concurrently in decisions.json before public_state() acquires L2->L3.
            store.begin_task(pid, cid, concurrent_tid, mode='auto', runtime='default', referenced_asset_ids=[])
        return orig_pub_lock(project_id)

    monkeypatch.setattr(projects, '_publication_lock', inject_concurrent_write)

    state = store.public_state(pid, cid)
    assert injected is True

    # Both the invalidated original task AND the concurrently added task must survive on disk and in the returned state!
    returned_task_ids = {t['taskId'] for t in state['tasks']}
    assert str(tid) in returned_task_ids
    assert str(concurrent_tid) in returned_task_ids
    assert state['decisions'][0]['status'] == 'invalidated'

    with store._open_store(pid) as (_, directory, _, _):
        persisted = json.loads(store._file(directory).read_text())
    assert str(tid) in persisted['tasks']
    assert str(concurrent_tid) in persisted['tasks']
    assert persisted['decisions'][recorded['decision']['requestId']]['status'] == 'invalidated'
