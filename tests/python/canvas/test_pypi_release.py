import hashlib
import http.client
import io
import json
import runpy
import subprocess
import sys
from pathlib import Path
from urllib.error import HTTPError, URLError

import pytest
import yaml

from scripts.ci import pypi_release, release_ref, release_wheel_hashes


pytestmark = [pytest.mark.cpu, pytest.mark.ready]
ROOT = Path(__file__).resolve().parents[3]


def make_wheels_case(tmp_path):
    checksums = {}
    for platform in pypi_release.PLATFORMS:
        filename = f"opendirector-0.1.8-py3-none-{platform}.whl"
        content = platform.encode()
        digest = hashlib.sha256(content).hexdigest()
        (tmp_path / filename).write_bytes(content)
        (tmp_path / f"{filename}.sha256").write_text(f"{digest} *{filename}\n")
        checksums[filename] = digest
    return tmp_path, checksums


@pytest.fixture
def wheels(tmp_path):
    return make_wheels_case(tmp_path)


def serve_index(monkeypatch, published):
    def open_request(request, timeout):
        assert timeout == 15
        assert request.full_url.endswith("/pypi/opendirector/0.1.8/json")
        if published:
            return io.BytesIO(json.dumps({"urls": list(published.values())}).encode())
        raise HTTPError(request.full_url, 404, "Not Found", {}, None)

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)


