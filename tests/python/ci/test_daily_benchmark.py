import importlib.util
import json
import os
import posixpath
import re
import stat
import subprocess
import sys
from datetime import datetime, timezone
from pathlib import Path

import pytest
import yaml
from process_helpers import directory_link, native_user_directory, project_heartbeat

from scripts.ci import docker_release as release

# Daily benchmark

# Daily benchmark comparison: fixed #180 scale, notify only past the threshold.


ROOT = Path(__file__).resolve().parents[3]
CONFIG = ROOT / 'scripts/nightly/benchmark.json'
SCRIPT = ROOT / 'scripts/nightly/daily_benchmark.py'

spec = importlib.util.spec_from_file_location('daily_benchmark', SCRIPT)
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)

NOW = datetime(2026, 11, 8, 18, 0, tzinfo=timezone.utc)


def config():
    return bench.load_config(CONFIG)


def storage(snapshot=40, open_ms=38, listing=120, read=35, trash=12):
    return {
        'cold-open': {'ok': True, 'data': {'snapshot': snapshot, 'open': open_ms}},
        'catalog': {'ok': True, 'data': {'list_projects_first': listing}},
        'delete': {'ok': True, 'data': {'client_snapshot': read, 'trash': trash}},
    }


def ui(node=14, pan=11, render_ms=900, passed=True):
    return {
        'drag': {'node': {'frameP95': node}, 'pan': {'frameP95': pan}},
        'render': {'passed': passed, 'renderMs': render_ms},
    }


def previous(metrics, recorded_at='2026-11-07T18:00:00Z'):
    return {'version': 1, 'sha': 'prev', 'runId': 9, 'recordedAt': recorded_at, 'metrics': metrics}


def report(storage_results, *, previous_payload=None, sample=None, ui_required=False, ui_error=None):
    return bench.build_report(
        config(), storage_results, sample, previous_payload,
        sha='abc', run_id=7, now=NOW, ui_required=ui_required, ui_error=ui_error)


@pytest.mark.cpu
def test_fixed_scenario_matches_canvas_acceptance_scale():
    loaded = config()
    assert loaded['storage']['cold-open'] == {'commits': 600, 'nodes': 200, 'projects': 0}
    assert loaded['storage']['catalog'] == {'commits': 0, 'nodes': 3, 'projects': 200}
    assert loaded['storage']['delete'] == {'commits': 600, 'nodes': 200, 'projects': 0}
    assert loaded['regressionRatio'] == 1.5
    assert loaded['reference'] == 'baseline-else-previous'
    assert loaded['baseline']['metrics'] == {}


@pytest.mark.cpu
def test_within_threshold_records_yesterday_without_notifying():
    check_within_threshold_records_yesterday_without_notifying()
    check_recent_rerun_is_labeled_previous_not_yesterday()
    check_regression_uses_baseline_when_seeded_and_still_reports_yesterday()
    check_render_probe_failure_is_not_a_benchmark_regression()


def check_within_threshold_records_yesterday_without_notifying():
    prior = previous({
        'storage.coldOpen.snapshot': 42, 'storage.coldOpen.open': 40,
        'storage.catalog.listFirst': 110, 'storage.delete.clientSnapshot': 36,
        'storage.delete.trash': 13, 'ui.drag.node.frameP95': 15, 'ui.drag.pan.frameP95': 12,
    })
    result = report(storage(), previous_payload=prior, sample=ui())
    assert result['notify'] is False
    assert result['regressions'] == []
    assert result['comparison']['previous']['label'] == 'yesterday'
    assert 'within threshold' in result['summary']
    assert 'baseline unseeded' in result['summary']
    assert '-5%/-5% vs yesterday' in result['summary']
    assert '\n' not in result['summary']
    assert result['samples']['ui']['render']['renderMs'] == 900


