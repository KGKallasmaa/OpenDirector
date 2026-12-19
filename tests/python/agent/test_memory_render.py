from hashlib import sha256
import importlib.util
import json
from pathlib import Path
from uuid import UUID, uuid4

import pytest

from opendirector.agent import memory as agent_memory
from opendirector.agent.budget import estimate_context, fit_context
from opendirector.agent.memory import (
    ENVELOPE_HARD_BYTES, ENVELOPE_SOFT_BYTES, MEMORY_SEPARATOR, fold, memory_version,
    prepare_memory_context, render_envelope,
)
from opendirector.domain.memory import MemoryEvidence, MemoryRecord, MemoryScope
from opendirector.infrastructure.memory_store import MemoryStore


pytestmark = pytest.mark.cpu

PROJECT = UUID('11111111-1111-1111-1111-111111111111')
FINGERPRINT = 'sha256:' + 'a' * 64


def record(seq, kind='fact', status='active', text='note', subject=None, updated='2026-01-01T00:00:00Z'):
    return MemoryRecord(
        seq=seq,
        id=uuid4(),
        projectId=PROJECT,
        kind=kind,
        status=status,
        scope=MemoryScope(),
        subject=subject or f'subject-{seq}',
        text=text,
        summary=text if len(text) <= 1000 else text[:1000],
        evidence=(MemoryEvidence(
            turnId=uuid4(),
            conversationId=uuid4(),
            configFingerprint=FINGERPRINT,
            source='remember',
        ),),
        confidence=0.5,
        source='test',
        createdAt='2026-01-01T00:00:00Z',
        updatedAt=updated,
    )


def test_render_envelope_orders_sections_and_excludes_inactive_records():
    records = [
        record(1, kind='fact', text='observation', updated='2026-01-01T00:03:00Z'),
        record(2, kind='decision', text='decision text'),
        record(3, kind='preference', text='prefer image model'),
        record(4, kind='constraint', text='must be 16:9'),
        record(5, kind='correction', text='correction note'),
        record(6, kind='fact', status='candidate', text='candidate should not render'),
        record(7, kind='fact', status='tombstone', text='tombstone should not render'),
        record(8, kind='fact', status='suppressed', text='suppressed should not render'),
        record(9, kind='fact', status='superseded', text='superseded should not render'),
    ]
    references = [{'asset': {'id': 'a1', 'name': 'shot.png'}, 'role': 'output', 'note': None}]
    rendered = render_envelope(records, references)
    assert rendered.text.startswith(f'<memory version="{memory_version(fold(records))}">')
    assert rendered.text.endswith('</memory>')
    assert rendered.sections == ('rules', 'references', 'observations', 'decisions')
    body = rendered.text.splitlines()
    assert body[1] == '[rules]'
    rule_lines = [line for line in body if line.startswith('- [')]
    assert rule_lines[0].startswith('- [preference]') or rule_lines[0].startswith('- [constraint]')
    assert all('candidate' not in part for part in rule_lines)
    assert any('"id":"a1"' in line and '"name":"shot.png"' in line for line in body)
    assert any('observation' in line for line in body)
    assert any('decision text' in line for line in body)
    assert render_envelope(records, references) == rendered


def test_render_envelope_places_correction_in_observations_section():
    records = [
        record(1, kind='preference', text='prefer image model'),
        record(2, kind='correction', text='correction note'),
        record(3, kind='fact', text='observation'),
        record(4, kind='decision', text='decision text'),
    ]
    rendered = render_envelope(records)
    assert rendered.sections == ('rules', 'observations', 'decisions')
    lines = rendered.text.splitlines()
    correction = lines.index('- [correction] correction note')
    observations = lines.index('[observations]')
    decisions = lines.index('[decisions]')
    assert observations < correction < decisions
    assert lines.index('[rules]') < correction


