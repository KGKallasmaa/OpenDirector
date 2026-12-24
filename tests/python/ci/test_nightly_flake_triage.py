import importlib.util
import json
import math
import os
from pathlib import Path
import re
import subprocess
import sys
import time

import pytest
import yaml


pytestmark = [pytest.mark.cpu, pytest.mark.ready]
ROOT = Path(__file__).resolve().parents[3]
WORKFLOW = ROOT / '.github/workflows/nightly.yml'
SCRIPT = ROOT / 'scripts/nightly/flake_triage.py'


def load_jobs():
    return yaml.safe_load(WORKFLOW.read_text(encoding='utf-8'))['jobs']


def load_triage():
    spec = importlib.util.spec_from_file_location('flake_triage', SCRIPT)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def named_step(job, name):
    for step in job['steps']:
        if step.get('name') == name:
            return step
    raise AssertionError(f'step not found: {name}')


def write_markers(directory, values):
    directory.mkdir(parents=True, exist_ok=True)
    for name, value in values.items():
        (directory / name).write_text(f'{value}\n', encoding='utf-8')


def run_script(tmp_path, *, suite_outcome='success', rerun_outcome='skipped',
               watchlist_outcome='success', failed_tests=(), watchlist_lines=(),
               markers=None, setup_python_outcome=None, setup_media_outcome=None,
               setup_dependencies_outcome=None):
    tmp_path.mkdir(parents=True, exist_ok=True)
    timings_dir = tmp_path / 'timing'
    timings_dir.mkdir(exist_ok=True)
    if markers:
        write_markers(timings_dir, markers)
    failed_file = tmp_path / 'failed-tests.txt'
    if failed_tests:
        failed_file.write_text('\n'.join(failed_tests) + '\n', encoding='utf-8')
    watchlist_file = tmp_path / 'watchlist-results.txt'
    if watchlist_lines:
        watchlist_file.write_text('\n'.join(watchlist_lines) + '\n', encoding='utf-8')
    output = tmp_path / 'flake-report.json'
    summary = tmp_path / 'summary.md'
    github_output = tmp_path / 'github-output.txt'
    command = [
        sys.executable,
        str(SCRIPT),
        '--suite-outcome', suite_outcome,
        '--rerun-outcome', rerun_outcome,
        '--watchlist-outcome', watchlist_outcome,
        '--failed-tests', str(failed_file),
        '--watchlist-results', str(watchlist_file),
        '--timings-dir', str(timings_dir),
        '--sha', 'a' * 40,
        '--run-id', '123',
        '--output', str(output),
        '--summary', str(summary),
        '--github-output', str(github_output),
    ]
    if setup_python_outcome is not None:
        command.extend(['--setup-python-outcome', setup_python_outcome])
    if setup_media_outcome is not None:
        command.extend(['--setup-media-outcome', setup_media_outcome])
    if setup_dependencies_outcome is not None:
        command.extend(['--setup-dependencies-outcome', setup_dependencies_outcome])
    result = subprocess.run(
        command,
        cwd=ROOT,
        env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=10,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    return json.loads(output.read_text(encoding='utf-8')), summary.read_text(encoding='utf-8'), github_output.read_text(encoding='utf-8')


def test_nightly_triage_budget_bounds_suite_and_always_publishes_report():
    job = load_jobs()['pytest-flake-triage']
    assert job['timeout-minutes'] >= 60
    names = [step.get('name') for step in job['steps']]
    setup = named_step(job, 'Install locked dependencies')
    suite = named_step(job, 'Full Python suite')
    collect = named_step(job, 'Collect failed test ids')
    rerun = named_step(job, 'Rerun failed subset once')
    watchlist = named_step(job, 'Probe flaky watchlist')
    classify = named_step(job, 'Classify outcome and write flake report')
    markers = named_step(job, 'Mark report end and upload start')
    upload = named_step(job, 'Upload flake report')
    finalize = named_step(job, 'Finalize triage timing')
    budget_steps = {
        'suite': named_step(job, 'Plan suite budget'),
        'collect': named_step(job, 'Plan collect budget'),
        'rerun': named_step(job, 'Plan rerun budget'),
        'watchlist': named_step(job, 'Plan watchlist budget'),
    }

    assert suite['timeout-minutes'] < job['timeout-minutes']
    assert 'if' not in suite
    for phase, step in budget_steps.items():
        assert f'--budget-phase {phase}' in step['run']
        assert '--job-start' in step['run']
        assert '--github-output' in step['run']
    assert 'timeout ' in suite['run']
    assert 'steps.budget-suite.outputs.seconds' in suite['run']
    assert 'setup-end' in setup['run']
    assert 'suite-start' in suite['run'] and 'suite-exit' in suite['run']
    assert suite['run'].count('suite-end') >= 2
    assert "steps.budget-suite.outputs.enabled" in suite['run']
    assert "printf '124\\n'" in suite['run']
    assert 'timed_out=true' in suite['run']
    assert 'exit 124' in suite['run']
    assert '[ "$status" -eq 124 ]' in suite['run']
    assert '[ "$status" -eq 137 ]' in suite['run']
    assert 'steps.budget-collect.outputs.enabled' in collect['if']
    assert "steps.suite.outcome == 'failure'" in collect['if']
    assert "steps.suite.outputs.timed_out != 'true'" in collect['if']
    assert 'steps.budget-collect.outputs.seconds' in collect['run']
    assert '--lf --last-failed-no-failures=none' in collect['run']
    assert 'collect-start' in collect['run'] and 'collect-end' in collect['run']
    assert 'steps.budget-rerun.outputs.enabled' in rerun['if']
    assert "steps.suite.outcome == 'failure'" in rerun['if']
    assert "steps.suite.outputs.timed_out != 'true'" in rerun['if']
    assert 'steps.budget-rerun.outputs.seconds' in rerun['run']
    assert '--lf --last-failed-no-failures=none' in rerun['run']
    assert 'rerun-start' in rerun['run'] and 'rerun-end' in rerun['run']
    assert 'set +e' in rerun['run'] and 'status=$?' in rerun['run'] and 'exit "$status"' in rerun['run']
    assert 'steps.budget-watchlist.outputs.enabled' in watchlist['if']
    assert 'steps.budget-watchlist.outputs.seconds' in watchlist['run']
    assert 'watchlist-start' in watchlist['run'] and 'watchlist-end' in watchlist['run']
    assert classify['if'] == 'always()'
    assert markers['if'] == 'always()'
    assert 'report-end' in markers['run'] and 'upload-start' in markers['run']
    assert upload['if'] == 'always()'
    assert upload['with'] == {
        'name': 'flake-report',
        'path': 'flake-report.json',
    }
    assert finalize['if'] == 'always()'
    assert '--finalize' in finalize['run']
    assert '--timings-dir' in finalize['run']
    assert '--summary' in finalize['run']
    assert names.index('Mark report end and upload start') < names.index('Upload flake report')
    assert names.index('Upload flake report') < names.index('Finalize triage timing')
    assert 'scripts/nightly/flake_triage.py' in classify['run']
    assert '--timings-dir' in classify['run']
    assert '--output flake-report.json' in classify['run']
    assert 'report-start' in classify['run']


def test_preparation_steps_have_bounded_timeouts_and_record_setup_outcome():
    triage = load_triage()
    job = load_jobs()['pytest-flake-triage']
    python_setup = next(step for step in job['steps'] if step.get('id') == 'setup-python')
    media = named_step(job, 'Install media tools')
    dependencies = named_step(job, 'Install locked dependencies')
    classify = named_step(job, 'Classify outcome and write flake report')
    watchlist = named_step(job, 'Probe flaky watchlist')
    assert python_setup['uses'].startswith('actions/setup-python@')
    assert media['id'] == 'install-media'
    assert dependencies['id'] == 'install-dependencies'
    for step in (media, dependencies):
        assert 0 < step['timeout-minutes'] < job['timeout-minutes']
        assert 'setup-exit' in step['run']
        assert 'setup-end' in step['run']
        match = re.search(r'timeout --signal=TERM --kill-after=(\d+)s (\d+)s', step['run'])
        assert match is not None
        kill_after, inner_seconds = map(int, match.groups())
        outer_seconds = step['timeout-minutes'] * 60
        assert inner_seconds + kill_after < outer_seconds
    total_setup_seconds = (media['timeout-minutes'] + dependencies['timeout-minutes']) * 60
    assert total_setup_seconds + triage.REPORT_RESERVE_SECONDS < triage.JOB_TIMEOUT_SECONDS
    assert (total_setup_seconds + triage.REPORT_RESERVE_SECONDS
            + triage.PHASE_MINIMUMS['suite'] <= triage.JOB_TIMEOUT_SECONDS)
    assert '--setup-python-outcome' in classify['run']
    assert '--setup-media-outcome' in classify['run']
    assert '--setup-dependencies-outcome' in classify['run']
    assert "steps.install-media.outcome == 'success'" in watchlist['if']
    assert "steps.install-dependencies.outcome == 'success'" in watchlist['if']


def test_budget_planner_reserves_report_headroom_for_slow_setup_and_failure_path():
    triage = load_triage()
    assert triage.JOB_TIMEOUT_SECONDS == 3600
    assert triage.REPORT_RESERVE_SECONDS == 360
    assert triage.plan_phase('suite', 120) == {'enabled': True, 'seconds': 2400}
    assert triage.plan_phase('collect', 120) == {'enabled': True, 'seconds': 120}
    assert triage.plan_phase('rerun', 120) == {'enabled': True, 'seconds': 480}
    assert triage.plan_phase('watchlist', 120) == {'enabled': True, 'seconds': 240}

    slow_elapsed = 900
    suite = triage.plan_phase('suite', slow_elapsed)
    assert suite == {'enabled': True, 'seconds': 2310}
    slow_elapsed += suite['seconds'] + triage.PHASE_GRACE_SECONDS['suite']
    assert slow_elapsed + triage.REPORT_RESERVE_SECONDS == triage.JOB_TIMEOUT_SECONDS
    for phase in ('collect', 'rerun', 'watchlist'):
        assert triage.plan_phase(phase, slow_elapsed) == {'enabled': False, 'seconds': 0}

    failure_elapsed = 480
    suite = triage.plan_phase('suite', failure_elapsed)
    assert suite == {'enabled': True, 'seconds': 2400}
    failure_elapsed += suite['seconds'] + triage.PHASE_GRACE_SECONDS['suite']
    collect = triage.plan_phase('collect', failure_elapsed)
    assert collect == {'enabled': True, 'seconds': 120}
    failure_elapsed += collect['seconds'] + triage.PHASE_GRACE_SECONDS['collect']
    rerun = triage.plan_phase('rerun', failure_elapsed)
    assert rerun == {'enabled': True, 'seconds': 190}
    failure_elapsed += rerun['seconds'] + triage.PHASE_GRACE_SECONDS['rerun']
    assert triage.plan_phase('watchlist', failure_elapsed) == {'enabled': False, 'seconds': 0}
    assert failure_elapsed + triage.REPORT_RESERVE_SECONDS == triage.JOB_TIMEOUT_SECONDS

    assert triage.plan_phase('watchlist', 3600 - 360 - 10 - 59) == {'enabled': False, 'seconds': 0}
    assert triage.plan_phase('watchlist', 3600 - 360 - 10 - 60) == {'enabled': True, 'seconds': 60}


def test_static_step_timeouts_exceed_dynamic_caps_plus_kill_grace():
    triage = load_triage()
    job = load_jobs()['pytest-flake-triage']
    steps = {
        'suite': named_step(job, 'Full Python suite'),
        'collect': named_step(job, 'Collect failed test ids'),
        'rerun': named_step(job, 'Rerun failed subset once'),
        'watchlist': named_step(job, 'Probe flaky watchlist'),
    }
    for phase, step in steps.items():
        outer_seconds = step['timeout-minutes'] * 60
        dynamic_max = triage.PHASE_CAPS[phase] + triage.PHASE_GRACE_SECONDS[phase]
        assert outer_seconds > dynamic_max
        assert step['timeout-minutes'] < job['timeout-minutes']
        assert dynamic_max <= triage.JOB_TIMEOUT_SECONDS - triage.REPORT_RESERVE_SECONDS


def test_budget_cli_reads_job_start_marker_and_writes_outputs(tmp_path):
    marker = tmp_path / 'job-start'
    marker.write_text(f'{time.time() - 1000}\n', encoding='utf-8')
    github_output = tmp_path / 'github-output.txt'
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            '--budget-phase', 'suite',
            '--job-start', str(marker),
            '--github-output', str(github_output),
        ],
        cwd=ROOT,
        env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=10,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    data = json.loads(result.stdout)
    assert data['enabled'] is True
    assert 2200 <= data['seconds'] <= 2240
    assert github_output.read_text(encoding='utf-8') == f"enabled=true\nseconds={data['seconds']}\n"