def check_recent_rerun_is_labeled_previous_not_yesterday():
    prior = previous({'storage.coldOpen.snapshot': 40}, recorded_at='2026-11-08T12:00:00Z')
    result = report(storage(), previous_payload=prior, sample=ui())
    assert result['comparison']['previous']['label'] == 'previous'
    assert 'vs previous' in result['summary']


def check_regression_uses_baseline_when_seeded_and_still_reports_yesterday():
    loaded = config()
    loaded['baseline']['metrics'] = {'storage.coldOpen.snapshot': 100}
    prior = previous({'storage.coldOpen.snapshot': 390})
    quiet = report(storage(snapshot=120), previous_payload=prior, sample=ui())
    built = bench.build_report(
        loaded, storage(snapshot=400), ui(), prior,
        sha='abc', run_id=7, now=NOW, ui_required=False, ui_error=None)
    assert quiet['notify'] is False
    assert built['notify'] is True
    assert built['regressions'] == ['storage.coldOpen.snapshot']
    assert 'vs yesterday' in built['summary']
    assert 'vs baseline' in built['summary']
    assert built['comparison']['metrics']['storage.coldOpen.snapshot']['reference'] == 'baseline'


@pytest.mark.cpu
def test_ratio_alone_under_min_delta_does_not_notify():
    check_ratio_alone_under_min_delta_does_not_notify()
    check_no_previous_and_unseeded_baseline_does_not_notify()
    check_incomparable_previous_artifact_is_ignored()


def check_ratio_alone_under_min_delta_does_not_notify():
    loaded = config()
    loaded['baseline']['metrics'] = {
        'storage.coldOpen.snapshot': 100, 'storage.coldOpen.open': 100,
        'storage.catalog.listFirst': 100, 'storage.delete.clientSnapshot': 100,
        'storage.delete.trash': 20, 'ui.drag.node.frameP95': 10, 'ui.drag.pan.frameP95': 10,
    }
    # 1.6× snapshot but only +60 ms, under the 100 ms storage floor.
    result = bench.build_report(
        loaded, storage(snapshot=160, open_ms=100, listing=100, read=100, trash=20),
        ui(node=10, pan=10), None,
        sha='abc', run_id=7, now=NOW, ui_required=False, ui_error=None)
    assert result['notify'] is False
    assert result['regressions'] == []


def check_no_previous_and_unseeded_baseline_does_not_notify():
    result = report(storage(), sample=ui())
    assert result['notify'] is False
    assert result['summary'].count('no yesterday') == 1
    assert 'baseline unseeded' in result['summary']
    assert result['comparison']['baselineSeeded'] is False


@pytest.mark.cpu
def test_storage_scenario_failure_notifies_even_without_a_slower_metric():
    broken = storage()
    broken['catalog'] = {'ok': False, 'error': 'disk full'}
    result = report(broken, sample=ui())
    assert result['notify'] is True
    assert 'SUITE catalog' in result['summary']
    assert result['errors'] == [{'scenario': 'catalog', 'message': 'disk full'}]


@pytest.mark.cpu
def test_missing_ui_sample_is_advisory_until_the_lane_requires_it():
    check_missing_ui_sample_is_advisory_until_the_lane_requires_it()
    check_empty_ui_sample_is_incomplete_when_the_lane_requires_it()
    check_storage_sample_missing_a_required_field_is_incomplete()
    check_partial_ui_sample_stays_advisory_while_the_lane_is_optional()


def check_missing_ui_sample_is_advisory_until_the_lane_requires_it():
    optional = report(storage(), ui_error='perf file missing')
    required = report(storage(), ui_required=True, ui_error='perf file missing')
    assert optional['notify'] is False
    assert 'drag p95 unavailable' in optional['summary']
    assert required['notify'] is True
    assert 'SUITE ui sample missing' in required['summary']


