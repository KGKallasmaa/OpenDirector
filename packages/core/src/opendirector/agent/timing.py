"""Turn-scoped measurement of one agent run.

The turn's time goes into native model thinking, tool calls, and the project
synchronization each tool call triggers. Optimizing any of them needs their
share of the turn, which nothing currently records.

The ledger is written once per turn under `agent-runs/`, beside the other
runtime state, rather than into conversation history: a turn with ~950 tool
events already fills the 64 KB the CLI reads back, and adding two timestamps
per event would make that worse. The ledger keeps the per-call numbers and one
aggregate per turn; shares across turns belong to offline analysis, so a broken
measurement can at most lose one file and never a turn.
"""
from __future__ import annotations

import json
from pathlib import Path
import time

TERMINAL = frozenset({'complete', 'failed', 'interrupted'})
AUDIT_MAX_BYTES = 16 * 1024
_AUDIT_SECTIONS = frozenset({'memory', 'attachment'})
_AUDIT_LIST_KEYS = ('candidates', 'omitted', 'selected', 'cards', 'observations')
_MAX_AUDIT_ITEMS = 64
_MAX_AUDIT_STRING = 512


def note(ledger, event):
    """Fold one tool event into the turn's ledger.

    The transport reports how much of a call was CLI start-up (`spawn`) and how
    much was the command itself (`work`); a runtime that only sees tool events
    reports neither, and the ledger then keeps the call's wall time alone.
    """
    key = event.get('id')
    if not isinstance(key, str):
        return
    now = time.monotonic()
    entry = ledger.get(key)
    if entry is None:
        entry = ledger[key] = {'id': key, 'name': event.get('name'), 'startedAt': now}
    entry['status'] = event.get('status') or entry.get('status', 'running')
    timing = event.get('timing')
    if isinstance(timing, dict):
        entry.update({name: timing[name] for name in ('spawn', 'work')
                      if isinstance(timing.get(name), (int, float))})
    if entry['status'] in TERMINAL:
        entry['endedAt'] = now


def _percentile(values, fraction):
    if not values:
        return None
    ordered = sorted(values)
    return ordered[min(len(ordered) - 1, int(len(ordered) * fraction))]


def summary(ledger, turn_seconds=None):
    """Aggregate the ledger into the numbers a comparison needs."""
    durations = [entry['endedAt'] - entry['startedAt'] for entry in ledger.values() if 'endedAt' in entry]
    spawns = [entry['spawn'] for entry in ledger.values() if 'spawn' in entry]
    works = [entry['work'] for entry in ledger.values() if 'work' in entry]
    return {'calls': len(ledger), 'measured': len(durations),
            'turnSeconds': turn_seconds, 'callSeconds': round(sum(durations), 3),
            'spawnSeconds': round(sum(spawns), 3), 'workSeconds': round(sum(works), 3),
            'decomposed': len(spawns),
            'p50Seconds': _percentile(durations, 0.5), 'p90Seconds': _percentile(durations, 0.9)}


def _sanitize_audit(value, depth=0):
    if depth > 6:
        return None
    if value is None or isinstance(value, (bool, int, float)):
        return value
    if isinstance(value, str):
        return value if len(value) <= _MAX_AUDIT_STRING else value[:_MAX_AUDIT_STRING - 1] + '…'
    if isinstance(value, (bytes, bytearray, memoryview)):
        return '[omitted bytes]'
    if isinstance(value, (list, tuple)):
        return [_sanitize_audit(item, depth + 1) for item in list(value)[:_MAX_AUDIT_ITEMS]]
    if isinstance(value, dict):
        return {str(key)[:_MAX_AUDIT_STRING]: _sanitize_audit(item, depth + 1)
                for key, item in list(value.items())[:_MAX_AUDIT_ITEMS]}
    return str(value)[:_MAX_AUDIT_STRING]


def _audit_size(value) -> int:
    return len(json.dumps(value, ensure_ascii=False, separators=(',', ':')).encode('utf-8'))


def _bounded_audit(audit):
    if not isinstance(audit, dict):
        return {}
    sections = {}
    for key, value in audit.items():
        if key not in _AUDIT_SECTIONS or not isinstance(value, dict) or not value:
            continue
        sanitized = _sanitize_audit(value)
        if any(isinstance(value.get(item), list) and len(value[item]) > _MAX_AUDIT_ITEMS
               for item in _AUDIT_LIST_KEYS):
            sanitized['truncated'] = True
        sections[key] = sanitized
    if not sections:
        return {}
    for _ in range(128):
        if _audit_size(sections) <= AUDIT_MAX_BYTES:
            return sections
        options = []
        for section, payload in sections.items():
            for key in _AUDIT_LIST_KEYS:
                value = payload.get(key)
                if isinstance(value, list) and value:
                    options.append((len(value), _audit_size(value), section, key))
        if not options:
            break
        _, _, section, key = max(options)
        payload = sections[section]
        value = payload[key]
        payload[key] = value[:max(0, len(value) // 2)]
        payload['truncated'] = True
    return {}


def write(directory, turn_id, ledger, turn_seconds, *, details=None, audit=None):
    """Persist the turn's raw numbers, never at the cost of the turn itself."""
    bounded_audit = _bounded_audit(audit) if audit else {}
    if not ledger and not details and not bounded_audit:
        return None
    root = Path(directory)
    if not root.is_dir():
        return None
    runs_dir = root / 'agent-runs'
    timing_dir = runs_dir / 'timing'
    path = timing_dir / f'{turn_id}.json'
    try:
        measured = summary(ledger, turn_seconds)
        if details:
            measured.update(details)
        payload = {'summary': measured, 'calls': list(ledger.values())}
        if bounded_audit:
            payload.update(bounded_audit)
        runs_dir.mkdir(exist_ok=True)
        timing_dir.mkdir(exist_ok=True)
        path.write_text(json.dumps(payload, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        return path
    except OSError:
        return None


def read(directory, turn_id):
    """Read one turn's stored measurement and audit without writing or locking."""
    path = Path(directory) / 'agent-runs' / 'timing' / f'{turn_id}.json'
    try:
        raw = path.read_text(encoding='utf-8')
    except OSError:
        return None
    try:
        value = json.loads(raw)
    except ValueError:
        return None
    return value if isinstance(value, dict) else None