@pytest.mark.parametrize(('suite_outcome', 'rerun_outcome', 'classification', 'rerun'), [
    ('success', 'skipped', 'pass', 'not-needed'),
    ('failure', 'success', 'flaky', 'pass'),
    ('failure', 'failure', 'fail', 'failure'),
    ('failure', 'timed_out', 'fail', 'timed_out'),
    ('timed_out', 'success', 'fail', 'not-needed'),
    ('cancelled', 'skipped', 'fail', 'not-needed'),
    ('skipped', 'skipped', 'skipped', 'not-needed'),
])
def test_classification_distinguishes_pass_flaky_failure_and_timeout(
        suite_outcome, rerun_outcome, classification, rerun):
    assert load_triage().classify(suite_outcome, rerun_outcome) == (classification, rerun)


def test_setup_outcome_detection_prefers_timeout_marker_and_step_outcomes(tmp_path):
    triage = load_triage()
    for code in ('124', '137'):
        directory = tmp_path / code
        write_markers(directory, {'setup-exit': code})
        assert triage.load_setup_outcome(directory) == 'timed_out'
    failed = tmp_path / 'failed'
    write_markers(failed, {'setup-exit': '1'})
    assert triage.load_setup_outcome(failed) == 'failure'
    ok = tmp_path / 'ok'
    write_markers(ok, {'setup-exit': '0'})
    assert triage.load_setup_outcome(ok) == 'success'
    missing = tmp_path / 'missing'
    missing.mkdir()
    assert triage.load_setup_outcome(missing) == 'unknown'
    assert triage.load_setup_outcome(missing, 'failure', 'skipped') == 'failure'
    assert triage.load_setup_outcome(missing, 'success', 'success') == 'success'
    assert triage.load_setup_outcome(missing, 'skipped', 'skipped') == 'skipped'
    assert triage.load_setup_outcome(ok, 'success', 'failure') == 'failure'
    assert triage.load_setup_outcome(missing, 'skipped', 'skipped', 'failure') == 'failure'
    assert triage.load_setup_outcome(directory, 'skipped', 'skipped', 'success') == 'timed_out'