def check_empty_ui_sample_is_incomplete_when_the_lane_requires_it():
    # The artifact parsed, so ui is not None, but it carries no frame sample.
    empty = {'drag': {}, 'render': {}}
    optional = report(storage(), sample=empty)
    required = report(storage(), sample=empty, ui_required=True)
    assert optional['notify'] is False
    assert required['notify'] is True
    assert required['incomplete'] == ['ui.drag.node.frameP95', 'ui.drag.pan.frameP95']
    assert 'INCOMPLETE ui.drag.node.frameP95,ui.drag.pan.frameP95' in required['summary']
    assert 'within threshold' not in required['summary']


def check_storage_sample_missing_a_required_field_is_incomplete():
    partial = storage()
    del partial['cold-open']['data']['open']
    result = report(partial, sample=ui())
    assert result['notify'] is True
    assert result['incomplete'] == ['storage.coldOpen.open']
    assert 'INCOMPLETE storage.coldOpen.open' in result['summary']
    # The clause still shows the gap, but the run is no longer reported quiet.
    assert 'FAILED' in result['summary']
    assert 'within threshold' not in result['summary']


def check_partial_ui_sample_stays_advisory_while_the_lane_is_optional():
    partial = {'drag': {'node': {'frameP95': 14}}, 'render': {}}
    result = report(storage(), sample=partial)
    assert result['notify'] is False
    assert result['incomplete'] == []
    assert result['missing'] == ['ui.drag.pan.frameP95']
    assert 'within threshold' in result['summary']


def check_render_probe_failure_is_not_a_benchmark_regression():
    result = report(storage(), sample=ui(passed=False))
    assert result['notify'] is False
    assert result['samples']['ui']['render']['passed'] is False
    assert result['regressions'] == []


def check_incomparable_previous_artifact_is_ignored():
    result = report(storage(), previous_payload={'version': 2, 'metrics': {}}, sample=ui())
    assert result['notify'] is False
    assert result['comparison']['previous']['ignored'] == 'previous artifact version is not comparable'
    assert 'no yesterday' in result['summary']


@pytest.mark.cpu
def test_zero_reference_regresses_only_past_the_absolute_floor():
    prior = previous({'ui.drag.node.frameP95': 0, 'ui.drag.pan.frameP95': 11})
    under = report(storage(), previous_payload=prior, sample=ui(node=40, pan=11))
    over = report(storage(), previous_payload=prior, sample=ui(node=80, pan=11))
    assert under['notify'] is False
    assert over['regressions'] == ['ui.drag.node.frameP95']
    assert over['notify'] is True


@pytest.mark.cpu
@pytest.mark.merge
def test_storage_bench_emits_the_fields_the_suite_tracks():
    loaded = config()
    tiny = {
        'cold-open': {'commits': 2, 'nodes': 2, 'projects': 0},
        'catalog': {'commits': 0, 'nodes': 2, 'projects': 2},
        'delete': {'commits': 2, 'nodes': 2, 'projects': 0},
    }
    ran = {}
    for metric in loaded['metrics']:
        if metric['source'] != 'storage' or metric['scenario'] in ran:
            continue
        ran[metric['scenario']] = bench.run_scenario(metric['scenario'], tiny[metric['scenario']])
    for metric in loaded['metrics']:
        if metric['source'] != 'storage':
            continue
        result = ran[metric['scenario']]
        assert result['ok'], result
        assert metric['field'] in result['data']
        assert isinstance(result['data'][metric['field']], float)