def test_render_envelope_soft_and_hard_byte_bounds():
    many = [
        record(index, kind='constraint', text=f'rule {index} ' + 'x' * 80,
               updated=f'2026-01-01T00:00:{index:02d}Z')
        for index in range(1, 60)
    ]
    rendered = render_envelope(many)
    assert rendered.bytes == len(rendered.text.encode('utf-8'))
    assert rendered.bytes <= ENVELOPE_SOFT_BYTES
    assert rendered.dropped > 0
    assert '- [constraint] rule 1 ' in rendered.text
    assert 'rule 59 ' not in rendered.text
    single_large = [record(1, kind='decision', text='y' * 3000)]
    large_rendered = render_envelope(single_large)
    assert ENVELOPE_SOFT_BYTES < large_rendered.bytes <= ENVELOPE_HARD_BYTES
    assert large_rendered.dropped == 0
    too_large = [record(1, kind='decision', text='z' * 4000)]
    empty = render_envelope(too_large)
    assert empty.text == '' and empty.sections == () and empty.dropped == 1
    assert empty.bytes == 0


def test_memory_version_is_stable_and_ignores_inactive_records():
    active = record(1, kind='fact', text='stable')
    candidate = record(2, kind='fact', status='candidate', text='candidate')
    first = memory_version(fold([active, candidate]))
    second = memory_version(fold([candidate, active]))
    assert first == second and first.startswith('sha256:')
    changed = memory_version(fold([record(1, kind='fact', text='changed')]))
    assert changed != memory_version(fold([active]))
    assert memory_version(fold([candidate])) == memory_version(fold([]))


def test_memory_version_matches_canonical_json_hash():
    item = MemoryRecord(
        seq=2,
        id=UUID('00000000-0000-0000-0000-000000000001'),
        projectId=PROJECT,
        kind='fact',
        status='active',
        scope=MemoryScope(),
        subject='a\u2028b',
        text='中文 "q" \\next',
        summary='summary',
        evidence=(MemoryEvidence(
            turnId=UUID('22222222-2222-2222-2222-222222222222'),
            conversationId=UUID('33333333-3333-3333-3333-333333333333'),
            configFingerprint=FINGERPRINT,
            source='remember',
        ),),
        confidence=0.5,
        source='test',
        createdAt='2026-01-01T00:00:00Z',
        updatedAt='2026-01-01T00:00:00Z',
    )
    payload = {
        'renderer': 'opendirector:memory-render:v1',
        'records': [{
            'id': '00000000-0000-0000-0000-000000000001',
            'seq': 2,
            'kind': 'fact',
            'subject': 'a\u2028b',
            'text': '中文 "q" \\next',
            'evidenceFingerprints': [[FINGERPRINT, None]],
        }],
    }
    expected = 'sha256:' + sha256(json.dumps(
        payload, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
    ).encode('utf-8')).hexdigest()
    index = fold([item])
    assert memory_version(index) == expected
    assert memory_version(index) == expected
    assert memory_version([item]) == expected


def test_prepare_memory_context_shadow_records_metrics_without_prefix(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='image → Model X', subject='model.image'))
    context = prepare_memory_context(
        store, 'shadow', references=[{'id': 'a1', 'name': 'shot.png'}],
        conversation_id='22222222-2222-2222-2222-222222222222',
        turn_id='33333333-3333-3333-3333-333333333333',
    )
    assert context.prefix == ''
    assert context.reserve == 0
    assert context.version is None
    assert context.stats['records'] == 1
    assert context.stats['bytes'] > 0
    assert 'rules' in context.stats['sections']
    assert context.event is not None
    assert not store.events_path.exists()
    agent_memory.record_event(store, context.event)
    events = [json.loads(line) for line in store.events_path.read_text(encoding='utf-8').splitlines()]
    assert len(events) == 1
    event = events[0]
    assert event['type'] == 'shadow_envelope'
    assert event['injected'] is False
    assert event['bytes'] == context.stats['bytes']
    assert event['records'] == 1
    assert event['version'] == context.stats['version']