@pytest.mark.parametrize('setup_outcome', ['failure', 'timed_out', 'cancelled'])
def test_setup_terminal_outcome_classifies_failure_even_when_suite_skipped(setup_outcome):
    triage = load_triage()
    assert triage.classify('skipped', 'skipped', setup_outcome) == ('fail', 'not-needed')
    assert triage.classify('success', 'skipped', setup_outcome) == ('fail', 'not-needed')


def test_setup_python_failure_without_marker_is_terminal_failure(tmp_path):
    data, summary, github_output = run_script(
        tmp_path,
        setup_python_outcome='failure',
        setup_media_outcome='skipped',
        setup_dependencies_outcome='skipped',
        suite_outcome='skipped',
        rerun_outcome='skipped',
        watchlist_outcome='skipped',
    )
    assert data['classification'] == 'fail'
    assert data['setupOutcome'] == 'failure'
    assert data['suiteOutcome'] == 'skipped'
    assert data['rerun'] == 'not-needed'
    assert data['watchlist'] == 'not-run'
    assert data['timings']['setupSeconds'] == 0.0
    assert 'Classification: **fail**' in summary
    assert 'Setup outcome: **failure**' in summary
    assert github_output.strip() == 'classification=fail'


@pytest.mark.parametrize('exit_code', ['124', '137'])
def test_setup_timeout_is_terminal_failure_with_setup_outcome(tmp_path, exit_code):
    now = time.time()
    base = now - 500
    data, summary, github_output = run_script(
        tmp_path,
        setup_media_outcome='failure',
        setup_dependencies_outcome='skipped',
        suite_outcome='skipped',
        rerun_outcome='skipped',
        watchlist_outcome='skipped',
        markers={
            'job-start': base,
            'setup-end': base + 450,
            'setup-exit': exit_code,
        },
    )
    assert data['classification'] == 'fail'
    assert data['setupOutcome'] == 'timed_out'
    assert data['suiteOutcome'] == 'skipped'
    assert data['rerun'] == 'not-needed'
    assert data['watchlist'] == 'not-run'
    assert data['timings']['setupSeconds'] == pytest.approx(450.0)
    assert data['timings']['suiteSeconds'] == 0.0
    assert 'Classification: **fail**' in summary
    assert 'Setup outcome: **timed_out**' in summary
    assert 'Suite outcome: **skipped**' in summary
    assert github_output.strip() == 'classification=fail'


