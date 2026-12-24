import argparse
import json
import time
from pathlib import Path


JOB_TIMEOUT_SECONDS = 3600
REPORT_RESERVE_SECONDS = 360
PHASE_CAPS = {"suite": 2400, "collect": 120, "rerun": 480, "watchlist": 240}
PHASE_MINIMUMS = {"suite": 60, "collect": 30, "rerun": 60, "watchlist": 60}
PHASE_GRACE_SECONDS = {"suite": 30, "collect": 10, "rerun": 10, "watchlist": 10}


def read_text(path):
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return ""


def read_epoch_file(path):
    if path is None:
        return None
    text = read_text(path).strip()
    if not text:
        return None
    try:
        return float(text.split()[0])
    except ValueError:
        return None


def read_marker(directory, name):
    if directory is None:
        return None
    return read_epoch_file(Path(directory) / name)


def elapsed_seconds(start, end):
    if start is None or end is None or end < start:
        return 0.0
    return round(end - start, 3)


def phase_elapsed_seconds(start, end):
    if start is None:
        return 0.0
    if end is None or end < start:
        return None
    return round(end - start, 3)


def load_setup_outcome(directory, media_outcome="", dependencies_outcome="", python_outcome=""):
    status_text = read_text(Path(directory) / "setup-exit").strip() if directory is not None else ""
    status = None
    if status_text:
        try:
            status = int(status_text.split()[0])
        except ValueError:
            status = None
    outcomes = {python_outcome, media_outcome, dependencies_outcome}
    if status in {124, 137}:
        return "timed_out"
    if status not in {None, 0}:
        return "failure"
    if "cancelled" in outcomes:
        return "cancelled"
    if "failure" in outcomes:
        return "failure"
    if status == 0:
        return "success"
    if "success" in outcomes and outcomes <= {"success", ""}:
        return "success"
    if "skipped" in outcomes:
        return "skipped"
    return "unknown"


def plan_phase(phase, elapsed_seconds, *, job_timeout_seconds=JOB_TIMEOUT_SECONDS,
               reserve_seconds=REPORT_RESERVE_SECONDS):
    remaining = (job_timeout_seconds - reserve_seconds - max(0.0, elapsed_seconds)
                 - PHASE_GRACE_SECONDS[phase])
    seconds = min(PHASE_CAPS[phase], max(0, int(remaining)))
    enabled = seconds >= PHASE_MINIMUMS[phase]
    return {"enabled": enabled, "seconds": seconds if enabled else 0}


def load_timings(directory, report_started_at, report_finished_at):
    report_marker = read_marker(directory, "report-start")
    reporting_start = report_marker if report_marker is not None else report_started_at
    job_start = read_marker(directory, "job-start")
    setup_end = read_marker(directory, "setup-end")
    suite_start = read_marker(directory, "suite-start")
    suite_end = read_marker(directory, "suite-end")
    collect_start = read_marker(directory, "collect-start")
    collect_end = read_marker(directory, "collect-end")
    rerun_start = read_marker(directory, "rerun-start")
    rerun_end = read_marker(directory, "rerun-end")
    watchlist_start = read_marker(directory, "watchlist-start")
    watchlist_end = read_marker(directory, "watchlist-end")
    timings = {
        "setupSeconds": phase_elapsed_seconds(job_start, setup_end),
        "suiteSeconds": phase_elapsed_seconds(suite_start, suite_end),
        "collectSeconds": phase_elapsed_seconds(collect_start, collect_end),
        "rerunSeconds": phase_elapsed_seconds(rerun_start, rerun_end),
        "watchlistSeconds": phase_elapsed_seconds(watchlist_start, watchlist_end),
        "reportingPrepareSeconds": elapsed_seconds(reporting_start, report_finished_at),
    }
    if job_start is not None:
        timings["elapsedBeforeReportWriteSeconds"] = elapsed_seconds(job_start, report_finished_at)
    else:
        timings["elapsedBeforeReportWriteSeconds"] = round(
            sum(value for value in timings.values() if isinstance(value, (int, float))), 3)
    return timings


def finalize_timings(directory, now):
    job_start = read_marker(directory, "job-start")
    report_start = read_marker(directory, "report-start")
    report_end = read_marker(directory, "report-end")
    upload_start = read_marker(directory, "upload-start")
    return {
        "reportStepSeconds": elapsed_seconds(report_start, report_end),
        "uploadSeconds": elapsed_seconds(upload_start, now),
        "jobTotalSeconds": elapsed_seconds(job_start, now),
    }


def classify(suite_outcome, rerun_outcome, setup_outcome="unknown"):
    if setup_outcome in {"failure", "timed_out", "cancelled"}:
        return "fail", "not-needed"
    if suite_outcome == "success":
        return "pass", "not-needed"
    if suite_outcome == "failure":
        if rerun_outcome == "success":
            return "flaky", "pass"
        return "fail", rerun_outcome or "unknown"
    if suite_outcome in {"timed_out", "cancelled"}:
        return "fail", "not-needed"
    return "skipped", "not-needed"


def read_failed_tests(path):
    if path is None:
        return []
    text = read_text(path)
    return [line for line in text.splitlines() if line]


def format_watchlist(path, outcome):
    if path is not None and Path(path).is_file():
        lines = [line.strip() for line in read_text(path).splitlines() if line.strip()]
        if lines == ["absent"]:
            return "absent"
        if lines:
            value = " ".join(lines)
            if outcome not in {"success", ""} and len(lines) < 3:
                value = value + " incomplete"
            return value
        if outcome == "success":
            return "absent"
    if outcome == "skipped":
        return "not-run"
    if outcome not in {"success", ""}:
        return "incomplete"
    return "unknown"