@pytest.mark.cpu
def test_cli_exits_with_the_notify_bit_and_writes_one_line(tmp_path):
    prior_path = tmp_path / 'previous.json'
    prior_path.write_text(json.dumps(previous({
        'storage.coldOpen.snapshot': 40, 'storage.coldOpen.open': 38,
        'storage.catalog.listFirst': 120, 'storage.delete.clientSnapshot': 35,
        'storage.delete.trash': 12,
    })), encoding='utf-8')
    out = tmp_path / 'daily-benchmark.json'
    quiet = subprocess.run(
        [sys.executable, str(SCRIPT), '--storage', str(_write(tmp_path / 'quiet.json', storage())),
         '--previous', str(prior_path), '--out', str(out), '--sha', 'abc', '--run-id', '7',
         '--now', '2026-11-08T18:00:00Z'],
        check=False, capture_output=True, text=True)
    written = json.loads(out.read_text(encoding='utf-8'))
    assert quiet.returncode == 0
    assert quiet.stdout.strip() == written['summary']
    assert written['notify'] is False
    loud = subprocess.run(
        [sys.executable, str(SCRIPT), '--storage', str(_write(tmp_path / 'loud.json', storage(snapshot=4000))),
         '--previous', str(prior_path), '--out', str(out), '--sha', 'abc', '--run-id', '7',
         '--now', '2026-11-08T18:00:00Z'],
        check=False, capture_output=True, text=True)
    assert loud.returncode == 1
    assert json.loads(out.read_text(encoding='utf-8'))['notify'] is True


def _write(path, payload):
    path.write_text(json.dumps(payload), encoding='utf-8')
    return path


# Nightly perf artifact

# Nightly perf artifact layout: the daily benchmark must find this run's sample (#299).
#
# actions/upload-artifact roots an artifact at the least common ancestor of every
# uploaded path. Mixing the workspace-relative report with absolute /tmp profiles
# made that ancestor `/`, so the report landed at
# `home/runner/work/<repo>/<repo>/nightly-perf.json` inside the artifact while the
# consumer only looked for `nightly-perf/nightly-perf.json` and silently dropped
# the UI sample. These tests model that rooting rule against the workflow itself.


WORKFLOW = ROOT / '.github/workflows/nightly.yml'
WORKSPACE = '/home/runner/work/OpenDirector/OpenDirector'
RUNNER_TEMP = '/home/runner/work/_temp'


def load_jobs():
    return yaml.safe_load(WORKFLOW.read_text(encoding='utf-8'))['jobs']


def step(job, *, uses=None, name=None):
    for candidate in job['steps']:
        if uses and candidate.get('uses', '').startswith(uses):
            if name is None or candidate.get('with', {}).get('name') == name:
                return candidate
        if not uses and candidate.get('name') == name:
            return candidate
    raise AssertionError(f'step not found: uses={uses} name={name}')


@pytest.mark.cpu
@pytest.mark.skipif(sys.platform != "linux", reason="Exercises the GitHub-hosted Linux shell step")
@pytest.mark.parametrize(("event", "expected"), [("schedule", 57), ("workflow_dispatch", 58)])
def test_nightly_previous_trend_uses_scheduled_baseline_for_scheduled_runs(tmp_path, event, expected):
    run = step(load_jobs()["daily-benchmark"], name="Download the previous trend artifact")["run"]
    gh = """gh() {
      case "$2" in
        list)
          case " $* " in
            *" --branch main --event schedule "*) printf '56\\n57\\n' ;;
            *) printf '58\\n56\\n57\\n' ;;
          esac ;;
        download) [[ "$3" != 56 ]] ;;
        *) return 2 ;;
      esac
    }
    """
    result = subprocess.run(
        ["bash", "-c", gh + run.replace("${{ github.run_id }}", "59")],
        cwd=tmp_path,
        env=dict(os.environ, GITHUB_EVENT_NAME=event, GITHUB_REF_NAME="main", GITHUB_REPOSITORY="Org/Repo"),
        capture_output=True,
        text=True,
        check=True,
    )
    assert result.stdout.strip() == f"previous run {expected}"


def resolve(path):
    path = path.replace('${{ runner.temp }}', RUNNER_TEMP).replace('$RUNNER_TEMP', RUNNER_TEMP)
    return path if path.startswith('/') else posixpath.join(WORKSPACE, path)


def static_prefix(pattern):
    """Directory part of a glob before its first wildcard, as upload-artifact sees it."""
    head = re.split(r'[*?\[]', pattern, maxsplit=1)[0]
    return head.rstrip('/') if head.endswith('/') or head == pattern else posixpath.dirname(head)