def test_setup_failure_without_timeout_marker_is_terminal_failure(tmp_path):
    data, summary, github_output = run_script(
        tmp_path,
        setup_media_outcome='failure',
        setup_dependencies_outcome='skipped',
        suite_outcome='skipped',
        rerun_outcome='skipped',
        watchlist_outcome='skipped',
    )
    assert data['classification'] == 'fail'
    assert data['setupOutcome'] == 'failure'
    assert 'Setup outcome: **failure**' in summary
    assert github_output.strip() == 'classification=fail'


def test_short_install_deadline_still_produces_uploadable_flake_report(tmp_path):
    job = load_jobs()['pytest-flake-triage']
    upload = named_step(job, 'Upload flake report')
    assert upload['if'] == 'always()'
    assert upload['with'] == {'name': 'flake-report', 'path': 'flake-report.json'}

    timing = tmp_path / 'timing'
    timing.mkdir()
    (timing / 'job-start').write_text(f'{time.time() - 5}\n', encoding='utf-8')
    timeout_script = (
        'set +e\n'
        "timeout --signal=TERM --kill-after=1s 0.2s sh -c 'sleep 5'\n"
        'status=$?\n'
        'set -e\n'
        'printf \'%s\\n\' "$status" > "$1/setup-exit"\n'
        'date +%s.%N > "$1/setup-end"\n'
    )
    timed = subprocess.run(
        ['bash', '-c', timeout_script, 'bash', str(timing)],
        cwd=ROOT,
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=10,
    )
    assert timed.returncode == 0, timed.stdout + timed.stderr
    assert (timing / 'setup-exit').read_text(encoding='utf-8').strip() == '124'

    output = tmp_path / 'flake-report.json'
    summary = tmp_path / 'summary.md'
    github_output = tmp_path / 'github-output.txt'
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            '--setup-media-outcome', 'failure',
            '--setup-dependencies-outcome', 'skipped',
            '--suite-outcome', 'skipped',
            '--rerun-outcome', 'skipped',
            '--watchlist-outcome', 'skipped',
            '--timings-dir', str(timing),
            '--sha', 'a' * 40,
            '--run-id', '123',
            '--output', str(output),
            '--summary', str(summary),
            '--github-output', str(github_output),
        ],
        cwd=ROOT,
        env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=10,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    assert output.is_file()
    report = json.loads(output.read_text(encoding='utf-8'))
    assert report['classification'] == 'fail'
    assert report['setupOutcome'] == 'timed_out'
    assert report['suiteOutcome'] == 'skipped'
    assert report['rerun'] == 'not-needed'
    assert report['timings']['setupSeconds'] >= 5.0
    assert report['timings']['suiteSeconds'] == 0.0
    assert 'Classification: **fail**' in summary.read_text(encoding='utf-8')
    assert 'Setup outcome: **timed_out**' in summary.read_text(encoding='utf-8')
    assert github_output.read_text(encoding='utf-8').strip() == 'classification=fail'

    artifact = tmp_path / 'flake-report-artifact' / Path(upload['with']['path']).name
    artifact.parent.mkdir()
    artifact.write_bytes(output.read_bytes())
    assert json.loads(artifact.read_text(encoding='utf-8'))['setupOutcome'] == 'timed_out'