def build_report(*, sha, run_id, suite_outcome, rerun_outcome, watchlist, failed_tests, timings,
                 setup_outcome="unknown"):
    classification, rerun = classify(suite_outcome, rerun_outcome, setup_outcome)
    return {
        "sha": sha,
        "runId": run_id,
        "classification": classification,
        "rerun": rerun,
        "watchlist": watchlist,
        "failedTests": list(failed_tests),
        "setupOutcome": setup_outcome,
        "suiteOutcome": suite_outcome,
        "timings": timings,
    }


def format_elapsed(value):
    if value is None:
        return "incomplete"
    return f"{value:.2f}"


def format_summary(report):
    timings = report["timings"]
    lines = [
        "## Python flake triage",
        "",
        f"- Classification: **{report['classification']}**",
        f"- Setup outcome: **{report['setupOutcome']}**",
        f"- Suite outcome: **{report['suiteOutcome']}**",
        f"- Rerun of failed subset: {report['rerun']}",
        f"- Watchlist (3 runs): {report['watchlist']}",
        (
            "- Phase timings before report write (seconds): "
            f"setup={format_elapsed(timings['setupSeconds'])}, "
            f"suite={format_elapsed(timings['suiteSeconds'])}, "
            f"collect={format_elapsed(timings['collectSeconds'])}, "
            f"rerun={format_elapsed(timings['rerunSeconds'])}, "
            f"watchlist={format_elapsed(timings['watchlistSeconds'])}, "
            f"reporting_prepare={format_elapsed(timings['reportingPrepareSeconds'])}, "
            f"elapsed_before_write={format_elapsed(timings['elapsedBeforeReportWriteSeconds'])}"
        ),
    ]
    if report["failedTests"]:
        lines.extend(["- Failed tests:", "", "```", *report["failedTests"], "```"])
    return "\n".join(lines) + "\n"


def format_final_summary(timings):
    return (
        "\n## Python flake triage finalization\n\n"
        "- Post-upload timings (seconds): "
        f"report_step={timings['reportStepSeconds']:.2f}, "
        f"upload={timings['uploadSeconds']:.2f}, "
        f"job_total={timings['jobTotalSeconds']:.2f}\n"
    )


def main(argv=None):
    parser = argparse.ArgumentParser()
    parser.add_argument("--setup-python-outcome", default="")
    parser.add_argument("--setup-media-outcome", default="")
    parser.add_argument("--setup-dependencies-outcome", default="")
    parser.add_argument("--suite-outcome", default="")
    parser.add_argument("--rerun-outcome", default="")
    parser.add_argument("--watchlist-outcome", default="")
    parser.add_argument("--failed-tests", type=Path)
    parser.add_argument("--watchlist-results", type=Path)
    parser.add_argument("--timings-dir", type=Path)
    parser.add_argument("--budget-phase", choices=sorted(PHASE_CAPS))
    parser.add_argument("--job-start", type=Path)
    parser.add_argument("--finalize", action="store_true")
    parser.add_argument("--sha", default="")
    parser.add_argument("--run-id", default="0")
    parser.add_argument("--output", type=Path)
    parser.add_argument("--summary", type=Path)
    parser.add_argument("--github-output", type=Path)
    args = parser.parse_args(argv)
    if args.budget_phase:
        started = read_epoch_file(args.job_start)
        elapsed = max(0.0, time.time() - started) if started is not None else 0.0
        plan = plan_phase(args.budget_phase, elapsed)
        if args.github_output is not None:
            with args.github_output.open("a", encoding="utf-8") as output:
                output.write(f"enabled={'true' if plan['enabled'] else 'false'}\n")
                output.write(f"seconds={plan['seconds']}\n")
        print(json.dumps(plan))
        return 0
    if args.finalize:
        timings = finalize_timings(args.timings_dir, time.time())
        if args.summary is not None:
            with args.summary.open("a", encoding="utf-8") as output:
                output.write(format_final_summary(timings))
        print(json.dumps(timings))
        return 0
    if args.output is None:
        parser.error("--output is required")
    report_started_at = time.time()
    suite_outcome = args.suite_outcome
    if suite_outcome == "failure" and args.timings_dir is not None:
        if read_text(args.timings_dir / "suite-exit").strip() in {"124", "137"}:
            suite_outcome = "timed_out"
    try:
        run_id = int(args.run_id)
    except ValueError:
        run_id = 0
    failed_tests = read_failed_tests(args.failed_tests)
    watchlist = format_watchlist(args.watchlist_results, args.watchlist_outcome)
    timings = load_timings(args.timings_dir, report_started_at, time.time())
    setup_outcome = load_setup_outcome(
        args.timings_dir,
        args.setup_media_outcome,
        args.setup_dependencies_outcome,
        args.setup_python_outcome,
    )
    report = build_report(
        sha=args.sha,
        run_id=run_id,
        suite_outcome=suite_outcome,
        rerun_outcome=args.rerun_outcome,
        watchlist=watchlist,
        failed_tests=failed_tests,
        timings=timings,
        setup_outcome=setup_outcome,
    )
    args.output.write_text(json.dumps(report, indent=2) + "\n", encoding="utf-8")
    if args.summary is not None:
        with args.summary.open("a", encoding="utf-8") as output:
            output.write(format_summary(report))
    if args.github_output is not None:
        with args.github_output.open("a", encoding="utf-8") as output:
            output.write(f"classification={report['classification']}\n")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