def test_prepare_memory_context_auto_returns_bounded_prefix_and_reserve(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='image → Model X', subject='model.image'))
    store.append_record(record(2, kind='fact', status='candidate', text='candidate'))
    context = prepare_memory_context(
        store, 'auto', references=[],
        conversation_id='22222222-2222-2222-2222-222222222222', turn_id=uuid4(),
    )
    assert context.prefix.startswith('<memory version="sha256:')
    assert context.prefix.endswith('</memory>')
    assert 'candidate' not in context.prefix
    assert 'image → Model X' in context.prefix
    assert context.reserve == len(json.dumps(
        context.prefix + MEMORY_SEPARATOR, ensure_ascii=False,
    ).encode('utf-8')) - 2
    assert context.reserve > len(context.prefix.encode('utf-8')) + len(MEMORY_SEPARATOR.encode('utf-8'))
    assert context.reserve <= ENVELOPE_SOFT_BYTES
    assert context.version == context.stats['version']
    assert context.event is not None and context.event['injected'] is True
    agent_memory.record_event(store, context.event)
    events = [json.loads(line) for line in store.events_path.read_text(encoding='utf-8').splitlines()]
    assert events[-1]['type'] == 'auto_envelope' and events[-1]['injected'] is True


def test_prepare_memory_context_does_not_wait_for_the_store_lock(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='image → Model X', subject='model.image'))
    store.lock.acquire(timeout=0)
    try:
        context = prepare_memory_context(
            store, 'auto', references=[],
            conversation_id='22222222-2222-2222-2222-222222222222', turn_id=uuid4(),
        )
    finally:
        store.lock.release()
    assert context.prefix.startswith('<memory version="sha256:')
    assert context.event is not None and context.event['type'] == 'auto_envelope'
    assert not store.events_path.exists()


def test_prepare_memory_context_is_read_only_for_missing_off_or_corrupt_store(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    empty_store = MemoryStore(root)
    assert prepare_memory_context(empty_store, 'auto').prefix == ''
    assert not (root / 'memory').exists()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='image → Model X'))
    original = store.records_path.read_bytes()
    assert prepare_memory_context(store, 'off').prefix == ''
    store.records_path.write_text('{"v":2,"seq":1}\n', encoding='utf-8')
    corrupt = prepare_memory_context(store, 'auto')
    assert corrupt.prefix == '' and corrupt.reserve == 0 and corrupt.stats == {}
    store.records_path.write_bytes(original)
    restored = prepare_memory_context(store, 'auto')
    assert restored.prefix.startswith('<memory version=')
    assert store.records_path.read_bytes() == original


def test_prepare_memory_context_respects_reference_lines_and_drops_to_fit(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    for index in range(1, 25):
        store.append_record(record(index, kind='constraint', text=f'rule {index} ' + 'x' * 120))
    context = prepare_memory_context(store, 'auto', references=[])
    assert context.prefix
    assert context.reserve == len(json.dumps(
        context.prefix + MEMORY_SEPARATOR, ensure_ascii=False,
    ).encode('utf-8')) - 2


def test_prepare_memory_context_auto_reserve_covers_serialized_json_delta(tmp_path):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(
        1, kind='preference', text='use "wide" shots\\take\nline', subject='model.image',
    ))
    context = prepare_memory_context(store, 'auto', references=[])
    messages = [{'role': 'user', 'content': 'keep the raw text "quoted"\\path\nnext'}]
    base = estimate_context(messages).bytes
    budget = base + context.reserve
    selected, stats = fit_context(messages, budget=budget, reserve=context.reserve)
    assert stats['bytes'] + stats['reserve'] == budget
    selected[-1]['content'] = context.prefix + MEMORY_SEPARATOR + selected[-1]['content']
    assert estimate_context(selected).bytes <= budget


def test_render_envelope_handles_model_dumped_references():
    class Ref:
        def model_dump(self, mode='json'):
            return {'asset': {'id': 'a1', 'name': 'photo.png'}, 'role': 'input'}

    rendered = render_envelope([], [Ref()])
    assert '[references]' in rendered.text
    assert '"role":"input"' in rendered.text
    assert rendered.sections == ('references',)
    assert memory_version(fold([])) in rendered.text