def test_pass_path_report_keeps_existing_fields_and_records_phase_timings(tmp_path):
    now = time.time()
    base = now - 100
    markers = {
        'job-start': base,
        'setup-end': base + 10,
        'suite-start': base + 10,
        'suite-end': base + 50,
        'watchlist-start': base + 55,
        'watchlist-end': base + 60,
    }
    data, summary, github_output = run_script(
        tmp_path,
        markers=markers,
        watchlist_lines=('run1=pass', 'run2=pass', 'run3=pass'),
    )
    assert data['sha'] == 'a' * 40
    assert data['runId'] == 123
    assert data['classification'] == 'pass'
    assert data['rerun'] == 'not-needed'
    assert data['watchlist'] == 'run1=pass run2=pass run3=pass'
    assert data['failedTests'] == []
    assert data['suiteOutcome'] == 'success'
    timings = data['timings']
    assert timings['setupSeconds'] == pytest.approx(10.0)
    assert timings['suiteSeconds'] == pytest.approx(40.0)
    assert timings['collectSeconds'] == 0.0
    assert timings['rerunSeconds'] == 0.0
    assert timings['watchlistSeconds'] == pytest.approx(5.0)
    assert timings['reportingPrepareSeconds'] >= 0.0
    assert timings['elapsedBeforeReportWriteSeconds'] >= 95.0
    assert 'reportingSeconds' not in timings
    assert 'totalSeconds' not in timings
    assert 'Classification: **pass**' in summary
    assert 'Phase timings before report write' in summary
    assert 'setup=10.00' in summary and 'suite=40.00' in summary
    assert 'collect=0.00' in summary and 'rerun=0.00' in summary
    assert 'watchlist=5.00' in summary
    assert 'reporting_prepare=' in summary and 'elapsed_before_write=' in summary
    assert github_output.strip() == 'classification=pass'