def artifact_root(paths):
    """upload-artifact v4 root: the least common ancestor of the search paths.

    A single directory path becomes the root itself; files and globs contribute
    their containing directory.
    """
    resolved = [resolve(p) for p in paths]
    if len(resolved) == 1 and not re.search(r'[*?\[]', resolved[0]) and not resolved[0].endswith('.json'):
        return resolved[0].rstrip('/')
    dirs = [static_prefix(p) if re.search(r'[*?\[]', p) else posixpath.dirname(p) for p in resolved]
    return posixpath.commonpath(dirs)


def upload_paths(job):
    upload = step(job, uses='actions/upload-artifact@', name='nightly-perf')
    return [line.strip() for line in upload['with']['path'].splitlines() if line.strip()]


def report_destination(job):
    """Where the render/drag step writes nightly-perf.json, workspace-resolved."""
    run = step(job, name='Render probe and drag performance')['run']
    match = re.search(r"'\{sha: \$sha.*?\}'\s*>\s*(\S+)", run, re.S)
    assert match, 'perf report write not found'
    return resolve(match.group(1).replace('"', ''))


def consumer_perf_path(job):
    run = step(job, name='Run the fixed suite and compare')['run']
    match = re.search(r'--perf (\S+)\)', run)
    assert match, 'consumer --perf argument not found'
    return match.group(1)


@pytest.mark.cpu
def test_report_is_at_the_artifact_root_where_the_benchmark_reads_it():
    check_report_is_at_the_artifact_root_where_the_benchmark_reads_it()
    check_profiles_ride_in_the_same_artifact_directory_not_absolute_tmp()


def check_report_is_at_the_artifact_root_where_the_benchmark_reads_it():
    jobs = load_jobs()
    producer = jobs['perf-outputs']
    root = artifact_root(upload_paths(producer))
    member = posixpath.relpath(report_destination(producer), root)
    assert not member.startswith('..'), f'report {member} is outside the uploaded tree'

    download = step(jobs['daily-benchmark'], uses='actions/download-artifact@', name='nightly-perf')
    expected = posixpath.join(download['with']['path'], member)
    assert consumer_perf_path(jobs['daily-benchmark']) == expected
    run = step(jobs['daily-benchmark'], name='Run the fixed suite and compare')['run']
    assert f'if [ -f {expected} ]' in run


def check_profiles_ride_in_the_same_artifact_directory_not_absolute_tmp():
    jobs = load_jobs()
    paths = upload_paths(jobs['perf-outputs'])
    assert all(not p.startswith('/tmp') for p in paths), paths
    root = artifact_root(paths)
    assert root not in ('/', '/home', WORKSPACE), f'artifact root too wide: {root}'
    prepare = ' '.join(s.get('run', '') for s in jobs['perf-outputs']['steps'])
    assert re.search(r'cpuprofile', prepare), 'profiles are no longer staged into the artifact'


@pytest.mark.cpu
def test_missing_sample_still_fails_a_required_ui_lane():
    run = step(load_jobs()['daily-benchmark'], name='Run the fixed suite and compare')['run']
    assert '--ui-required' in run
    assert "needs.perf-outputs.result }}\" = \"success\"" in run


@pytest.mark.cpu
def test_rooting_model_matches_upload_artifact():
    for paths, root in [
        (['nightly-perf.json', '/tmp/opendirector-drag-nightly-*.cpuprofile'], '/'),
        (['nightly-perf/'], f'{WORKSPACE}/nightly-perf'),
        (['nightly-perf/nightly-perf.json', 'nightly-perf/profiles/*.cpuprofile'], f'{WORKSPACE}/nightly-perf'),
    ]:
        assert artifact_root(paths) == root


# Process helpers

# Private native fixture setup preserves caller identity and permission bits.