class FakeTime:
    def __init__(self):
        self.now = 0.0
        self.sleeps = []

    def monotonic(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


def install_fake_time(monkeypatch):
    fake = FakeTime()
    monkeypatch.setattr(pypi_release.time, "monotonic", fake.monotonic)
    monkeypatch.setattr(pypi_release.time, "sleep", fake.sleep)
    return fake


class SlowResponse(io.BytesIO):
    def __init__(self, body, fake_time, delay):
        super().__init__(body)
        self.fake_time = fake_time
        self.delay = delay

    def read(self, *args):
        self.fake_time.now += self.delay
        return super().read(*args)


class FailingReadResponse:
    def __init__(self, error, fake_time=None, delay=0):
        self.error = error
        self.fake_time = fake_time
        self.delay = delay

    def __enter__(self):
        return self

    def __exit__(self, *args):
        return False

    def read(self, *args):
        if self.fake_time is not None:
            self.fake_time.now += self.delay
        raise self.error


def entry(name, digest, **fields):
    return {"filename": name, "digests": {"sha256": digest}, **fields}


def test_first_upload_then_skip_identical_retry(tmp_path_factory):
    for index, endpoint in [
        ("testpypi", "https://test.pypi.org/legacy/"),
        ("pypi", "https://upload.pypi.org/legacy/"),
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            wheels = make_wheels_case(tmp_path)
            check_first_upload_then_skip_identical_retry(wheels, monkeypatch, index, endpoint)


def check_first_upload_then_skip_identical_retry(wheels, monkeypatch, index, endpoint):
    directory, checksums = wheels
    published = {}
    uploads = []
    serve_index(monkeypatch, published)

    def upload(args, check):
        assert check
        assert args[args.index("--repository-url") + 1] == endpoint
        filenames = [Path(path).name for path in args[args.index("--repository-url") + 2:]]
        uploads.append(filenames)
        published.update({name: entry(name, checksums[name]) for name in filenames})

    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish(index, "0.1.8", directory, verified_hashes=checksums)
    pypi_release.publish(index, "0.1.8", directory, verified_hashes=checksums)
    assert uploads == [sorted(checksums)]


def test_partial_upload_only_retries_missing_wheels(wheels, monkeypatch):
    directory, checksums = wheels
    existing, digest = next(iter(checksums.items()))
    published = {existing: entry(existing, digest)}
    serve_index(monkeypatch, published)

    def upload(args, check):
        names = {Path(path).name for path in args[args.index("--repository-url") + 2:]}
        assert names == checksums.keys() - {existing}
        published.update({name: entry(name, checksums[name]) for name in names})

    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish("pypi", "0.1.8", directory, verified_hashes=checksums)


def test_publish_waits_for_delayed_404_and_partial_json(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    filenames = list(checksums)
    uploads = []

    def open_request(request, timeout):
        assert timeout == 15
        assert request.full_url.endswith("/pypi/opendirector/0.1.8/json")
        if fake_time.now < 30:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        visible = filenames if fake_time.now >= 120 else filenames[:1]
        return io.BytesIO(json.dumps({
            "urls": [entry(name, checksums[name]) for name in visible],
        }).encode())

    def upload(args, check):
        assert check
        uploads.append([Path(path).name for path in args[args.index("--repository-url") + 2:]])

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish("testpypi", "0.1.8", directory)
    assert uploads == [sorted(checksums)]
    assert fake_time.now >= 120
    assert fake_time.sleeps[0] == pypi_release.VERIFY_INITIAL_DELAY_SECONDS
    assert max(fake_time.sleeps) <= pypi_release.VERIFY_MAX_DELAY_SECONDS


def test_publish_timeout_lists_missing_wheels_after_final_check(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)

    def open_request(request, timeout):
        assert timeout == 15
        raise HTTPError(request.full_url, 404, "Not Found", {}, None)

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", lambda *args, **kwargs: None)
    with pytest.raises(ValueError) as caught:
        pypi_release.publish("testpypi", "0.1.8", directory)
    message = str(caught.value)
    assert "Timed out verifying the release wheels on https://test.pypi.org" in message
    for filename in checksums:
        assert filename in message
    assert fake_time.now == pypi_release.VERIFY_TIMEOUT_SECONDS


def test_publish_succeeds_when_slow_complete_body_crosses_poll_deadline(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    state = {"uploaded": False, "upload_time": None}

    def open_request(request, timeout):
        assert timeout == 15
        if not state["uploaded"]:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        body = json.dumps({
            "urls": [entry(name, checksums[name]) for name in checksums],
        }).encode()
        return SlowResponse(body, fake_time, pypi_release.VERIFY_TIMEOUT_SECONDS + 30)

    def upload(args, check):
        state["uploaded"] = True
        state["upload_time"] = fake_time.now

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish("testpypi", "0.1.8", directory)
    assert fake_time.now - state["upload_time"] > pypi_release.VERIFY_TIMEOUT_SECONDS


@pytest.mark.parametrize("failure", [
    "url-timeout", "read-timeout", "incomplete-read", "truncated-json", "invalid-json",
])
def test_publish_retries_transient_metadata_read_errors(wheels, monkeypatch, failure):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    state = {"uploaded": False, "failures": 0}

    def open_request(request, timeout):
        assert timeout == 15
        if not state["uploaded"]:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        if state["failures"] < 2:
            state["failures"] += 1
            if failure == "url-timeout":
                raise URLError(TimeoutError("metadata request timed out"))
            if failure == "read-timeout":
                return FailingReadResponse(TimeoutError("metadata body read timed out"))
            if failure == "incomplete-read":
                return FailingReadResponse(http.client.IncompleteRead(b'{"urls": ['))
            if failure == "truncated-json":
                return io.BytesIO(b'{"urls": [')
            return io.BytesIO(b"not json")
        return io.BytesIO(json.dumps({
            "urls": [entry(name, checksums[name]) for name in checksums],
        }).encode())

    def upload(args, check):
        state["uploaded"] = True

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish("testpypi", "0.1.8", directory)
    assert state["failures"] == 2
    assert fake_time.now > 0


def test_publish_retry_waits_for_delayed_json_after_partial_preflight(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    filenames = list(checksums)
    state = {"uploaded": False, "upload_time": None}
    uploads = []

    def open_request(request, timeout):
        assert timeout == 15
        assert request.full_url.endswith("/pypi/opendirector/0.1.8/json")
        if not state["uploaded"]:
            visible = filenames[:1]
        elif fake_time.now < state["upload_time"] + 30:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        elif fake_time.now < state["upload_time"] + 120:
            visible = filenames[:1]
        else:
            visible = filenames
        return io.BytesIO(json.dumps({
            "urls": [entry(name, checksums[name]) for name in visible],
        }).encode())

    def upload(args, check):
        assert check
        names = [Path(path).name for path in args[args.index("--repository-url") + 2:]]
        uploads.append(names)
        state["uploaded"] = True
        state["upload_time"] = fake_time.now

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    pypi_release.publish("testpypi", "0.1.8", directory)
    assert uploads == [sorted(filenames[1:])]
    assert fake_time.now >= state["upload_time"] + 120


def test_publish_partial_then_slow_body_timeout_lists_remaining_wheels(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    filenames = list(checksums)
    state = {"uploaded": False, "polls": 0}

    def open_request(request, timeout):
        assert timeout == 15
        if not state["uploaded"]:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        state["polls"] += 1
        if state["polls"] == 1:
            return io.BytesIO(json.dumps({
                "urls": [entry(filenames[0], checksums[filenames[0]])],
            }).encode())
        return FailingReadResponse(
            TimeoutError("slow metadata body never completed"),
            fake_time,
            pypi_release.VERIFY_TIMEOUT_SECONDS + 30,
        )

    def upload(args, check):
        state["uploaded"] = True

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    with pytest.raises(ValueError) as caught:
        pypi_release.publish("testpypi", "0.1.8", directory)
    message = str(caught.value)
    assert "Timed out verifying the release wheels on https://test.pypi.org" in message
    assert filenames[0] not in message
    for filename in filenames[1:]:
        assert filename in message
    assert fake_time.now > pypi_release.VERIFY_TIMEOUT_SECONDS


def test_publish_preflight_metadata_error_is_not_retried(wheels, monkeypatch):
    directory, checksums = wheels
    install_fake_time(monkeypatch)

    def open_request(request, timeout):
        assert timeout == 15
        raise TimeoutError("metadata preflight timed out")

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(
        pypi_release.subprocess, "run", lambda *args, **kwargs: pytest.fail("upload must not run after preflight error"),
    )
    with pytest.raises(TimeoutError):
        pypi_release.publish("testpypi", "0.1.8", directory)


def test_publish_does_not_retry_non_404_http_error_during_verification(wheels, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    state = {"uploaded": False}

    def open_request(request, timeout):
        assert timeout == 15
        if not state["uploaded"]:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        raise HTTPError(request.full_url, 503, "Service Unavailable", {}, None)

    def upload(args, check):
        state["uploaded"] = True

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(pypi_release.subprocess, "run", upload)
    with pytest.raises(HTTPError) as caught:
        pypi_release.publish("testpypi", "0.1.8", directory)
    assert caught.value.code == 503
    assert fake_time.sleeps == []


def test_verify_only_waits_for_delayed_json_propagation(wheels, tmp_path, monkeypatch):
    directory, checksums = wheels
    fake_time = install_fake_time(monkeypatch)
    filenames = list(checksums)

    def open_request(request, timeout):
        assert timeout == 15
        assert request.full_url.endswith("/pypi/opendirector/0.1.8/json")
        if fake_time.now < 60:
            raise HTTPError(request.full_url, 404, "Not Found", {}, None)
        visible = filenames if fake_time.now >= 120 else filenames[:1]
        return io.BytesIO(json.dumps({
            "urls": [entry(name, checksums[name]) for name in visible],
        }).encode())

    monkeypatch.setattr(pypi_release.urllib.request, "urlopen", open_request)
    monkeypatch.setattr(
        pypi_release.subprocess, "run", lambda *args, **kwargs: pytest.fail("verification attempted to upload"),
    )
    script = ROOT / "scripts/ci/pypi_release.py"
    output = tmp_path / "github-output"
    monkeypatch.setattr(sys, "argv", [
        str(script), "testpypi", "0.1.8", str(directory), "--verify-only", "--github-output", str(output),
    ])
    runpy.run_path(str(script), run_name="__main__")
    assert fake_time.now >= 120
    name, manifest = output.read_text().strip().split("=", 1)
    assert name == "wheel-hashes"
    assert json.loads(manifest) == checksums


def test_stop_before_any_upload_on_conflict(tmp_path_factory):
    for problem in ["damaged", "missing", "conflict", "yanked"]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            wheels = make_wheels_case(tmp_path)
            check_stop_before_any_upload_on_conflict(wheels, monkeypatch, problem)


def check_stop_before_any_upload_on_conflict(wheels, monkeypatch, problem):
    directory, checksums = wheels
    filename, digest = next(iter(checksums.items()))
    published = {}
    if problem == "damaged":
        (directory / filename).write_bytes(b"damaged wheel")
    elif problem == "missing":
        (directory / filename).unlink()
    elif problem == "conflict":
        published[filename] = entry(filename, "f" * 64)
    else:
        published[filename] = entry(filename, digest, yanked=True)
    serve_index(monkeypatch, published)

    def unexpected_upload(*args, **kwargs):
        pytest.fail("upload must wait until the entire wheel set passes preflight")

    monkeypatch.setattr(pypi_release.subprocess, "run", unexpected_upload)
    with pytest.raises(ValueError):
        pypi_release.publish("pypi", "0.1.8", directory, verified_hashes=checksums)


def test_staged_wheel_verification_never_uploads(tmp_path_factory):
    for missing_wheel in [False, True]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            tmp_path = tmp_path_factory.mktemp('case')
            wheels = make_wheels_case(tmp_path)
            check_staged_wheel_verification_never_uploads(wheels, monkeypatch, tmp_path, missing_wheel)


def check_staged_wheel_verification_never_uploads(wheels, monkeypatch, tmp_path, missing_wheel):
    directory, checksums = wheels
    install_fake_time(monkeypatch)
    published = {name: entry(name, digest) for name, digest in checksums.items()}
    if missing_wheel:
        published.pop(next(iter(published)))
    serve_index(monkeypatch, published)
    monkeypatch.setattr(
        pypi_release.subprocess, "run", lambda *args, **kwargs: pytest.fail("verification attempted to upload"),
    )
    script = ROOT / "scripts/ci/pypi_release.py"
    output = tmp_path / "github-output"
    monkeypatch.setattr(sys, "argv", [
        str(script), "testpypi", "0.1.8", str(directory), "--verify-only", "--github-output", str(output),
    ])
    if missing_wheel:
        with pytest.raises(SystemExit, match="2"):
            runpy.run_path(str(script), run_name="__main__")
        assert not output.exists()
    else:
        runpy.run_path(str(script), run_name="__main__")
        name, manifest = output.read_text().strip().split("=", 1)
        assert name == "wheel-hashes"
        assert json.loads(manifest) == checksums


def test_production_rejects_replaced_wheel_and_its_new_local_checksum(tmp_path_factory):
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        wheels = make_wheels_case(tmp_path)
        check_production_rejects_replaced_wheel_and_its_new_local_checksum(wheels, monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        tmp_path = tmp_path_factory.mktemp('case')
        wheels = make_wheels_case(tmp_path)
        check_production_requires_verified_hashes(wheels, monkeypatch)


def check_production_rejects_replaced_wheel_and_its_new_local_checksum(wheels, monkeypatch):
    directory, verified_hashes = wheels
    filename = next(iter(verified_hashes))
    replacement = b"replacement with a valid local checksum"
    (directory / filename).write_bytes(replacement)
    (directory / f"{filename}.sha256").write_text(f"{hashlib.sha256(replacement).hexdigest()} *{filename}\n")
    monkeypatch.setattr(
        pypi_release, "missing_wheels", lambda *args: pytest.fail("publication checked the index before the manifest"),
    )
    with pytest.raises(ValueError, match="verified TestPyPI hashes"):
        pypi_release.publish("pypi", "0.1.8", directory, verified_hashes=verified_hashes)


def check_production_requires_verified_hashes(wheels, monkeypatch):
    directory, _ = wheels
    monkeypatch.setattr(
        pypi_release, "missing_wheels", lambda *args: pytest.fail("publication checked the index before the manifest"),
    )
    with pytest.raises(ValueError, match="verified TestPyPI hashes"):
        pypi_release.publish("pypi", "0.1.8", directory)


def test_attachment_requires_the_exact_verified_wheel_set(tmp_path_factory):
    for change in [None, "missing", "extra", "replaced"]:
        tmp_path = tmp_path_factory.mktemp('case')
        wheels = make_wheels_case(tmp_path)
        directory, verified_hashes = wheels
        filename = next(iter(verified_hashes))
        if change == "missing":
            (directory / filename).unlink()
        elif change == "extra":
            (directory / "extra.whl").write_bytes(b"extra")
        elif change == "replaced":
            (directory / filename).write_bytes(b"replaced")
        if change:
            with pytest.raises(ValueError, match="verified TestPyPI hashes"):
                release_wheel_hashes.verify_wheels(directory, verified_hashes)
        else:
            release_wheel_hashes.verify_wheels(directory, verified_hashes)


def test_install_smoke_accepts_one_verified_wheel(wheels):
    directory, verified_hashes = wheels
    filename = next(iter(verified_hashes))
    wheel = directory / filename
    with pytest.raises(ValueError, match="verified TestPyPI hashes"):
        release_wheel_hashes.verify_wheels(directory, verified_hashes, single=True)
    for other in verified_hashes.keys() - {filename}:
        (directory / other).unlink()
    release_wheel_hashes.verify_wheels(directory, verified_hashes, single=True)
    wheel.write_bytes(b"replaced")
    with pytest.raises(ValueError, match="verified TestPyPI hashes"):
        release_wheel_hashes.verify_wheels(directory, verified_hashes, single=True)


def make_source_run_case(monkeypatch):
    run = {
        "path": ".github/workflows/desktop-release.yml",
        "event": "push",
        "status": "completed",
        "head_branch": "v0.1.8",
        "head_sha": "1" * 40,
        "run_attempt": 2,
    }
    endpoint = "repos/ThinkFlowLab/OpenDirector/actions/runs/42"
    jobs = [
        {"name": name, "conclusion": "success"}
        for name in ("installers / macos", "installers / windows", "wheels / release-ref", "wheels / testpypi")
    ]

    def github(command, *, text):
        if command == ["gh", "api", endpoint]:
            return json.dumps(run)
        assert command == ["gh", "api", "--paginate", "--slurp", f"{endpoint}/attempts/2/jobs"]
        return json.dumps([{"jobs": jobs[:2]}, {"jobs": jobs[2:]}])

    monkeypatch.setattr(release_ref.subprocess, "check_output", github)
    return run, jobs


@pytest.fixture
def source_run(monkeypatch):
    return make_source_run_case(monkeypatch)


def test_recovery_accepts_the_original_staged_tag_run(source_run):
    release_ref.verify_source_run("42", "v0.1.8", "1" * 40)


def test_recovery_rejects_a_different_source_run():
    for field, value in [
        ("path", ".github/workflows/ci.yml"),
        ("event", "workflow_dispatch"),
        ("status", "in_progress"),
        ("head_branch", "v0.1.9"),
        ("head_sha", "2" * 40),
    ]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            source_run = make_source_run_case(monkeypatch)
            run, _ = source_run
            run[field] = value
            with pytest.raises(ValueError, match="exact tag and commit"):
                release_ref.verify_source_run("42", "v0.1.8", "1" * 40)


def test_recovery_requires_successful_staging_and_installers():
    for job_index in range(4):
        with pytest.MonkeyPatch.context() as monkeypatch:
            source_run = make_source_run_case(monkeypatch)
            _, jobs = source_run
            jobs[job_index]["conclusion"] = "failure"
            with pytest.raises(ValueError, match="missing successful jobs"):
                release_ref.verify_source_run("42", "v0.1.8", "1" * 40)


def test_release_recovery_requires_official_main():
    env = {
        "GITHUB_REPOSITORY": "ThinkFlowLab/OpenDirector",
        "GITHUB_EVENT_NAME": "workflow_dispatch",
        "GITHUB_REF": "refs/heads/contributor-branch",
    }
    with pytest.raises(ValueError, match="dispatched from main"):
        release_ref.release_version("v0.1.8", "42", env)


def test_release_smoke_creates_venv_in_runner_temp():
    for runner_os, runner_temp, expected in [
        ("Windows", r"D:\a\runner temp", "D:/a/runner temp/wheel-venv"),
        ("Linux", "/tmp/runner temp", "/tmp/runner temp/wheel-venv"),
    ]:
        workflow = yaml.safe_load((ROOT / ".github/workflows/pypi-wheels.yml").read_text(encoding="utf-8"))
        steps = workflow["jobs"]["verify"]["steps"]
        step = next(step for step in steps if step.get("name") ==
                    "Install the verified TestPyPI wheel and run the isolated smoke test")
        capture = "python() { printf '%s\\n' \"$@\"; exit; }\n"
        result = subprocess.run(
            ["bash", "-e", "-c", capture + step["run"]],
            env={"RUNNER_OS": runner_os, "RUNNER_TEMP": runner_temp},
            check=True, capture_output=True, text=True,
        )
        assert result.stdout.splitlines() == ["-m", "venv", expected]