def test_failed_subset_rerun_pass_is_flaky_and_lists_failed_tests(tmp_path):
    now = time.time()
    base = now - 200
    markers = {
        'job-start': base,
        'setup-end': base + 10,
        'suite-start': base + 10,
        'suite-end': base + 60,
        'collect-start': base + 65,
        'collect-end': base + 70,
        'rerun-start': base + 75,
        'rerun-end': base + 90,
        'watchlist-start': base + 95,
        'watchlist-end': base + 98,
    }
    data, summary, github_output = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='success',
        failed_tests=('tests/a.py::test_a', 'tests/b.py::test_b[fail]'),
        watchlist_lines=('run1=pass', 'run2=fail', 'run3=pass'),
        markers=markers,
    )
    assert data['classification'] == 'flaky'
    assert data['rerun'] == 'pass'
    assert data['failedTests'] == ['tests/a.py::test_a', 'tests/b.py::test_b[fail]']
    assert data['watchlist'] == 'run1=pass run2=fail run3=pass'
    timings = data['timings']
    assert timings['setupSeconds'] == pytest.approx(10.0)
    assert timings['suiteSeconds'] == pytest.approx(50.0)
    assert timings['collectSeconds'] == pytest.approx(5.0)
    assert timings['rerunSeconds'] == pytest.approx(15.0)
    assert timings['watchlistSeconds'] == pytest.approx(3.0)
    assert 'Classification: **flaky**' in summary
    assert 'tests/a.py::test_a' in summary and 'tests/b.py::test_b[fail]' in summary
    assert github_output.strip() == 'classification=flaky'


def test_failed_subset_rerun_failure_stays_real_failure(tmp_path):
    data, summary, github_output = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='failure',
        failed_tests=('tests/a.py::test_real',),
        watchlist_lines=('run1=pass', 'run2=pass', 'run3=pass'),
    )
    assert data['classification'] == 'fail'
    assert data['rerun'] == 'failure'
    assert data['failedTests'] == ['tests/a.py::test_real']
    assert 'Classification: **fail**' in summary
    assert github_output.strip() == 'classification=fail'