def test_context_snapshot_rendering_matches_full_render():
    from opendirector.domain.creation.assets import AssetRef

    asset_ref = AssetRef(
        assetId=uuid4(), revision=1, fingerprint='sha256:' + 'b' * 64, kind='image',
    )
    evidence = MemoryEvidence(
        turnId=uuid4(), conversationId=uuid4(), configFingerprint=FINGERPRINT,
        source='remember', assetRef=asset_ref,
    )
    records = [
        record(1, kind='preference', text='prefer "wide" \\ shots\nnext', updated='2026-01-01T00:00:01Z'),
        record(2, kind='constraint', text='rule ' + 'x' * 700, updated='2026-01-01T00:00:02Z'),
        record(3, kind='fact', text='observation 中文\u2028text',
               updated='2026-01-01T00:00:03Z').model_copy(update={'summary': 'summary only'}),
        record(4, kind='decision', text='decision 中文',
               updated='2026-01-01T00:00:04Z').model_copy(update={'summary': 'decision summary'}),
        record(5, kind='decision', text='z' * 4000, updated='2026-01-01T00:00:05Z'),
        MemoryRecord(**{
            **record(6, kind='fact', text='with asset').model_dump(),
            'evidence': (evidence,),
        }),
        record(7, kind='correction', status='candidate', text='candidate hidden'),
        record(8, kind='fact', status='tombstone', text='tombstone hidden'),
    ]
    folded = fold(records)
    snapshot = json.loads(json.dumps(agent_memory.build_context_snapshot(folded), ensure_ascii=False))
    references = [
        [],
        [{'asset': {'id': 'a1', 'name': 'shot.png'}, 'role': 'output', 'note': None}],
        [{'id': f'ref-{index}', 'value': 'v' * (index * 7)} for index in range(1, 20)],
    ]
    for refs in references:
        for max_bytes in (0, 100, 1000, 2048, 4094, 4096):
            expected = render_envelope(records, refs, max_bytes=max_bytes, index=fold(records))
            actual = agent_memory.render_context_snapshot(snapshot, refs, max_bytes=max_bytes)
            assert actual == expected
    truncated = json.loads(json.dumps(snapshot, ensure_ascii=False))
    lines = truncated['sections']['rules']['lines']
    truncated['sections']['rules']['lines'] = lines[:1]
    assert agent_memory.render_context_snapshot(truncated, [], max_bytes=4096) is None


def test_prepare_memory_context_uses_snapshot_and_falls_back_safely(tmp_path, monkeypatch):
    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='first rule'))
    store.append_record(record(2, kind='fact', text='first fact'))
    versions, _ = store.read_versions()
    expected = render_envelope(versions, [{'id': 'a1'}], max_bytes=ENVELOPE_HARD_BYTES - 2)
    baseline = prepare_memory_context(store, 'auto', references=[{'id': 'a1'}])
    assert baseline.prefix == expected.text
    assert not store.context_index_path.exists()
    index = fold(versions)
    assert store.write_context_index(agent_memory.build_context_snapshot(index)) is True

    def forbidden(self):
        raise AssertionError('snapshot path must not parse records')

    monkeypatch.setattr(MemoryStore, 'read_versions', forbidden)
    cached = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert cached.prefix == expected.text
    assert cached.stats['records'] == 2
    assert cached.stats['version'] == memory_version(index)
    monkeypatch.undo()

    raw_cache = store.context_index_path.read_bytes()
    tampered = json.loads(raw_cache)
    tampered['sections']['rules']['lines'] = ['- [preference] tampered']
    store.context_index_path.write_text(json.dumps(tampered), encoding='utf-8')
    fallback = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert fallback.prefix == expected.text
    assert 'tampered' not in fallback.prefix

    store.context_index_path.write_bytes(raw_cache)
    with store.records_path.open('a', encoding='utf-8') as stream:
        stream.write(json.dumps(record(3, kind='constraint', text='direct append').model_dump(mode='json'),
                              ensure_ascii=False) + '\n')
    updated_versions, _ = store.read_versions()
    updated_expected = render_envelope(updated_versions, [{'id': 'a1'}], max_bytes=ENVELOPE_HARD_BYTES - 2)
    stale = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert stale.prefix == updated_expected.text
    assert 'direct append' in stale.prefix
    assert store.context_index_path.read_bytes() == raw_cache

    store.context_index_path.unlink()
    store.context_index_path.write_text('{broken', encoding='utf-8')
    broken = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert broken.prefix == updated_expected.text
    store.context_index_path.unlink()

    outside = root / 'outside.json'
    outside.write_text('{"keep":true}', encoding='utf-8')
    store.context_index_path.symlink_to(outside)
    symlinked = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert symlinked.prefix == updated_expected.text
    assert store.write_context_index(agent_memory.build_context_snapshot(fold(updated_versions))) is False
    assert outside.read_text(encoding='utf-8') == '{"keep":true}'
    store.context_index_path.unlink()

    store.context_index_path.mkdir()
    nonregular = prepare_memory_context(MemoryStore(root), 'auto', references=[{'id': 'a1'}])
    assert nonregular.prefix == updated_expected.text
    assert store.write_context_index(agent_memory.build_context_snapshot(fold(updated_versions))) is False
    store.context_index_path.rmdir()