@pytest.mark.cpu
def test_native_directory_uses_same_owner_and_is_idempotent(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_native_directory_uses_same_owner_and_is_idempotent(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_native_directory_preserves_denials_and_parent(tmp_path)


def check_native_directory_uses_same_owner_and_is_idempotent(tmp_path):
    before = tmp_path.stat()
    report = native_user_directory(tmp_path)
    assert tmp_path.stat().st_ino == before.st_ino
    if os.name == 'nt':
        assert report['owner'] in report['descriptor'].split('G:', 1)[0]
        assert native_user_directory(tmp_path) == report
    else:
        assert report is None
        assert stat.S_IMODE(tmp_path.stat().st_mode) == stat.S_IMODE(before.st_mode)


@pytest.mark.cpu
def test_native_directory_refuses_nonempty_directory(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    check_native_directory_refuses_nonempty_directory(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_native_directory_refuses_file(tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    check_native_directory_refuses_alias(tmp_path)


def check_native_directory_refuses_nonempty_directory(tmp_path):
    sentinel = tmp_path / 'sentinel'; sentinel.write_bytes(b'keep')
    with pytest.raises(ValueError, match='empty'):
        native_user_directory(tmp_path)
    assert sentinel.read_bytes() == b'keep'


def check_native_directory_refuses_file(tmp_path):
    sentinel = tmp_path / 'sentinel'; sentinel.write_bytes(b'keep')
    with pytest.raises(ValueError, match='ordinary directory'):
        native_user_directory(sentinel)
    assert sentinel.read_bytes() == b'keep'


def check_native_directory_refuses_alias(tmp_path):
    target = tmp_path / 'target'; target.mkdir()
    alias = tmp_path / 'alias'; directory_link(alias, target)
    try:
        with pytest.raises(ValueError, match='ordinary directory'):
            native_user_directory(alias)
        assert target.is_dir() and list(target.iterdir()) == []
    finally:
        alias.rmdir() if os.name == 'nt' else alias.unlink()


def check_native_directory_preserves_denials_and_parent(tmp_path):
    if os.name == 'nt':
        import subprocess
        parent_before = subprocess.check_output(['icacls.exe', str(tmp_path.parent)])
        subprocess.run(['icacls.exe', str(tmp_path), '/deny', '*S-1-1-0:(DC)'], check=True, capture_output=True)
        before = subprocess.check_output(['icacls.exe', str(tmp_path)])
        report = native_user_directory(tmp_path)
        assert subprocess.check_output(['icacls.exe', str(tmp_path)]) == before
        assert '(D;' in report['descriptor'] and ';;;WD)' in report['descriptor']
        assert native_user_directory(tmp_path) == report
        assert subprocess.check_output(['icacls.exe', str(tmp_path.parent)]) == parent_before
    else:
        tmp_path.chmod(0o500)
        try:
            assert native_user_directory(tmp_path) is None
            assert stat.S_IMODE(tmp_path.stat().st_mode) == 0o500
        finally:
            tmp_path.chmod(0o700)


@pytest.mark.cpu
def test_project_heartbeat_uses_one_existing_identity_and_stops():
    check_project_heartbeat_uses_one_existing_identity_and_stops()
    check_project_heartbeat_surfaces_a_refused_renewal()
    check_project_heartbeat_stops_when_the_stream_fails()


def check_project_heartbeat_uses_one_existing_identity_and_stops():
    import time
    from types import SimpleNamespace
    calls = []
    class Client:
        def put(self, path, json):
            calls.append((path, json))
            return SimpleNamespace(status_code=200, text='ok')
    with project_heartbeat(Client(), 'project', 'session', interval=.01) as result:
        deadline = time.monotonic() + 2
        while result['count'] < 2 and time.monotonic() < deadline: time.sleep(.01)
        assert result['count'] >= 2
    final = list(calls); time.sleep(.03)
    assert calls == final
    assert all(item == ('/api/creation/sessions/session', {'projectId': 'project'}) for item in calls)


def check_project_heartbeat_surfaces_a_refused_renewal():
    import time
    from types import SimpleNamespace
    calls = []
    class Client:
        def put(self, path, json):
            calls.append((path, json))
            return SimpleNamespace(status_code=200 if len(calls) == 1 else 409, text='locked')
    with pytest.raises(AssertionError, match='409'):
        with project_heartbeat(Client(), 'project', 'session', interval=.01) as result:
            deadline = time.monotonic() + 2
            while not result['failures'] and time.monotonic() < deadline: time.sleep(.01)
            assert result['failures']
    assert len(calls) == 2


def check_project_heartbeat_stops_when_the_stream_fails():
    import time
    from types import SimpleNamespace
    calls = []
    class Client:
        def put(self, path, json):
            calls.append((path, json))
            return SimpleNamespace(status_code=200, text='ok')
    with pytest.raises(RuntimeError, match='stream failed'):
        with project_heartbeat(Client(), 'project', 'session', interval=.01):
            raise RuntimeError('stream failed')
    final = list(calls); time.sleep(.03)
    assert calls == final


# Docker release

TAG = "v0.2.0"
SHA = "a" * 40
DIGEST = "sha256:" + "b" * 64


def test_template_and_permissions():
    config = yaml.safe_load(release.template(TAG))
    service = config["services"]["opendirector"]
    assert release.IMAGE + ":" + TAG in service["image"]
    assert "build" not in service and "pull_policy" not in service
    assert service["read_only"] and service["ports"][0].startswith("127.0.0.1:")
    workflows = Path(".github/workflows")
    smoke = yaml.safe_load((workflows / "docker-smoke.yml").read_text())
    assert smoke["permissions"] == {"contents": "read"}
    assert "docker-compose.yml" in smoke[True]["pull_request"]["paths"]
    publish = yaml.safe_load((workflows / "docker-release.yml").read_text())
    assert set(publish[True]) == {"release", "workflow_dispatch"}
    assert publish[True]["release"]["types"] == ["published"]
    assert publish["jobs"]["publish"]["permissions"]["packages"] == "write"
    assert "ThinkFlowLab/OpenDirector" in publish["jobs"]["publish"]["if"]
    with pytest.raises(ValueError):
        release.template("v0.2.0/other")


def test_registry_errors_are_not_missing_tags(monkeypatch):
    def fail(*args, **kwargs):
        return subprocess.CompletedProcess(args, 1, stderr=b"access denied")
    monkeypatch.setattr(subprocess, "run", fail)
    with pytest.raises(RuntimeError, match="access denied"):
        release.digest("example.invalid/app:v1")


def test_publication(tmp_path_factory):
    for case in [
        "stable", "draft", "prerelease", "older", "interrupted", "mismatch", "smoke-failure", "wrong-source",
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_publication(monkeypatch, tmp_path, case)


def check_publication(monkeypatch, tmp_path, case):
    calls = []
    current = {"id": 12, "tag_name": TAG, "draft": case == "draft", "prerelease": case == "prerelease", "body": ""}
    if case == "mismatch":
        current["body"] = "<!-- docker-digest: different -->"
    versions = [current, dict(current, tag_name="v0.10.0" if case == "older" else "v0.1.9")]
    asset = {"download_count": 0}
    registry = {}
    ref = release.IMAGE + ":" + TAG
    if case in {"interrupted", "mismatch", "wrong-source"}:
        registry[ref] = DIGEST

    def output(*args):
        if args[0] == "gh":
            if "--paginate" in args:
                return json.dumps([versions])
            asset["download_count"] += 1
            return json.dumps(dict(current, assets=[asset]))
        if args[0] == "git":
            return SHA
        if "--format" in args:
            return "tested"
        labels = {"org.opencontainers.image.revision": "different" if case == "wrong-source" else SHA}
        return json.dumps([{"Config": {"Labels": labels}, "Os": "linux", "Architecture": "amd64", "Id": "tested"}])

    def run(*args):
        calls.append(args)
        if args[:3] == ("gh", "release", "download"):
            (tmp_path / "docker-compose.yml").write_text(release.template(TAG))
        if args[0] == "env" and case == "smoke-failure":
            raise ValueError("smoke failed")
        if args[0] == "env":
            current["body"] = "Maintainer edit during smoke"
        if "PATCH" in args:
            assert args[5].endswith("/releases/12")
            current.update(json.loads(Path(args[-1]).read_text()))
        if args[:2] == ("docker", "push"):
            registry[ref] = DIGEST
        if args[0] == "skopeo":
            assert args[-2] == "docker://" + release.IMAGE + "@" + DIGEST
            registry[release.IMAGE + ":latest"] = DIGEST

    monkeypatch.setattr(release, "digest", registry.get)
    monkeypatch.setattr(release, "output", output)
    monkeypatch.setattr(release, "run", run)
    if case in {"draft", "mismatch", "smoke-failure", "wrong-source"}:
        with pytest.raises(ValueError):
            release.publish(TAG, tmp_path)
        assert not any(c[:2] in {("docker", "push"), ("skopeo", "copy")} for c in calls)
        return
    release.publish(TAG, tmp_path)
    assert (("docker", "push", ref) in calls) == (case != "interrupted")
    assert (release.IMAGE + ":latest" in registry) == (case in {"stable", "interrupted"})
    assert current["body"].startswith("Maintainer edit during smoke\n\n### Docker")
    assert DIGEST in current["body"]
    assert any(c[:2] == ("docker", "--config") for c in calls)


def test_notes_conflict_and_recovery(tmp_path_factory):
    for case in ["before", "after", "replaced", "removed", "mismatch", "retry"]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            check_notes_conflict_and_recovery(tmp_path, monkeypatch, case)


def check_notes_conflict_and_recovery(tmp_path, monkeypatch, case):
    marker = f"<!-- docker-digest: {DIGEST} -->"
    initial = {"id": 12, "body": marker if case in {"retry", "removed"} else ""}
    latest = dict(initial, body="Edited notes")
    if case == "replaced":
        latest["id"] += 1
    if case in {"retry", "mismatch"}:
        latest["body"] += marker if case == "retry" else "<!-- docker-digest: other -->"
    changed = dict(latest, body="Another edit")
    reads = iter([latest, changed if case == "before" else latest, changed])
    writes = []
    monkeypatch.setattr(release, "read_release", lambda tag: next(reads))
    monkeypatch.setattr(release, "run", lambda *args: writes.append(args))
    if case == "retry":
        assert release.record_digest(TAG, initial, DIGEST, tmp_path) == latest
    else:
        with pytest.raises(ValueError):
            release.record_digest(TAG, initial, DIGEST, tmp_path)
    assert len(writes) == int(case == "after")


def test_workspace_identity_and_upgrade(tmp_path, monkeypatch):
    from opendirector_api.server import check_workspace, register_workspace

    workspace = tmp_path / "workspace"
    guard = tmp_path / "guard"
    workspace.mkdir()
    guard.mkdir()
    monkeypatch.setattr(Path, "is_mount", lambda path: path in {workspace, guard})
    with pytest.raises(ValueError, match="Missing catalog"):
        check_workspace(workspace, guard, True)
    check_workspace(workspace, guard, False)
    assert not any(workspace.iterdir()) and not any(guard.iterdir())
    check_workspace(workspace, guard, False)
    catalog = workspace / ".opendirector/catalog.sqlite3"
    catalog.parent.mkdir()
    catalog.touch()
    register_workspace(workspace, guard)
    check_workspace(workspace, guard, True)
    (workspace / ".opendirector-volume").unlink()
    with pytest.raises(ValueError, match="Workspace changed"):
        check_workspace(workspace, guard, False)
    assert not (workspace / ".opendirector-volume").exists()