@pytest.mark.parametrize('exit_code', ['124', '137'])
def test_suite_timeout_writes_terminal_failure_without_collecting(tmp_path, exit_code):
    now = time.time()
    base = now - 100
    markers = {
        'job-start': base,
        'setup-end': base + 10,
        'suite-start': base + 10,
        'suite-end': base + 50,
        'watchlist-start': base + 55,
        'watchlist-end': base + 60,
        'suite-exit': exit_code,
    }
    data, summary, github_output = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='success',
        watchlist_lines=('run1=pass', 'run2=pass', 'run3=pass'),
        markers=markers,
    )
    assert data['classification'] == 'fail'
    assert data['rerun'] == 'not-needed'
    assert data['suiteOutcome'] == 'timed_out'
    assert data['failedTests'] == []
    assert data['timings']['suiteSeconds'] == pytest.approx(40.0)
    assert data['timings']['collectSeconds'] == 0.0
    assert 'Classification: **fail**' in summary
    assert github_output.strip() == 'classification=fail'


def test_budget_disabled_suite_records_setup_timing_and_terminal_failure(tmp_path):
    now = time.time()
    base = now - 3150
    data, summary, github_output = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='skipped',
        watchlist_outcome='skipped',
        markers={
            'job-start': base,
            'setup-end': base + 3150,
            'suite-start': base + 3150,
            'suite-end': base + 3150,
            'suite-exit': '124',
        },
    )
    assert data['classification'] == 'fail'
    assert data['suiteOutcome'] == 'timed_out'
    assert data['rerun'] == 'not-needed'
    assert data['watchlist'] == 'not-run'
    assert data['timings']['setupSeconds'] >= 3145.0
    assert data['timings']['suiteSeconds'] == 0.0
    assert data['timings']['collectSeconds'] == 0.0
    assert data['timings']['rerunSeconds'] == 0.0
    assert data['timings']['watchlistSeconds'] == 0.0
    assert 'Classification: **fail**' in summary
    assert github_output.strip() == 'classification=fail'


def test_last_failed_none_does_not_select_tests_without_a_cache(tmp_path):
    def run_collect(directory, *extra):
        directory.mkdir()
        (directory / 'test_sample.py').write_text('def test_one():\n    pass\n', encoding='utf-8')
        return subprocess.run(
            [sys.executable, '-m', 'pytest', '--noconftest', '-q', '--rootdir', str(directory), *extra],
            cwd=directory,
            env={
                **os.environ,
                'PYTEST_DISABLE_PLUGIN_AUTOLOAD': '1',
                'PYTEST_ADDOPTS': '',
                'PYTHONIOENCODING': 'utf-8',
            },
            capture_output=True,
            text=True,
            encoding='utf-8',
            timeout=30,
        )

    default = run_collect(tmp_path / 'default', '--lf', '--collect-only')
    assert default.returncode == 0, default.stdout + default.stderr
    assert 'test_sample.py::test_one' in default.stdout

    none = run_collect(
        tmp_path / 'none', '--lf', '--last-failed-no-failures=none', '--collect-only')
    assert none.returncode == 5, none.stdout + none.stderr
    assert 'test_sample.py::test_one' not in none.stdout


def test_setup_start_without_end_is_incomplete_not_zero(tmp_path):
    now = time.time()
    base = now - 20
    data, summary, github_output = run_script(
        tmp_path,
        suite_outcome='skipped',
        rerun_outcome='skipped',
        watchlist_outcome='skipped',
        markers={'job-start': base},
    )
    timings = data['timings']
    assert data['classification'] == 'skipped'
    assert timings['setupSeconds'] is None
    assert timings['suiteSeconds'] == 0.0
    assert timings['collectSeconds'] == 0.0
    assert timings['rerunSeconds'] == 0.0
    assert timings['watchlistSeconds'] == 0.0
    assert timings['reportingPrepareSeconds'] >= 0.0
    assert timings['elapsedBeforeReportWriteSeconds'] >= 10.0
    assert 'setup=incomplete' in summary
    assert 'suite=0.00' in summary
    assert github_output.strip() == 'classification=skipped'