def test_memory_version_matches_json_dumps_for_escaped_and_multi_evidence_records():
    from opendirector.domain.creation.assets import AssetRef

    asset_ref = AssetRef(
        assetId=uuid4(), revision=2, fingerprint='sha256:' + 'c' * 64, kind='video',
    )
    item = MemoryRecord(
        seq=7,
        id=UUID('00000000-0000-0000-0000-000000000002'),
        projectId=PROJECT,
        kind='decision',
        status='active',
        scope=MemoryScope(),
        subject='a\u2028b "q" \\x',
        text='中文\n\t"quote" \\ 😀 \x00\x1f / <>&',
        summary='summary',
        evidence=(
            MemoryEvidence(
                turnId=uuid4(), conversationId=uuid4(), configFingerprint=FINGERPRINT,
                source='remember',
            ),
            MemoryEvidence(
                turnId=uuid4(), conversationId=uuid4(), configFingerprint='sha256:' + 'd' * 64,
                source='decision', assetRef=asset_ref,
            ),
        ),
        confidence=0.5,
        source='test',
        createdAt='2026-01-01T00:00:00Z',
        updatedAt='2026-01-01T00:00:00Z',
    )
    payload = {
        'renderer': 'opendirector:memory-render:v1',
        'records': [{
            'id': '00000000-0000-0000-0000-000000000002',
            'seq': 7,
            'kind': 'decision',
            'subject': 'a\u2028b "q" \\x',
            'text': '中文\n\t"quote" \\ 😀 \x00\x1f / <>&',
            'evidenceFingerprints': [
                [FINGERPRINT, None],
                ['sha256:' + 'd' * 64, 'sha256:' + 'c' * 64],
            ],
        }],
    }
    expected = 'sha256:' + sha256(json.dumps(
        payload, sort_keys=True, separators=(',', ':'), ensure_ascii=False,
    ).encode('utf-8')).hexdigest()
    assert memory_version(fold([item])) == expected


def test_context_snapshot_file_mode_and_metadata_validation(tmp_path):
    from opendirector.infrastructure.memory_store import CONTEXT_INDEX_MAX_BYTES

    root = tmp_path / 'project'
    root.mkdir()
    store = MemoryStore(root)
    store.append_record(record(1, kind='preference', text='rule'))
    versions, _ = store.read_versions()
    index = fold(versions)
    snapshot = agent_memory.build_context_snapshot(index)
    assert store.write_context_index(snapshot) is True
    assert (store.context_index_path.stat().st_mode & 0o777) == 0o600
    valid = json.loads(store.context_index_path.read_text(encoding='utf-8'))

    mutations = []
    extra = dict(valid)
    extra['extra'] = True
    mutations.append(extra)
    bad_version = dict(valid)
    bad_version['version'] = 'sha256:' + 'g' * 64
    bad_version['checksum'] = store._context_checksum(bad_version)
    mutations.append(bad_version)
    bad_signature = dict(valid)
    bad_signature['signature'] = [*valid['signature'][:-1], valid['signature'][-1] + 1]
    bad_signature['checksum'] = store._context_checksum(bad_signature)
    mutations.append(bad_signature)
    new_keys = {key: value for key, value in valid.items()}
    new_keys['v'] = 2
    new_keys['checksum'] = store._context_checksum(new_keys)
    mutations.append(new_keys)
    for mutation in mutations:
        store.context_index_path.write_text(json.dumps(mutation), encoding='utf-8')
        assert store.read_context_index() is None
    store.context_index_path.write_bytes(b'{"padding":"' + b'x' * CONTEXT_INDEX_MAX_BYTES + b'"}')
    assert store.read_context_index() is None
    store.context_index_path.write_bytes(b'\xff')
    assert store.read_context_index() is None