def test_started_phase_without_end_or_inverted_end_is_incomplete(tmp_path):
    now = time.time()
    base = now - 100
    markers = {
        'job-start': base,
        'setup-end': base + 5,
        'suite-start': base + 10,
        'collect-start': base + 20,
        'collect-end': base + 15,
        'rerun-start': base + 30,
        'watchlist-start': base + 40,
    }
    data, summary, _ = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='success',
        watchlist_outcome='timed_out',
        markers=markers,
    )
    timings = data['timings']
    assert timings['setupSeconds'] == pytest.approx(5.0)
    assert timings['suiteSeconds'] is None
    assert timings['collectSeconds'] is None
    assert timings['rerunSeconds'] is None
    assert timings['watchlistSeconds'] is None
    assert 'setup=5.00' in summary
    for label in ('suite', 'collect', 'rerun', 'watchlist'):
        assert f'{label}=incomplete' in summary


def test_phase_timings_use_explicit_end_markers_and_exclude_phase_gaps(tmp_path):
    now = time.time()
    base = now - 300
    markers = {
        'job-start': base,
        'setup-end': base + 10,
        'suite-start': base + 25,
        'suite-end': base + 85,
        'collect-start': base + 100,
        'collect-end': base + 105,
        'rerun-start': base + 130,
        'rerun-end': base + 150,
        'watchlist-start': base + 175,
        'watchlist-end': base + 180,
    }
    data, summary, _ = run_script(
        tmp_path,
        suite_outcome='failure',
        rerun_outcome='success',
        failed_tests=('tests/a.py::test_flaky',),
        watchlist_lines=('run1=pass', 'run2=pass', 'run3=pass'),
        markers=markers,
    )
    timings = data['timings']
    assert timings['setupSeconds'] == pytest.approx(10.0)
    assert timings['suiteSeconds'] == pytest.approx(60.0)
    assert timings['collectSeconds'] == pytest.approx(5.0)
    assert timings['rerunSeconds'] == pytest.approx(20.0)
    assert timings['watchlistSeconds'] == pytest.approx(5.0)
    assert timings['elapsedBeforeReportWriteSeconds'] >= 290.0
    assert 'setup=10.00' in summary and 'suite=60.00' in summary
    assert 'collect=5.00' in summary and 'rerun=20.00' in summary and 'watchlist=5.00' in summary


def test_watchlist_absent_and_timeout_report_terminal_values(tmp_path):
    data, _, _ = run_script(
        tmp_path / 'absent',
        watchlist_lines=('absent',),
    )
    assert data['watchlist'] == 'absent'

    now = time.time()
    base = now - 60
    data, summary, _ = run_script(
        tmp_path / 'partial',
        watchlist_outcome='timed_out',
        watchlist_lines=('run1=pass', 'run2=fail'),
        markers={
            'job-start': base,
            'setup-end': base + 1,
            'suite-start': base + 1,
            'suite-end': base + 5,
            'watchlist-start': base + 40,
        },
    )
    assert data['watchlist'] == 'run1=pass run2=fail incomplete'
    assert data['timings']['watchlistSeconds'] is None
    assert 'watchlist=incomplete' in summary
    assert math.isfinite(data['timings']['elapsedBeforeReportWriteSeconds'])


def test_finalize_timing_reads_post_upload_markers_and_appends_summary(tmp_path):
    triage = load_triage()
    timing = tmp_path / 'timing'
    write_markers(timing, {
        'job-start': 100,
        'report-start': 460,
        'report-end': 465,
        'upload-start': 465,
    })
    assert triage.finalize_timings(timing, 485) == {
        'reportStepSeconds': 5.0,
        'uploadSeconds': 20.0,
        'jobTotalSeconds': 385.0,
    }
    summary = tmp_path / 'summary.md'
    summary.write_text('existing\n', encoding='utf-8')
    result = subprocess.run(
        [
            sys.executable,
            str(SCRIPT),
            '--finalize',
            '--timings-dir', str(timing),
            '--summary', str(summary),
        ],
        cwd=ROOT,
        env={**os.environ, 'PYTHONIOENCODING': 'utf-8'},
        capture_output=True,
        text=True,
        encoding='utf-8',
        timeout=10,
    )
    assert result.returncode == 0, result.stdout + result.stderr
    text = summary.read_text(encoding='utf-8')
    assert text.startswith('existing\n')
    assert '## Python flake triage finalization' in text
    assert 'report_step=5.00' in text
    assert 'upload=' in text and 'job_total=' in text