def test_render_envelope_matches_reference_budget_walk():
    records = [
        record(index, kind='decision', text=f'decision {index} ' + 'x' * (index * 17),
               updated=f'2026-01-01T00:00:{index:02d}Z')
        for index in range(1, 25)
    ]
    folded = fold(records)
    version = memory_version(folded)
    ordered = sorted(
        (item for item in folded.records.values() if item.status == 'active'),
        key=lambda item: (agent_memory.KIND_PRIORITY[item.kind], item.updatedAt, item.id.int),
    )
    lines = [f'- [decision] {item.text}' for item in ordered]
    for max_bytes in (0, 1, 60, 100, 500, 2048, 4094, 4096):
        rendered = render_envelope(records, [], max_bytes=max_bytes)
        budget = max(0, max_bytes)
        soft = min(ENVELOPE_SOFT_BYTES, budget)
        base = len(f'<memory version="{version}">'.encode('utf-8')) + 1 + len('</memory>'.encode('utf-8'))
        total = base
        chosen = []
        for line in lines:
            addition = len(line.encode('utf-8')) + 1
            if not chosen:
                addition += len('[decisions]'.encode('utf-8')) + 1
            if total + addition > soft and (chosen or total + addition > budget):
                break
            total += addition
            chosen.append(line)
        if not chosen:
            expected_text, expected_sections = '', ()
        else:
            expected_text = '\n'.join(
                [f'<memory version="{version}">', '[decisions]', *chosen, '</memory>'])
            expected_sections = ('decisions',)
        assert rendered.text == expected_text
        assert rendered.bytes == len(expected_text.encode('utf-8'))
        assert rendered.sections == expected_sections
        assert rendered.dropped == len(lines) - len(chosen)


def _load_benchmark_module():
    path = Path(__file__).resolve().parents[3] / 'scripts' / 'bench_agent_memory.py'
    spec = importlib.util.spec_from_file_location('bench_agent_memory_test', path)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def test_benchmark_cross_side_digest_mismatch_fails_despite_passing_local_checks():
    bench = _load_benchmark_module()
    first = render_envelope([record(1, kind='decision', text='alpha')])
    second = render_envelope([record(1, kind='decision', text='beta')])
    first_digest = bench._render_digest(first)
    second_digest = bench._render_digest(second)
    assert first_digest != second_digest

    def side(digest):
        return {
            'operations': {'render_cold_100': {'samples': [1.0]}},
            'digests': {'render_cold_100': digest},
            'checks': {'errors': 0, 'verified': 1},
            'errors': [],
        }

    candidate = bench.merge_results([side(first_digest)])
    baseline = bench.merge_results([side(first_digest)])
    assert bench.compare_output_digests(candidate, baseline) == []
    assert bench.result_errors(candidate, baseline, []) == 0

    mismatched = bench.merge_results([side(second_digest)])
    assert mismatched['checks']['errors'] == 0
    mismatches = bench.compare_output_digests(mismatched, baseline)
    assert mismatches == ['render_cold_100']
    assert bench.result_errors(mismatched, baseline, mismatches) > 0
    mixed = bench.merge_results([side(first_digest), side(second_digest)])
    assert mixed['digestErrors']
    assert bench.result_errors(mixed, baseline, []) > 0
