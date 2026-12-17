from __future__ import annotations

import base64
from io import BytesIO
import json
import math
from pathlib import Path
import shutil
import struct
import subprocess
import threading
import time
import wave

from PIL import Image
import pytest

from opendirector.application.motion import motion_web_render as mwr
from opendirector.application.motion.motion_web_render import (
    compile_motion_audio_plan,
    find_chrome_binary,
    find_ffmpeg_binary,
    motion_web_render_manager,
    validate_required_render_media,
)
from opendirector.domain.projects import ProjectError

pytestmark = pytest.mark.cpu


def _make_png_bytes() -> bytes:
    buf = BytesIO()
    Image.new("RGB", (64, 64), (20, 60, 120)).save(buf, format="PNG")
    return buf.getvalue()


def _make_wav_bytes(*, duration: float = 0.8, freq: float = 440.0, sample_rate: int = 8000) -> bytes:
    buf = BytesIO()
    with wave.open(buf, "wb") as wav:
        wav.setnchannels(1)
        wav.setsampwidth(2)
        wav.setframerate(sample_rate)
        frames = bytearray()
        total = int(duration * sample_rate)
        for idx in range(total):
            value = int(12000 * math.sin(2.0 * math.pi * freq * idx / sample_rate))
            frames.extend(struct.pack("<h", value))
        wav.writeframes(bytes(frames))
    return buf.getvalue()


def _make_wav_data_url() -> str:
    return "data:audio/wav;base64," + base64.b64encode(_make_wav_bytes()).decode("ascii")


def _minimal_web() -> dict:
    return {
        "version": 1,
        "baseWidth": 160,
        "baseHeight": 128,
        "theme": {"background": "#000000", "accentColor": "#FFFFFF", "textColor": "#FFFFFF"},
        "html": (
            '<div data-clip-id="bg" data-track="motion" data-start="0" data-end="1" '
            'style="position:absolute;inset:0;background:#112233;"></div>'
        ),
        "css": "",
        "script": "",
        "overrides": {},
    }


def _silent_video_web() -> dict:
    web = _minimal_web()
    web["html"] = (
        '<div data-clip-id="vid" data-track="video" data-media-kind="video" '
        'data-start="0" data-end="1" style="position:absolute;inset:0;">'
        '<video data-media-index="0" muted playsinline></video></div>'
    )
    return web


def _silent_video_binding() -> dict:
    return {
        "id": "vid-1",
        "kind": "video",
        "title": "silent video",
        "src": "data:video/mp4;base64,AAAA",
    }


def _install_fake_export(monkeypatch: pytest.MonkeyPatch) -> tuple[list, list]:
    created_chromes: list = []
    created_procs: list = []
    png_b64 = base64.b64encode(_make_png_bytes()).decode("ascii")

    class _FakeChrome:
        def __init__(self, chrome_bin: str, width: int, height: int, *, cancel_event=None) -> None:
            self.session_id = "fake-session"
            self.closed = False
            created_chromes.append(self)

        def start(self) -> None:
            return None

        def configure_network_policy(self, **kwargs: object) -> None:
            return None

        def send(self, method: str, params: dict | None = None, session_id: str | None = None) -> dict:
            if method == "Page.captureScreenshot":
                return {"data": png_b64}
            if method == "Runtime.evaluate":
                return {"result": {"value": True}}
            return {"result": {}}

        def pump_events(self, timeout: float = 0.0) -> None:
            return None

        def close(self) -> None:
            self.closed = True

    class _FakeStdin:
        def __init__(self) -> None:
            self.data = bytearray()
            self.closed = False

        def write(self, data: bytes) -> int:
            if self.closed:
                raise ValueError("stdin closed")
            self.data.extend(data)
            return len(data)

        def close(self) -> None:
            self.closed = True

    class _FakePopen:
        def __init__(self, cmd: list[str], **kwargs: object) -> None:
            self.cmd = list(cmd)
            self.stdin = _FakeStdin()
            self.stdout = None
            self.stderr = None
            self.returncode: int | None = 0
            Path(self.cmd[-1]).write_bytes(b"\x00\x00\x00\x18ftypmp42fake-mp4")
            created_procs.append(self)

        def wait(self, timeout: float | None = None) -> int:
            self.returncode = 0
            return 0

        def poll(self) -> int | None:
            return self.returncode

    monkeypatch.setattr(mwr, "find_chrome_binary", lambda: "/fake/chrome")
    monkeypatch.setattr(mwr, "find_ffmpeg_binary", lambda: "/fake/ffmpeg")
    monkeypatch.setattr(mwr, "_ChromePipeSession", _FakeChrome)
    monkeypatch.setattr(mwr.subprocess, "Popen", _FakePopen)
    return created_chromes, created_procs


def _wait_job(job_id: str, *, timeout: float = 15.0) -> dict:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        with motion_web_render_manager._lock:
            job = motion_web_render_manager._jobs.get(job_id)
        if job is None:
            raise AssertionError(f"render job {job_id} disappeared")
        if job["status"] in {"done", "failed", "cancelled"}:
            done_event = job.get("doneEvent")
            if isinstance(done_event, threading.Event):
                done_event.wait(timeout=max(0.1, deadline - time.monotonic()))
            return motion_web_render_manager.get_status(job_id)
        time.sleep(0.02)
    raise AssertionError(f"render job {job_id} did not finish in {timeout}s")


def _discard_job(job_id: str) -> None:
    try:
        motion_web_render_manager.cancel_job(job_id)
    except Exception:
        pass
    with motion_web_render_manager._lock:
        job = motion_web_render_manager._jobs.pop(job_id, None)
    if job and job.get("tmpDir"):
        shutil.rmtree(job["tmpDir"], ignore_errors=True)


def _unavailable_audio_bindings() -> list[dict]:
    return [
        {
            "id": "bgm-missing",
            "kind": "audio",
            "title": "BGM",
            "src": "file:///private/secret/bgm.mp3",
            "available": False,
            "missingReason": "unsafe_media_source",
        },
        {
            "id": "bgm-empty",
            "kind": "audio",
            "title": "Empty",
            "src": "   ",
            "available": True,
        },
        {
            "id": "bgm-ok",
            "kind": "audio",
            "title": "OK",
            "src": "/fonts/bgm.wav",
            "available": True,
        },
    ]


def test_validate_required_render_media_includes_missing_audio_bindings() -> None:
    missing = validate_required_render_media(
        web=_minimal_web(),
        resolved_bindings=_unavailable_audio_bindings(),
        duration=4.0,
    )
    assert [(item["kind"], item["clipId"], item["ref"], item["reason"]) for item in missing] == [
        ("audio", "bgm-missing", "slot:bgm-missing", "unsafe_media_source"),
        ("audio", "bgm-empty", "slot:bgm-empty", "missing_source"),
    ]
    rendered = json.dumps(missing, ensure_ascii=False)
    assert "file://" not in rendered
    assert "secret" not in rendered
    assert "/fonts/" not in rendered


def test_validate_audio_volume_threshold_matches_audio_plan() -> None:
    bindings = _unavailable_audio_bindings()
    assert validate_required_render_media(
        web=_minimal_web(),
        resolved_bindings=bindings,
        duration=4.0,
        audio_volume=0.0,
    ) == []
    assert validate_required_render_media(
        web=_minimal_web(),
        resolved_bindings=bindings,
        duration=4.0,
        audio_volume=0.001,
    ) == []
    missing = validate_required_render_media(
        web=_minimal_web(),
        resolved_bindings=bindings,
        duration=4.0,
        audio_volume=0.0011,
    )
    assert [item["clipId"] for item in missing] == ["bgm-missing", "bgm-empty"]
    assert compile_motion_audio_plan(
        web=_minimal_web(),
        resolved_bindings=[bindings[2]],
        duration=4.0,
        audio_volume=0.0,
    ) == []


def test_compile_motion_audio_plan_rejects_unavailable_audio_when_enabled() -> None:
    bindings = _unavailable_audio_bindings()
    with pytest.raises(ProjectError) as excinfo:
        compile_motion_audio_plan(
            web=_minimal_web(),
            resolved_bindings=bindings,
            duration=4.0,
            audio_volume=1.0,
        )
    assert excinfo.value.code == "motion_media_missing"
    assert excinfo.value.status == 422
    assert "secret" not in str(excinfo.value)
    assert "file://" not in str(excinfo.value)
    assert compile_motion_audio_plan(
        web=_minimal_web(),
        resolved_bindings=bindings,
        duration=4.0,
        audio_volume=0.0,
    ) == []


def test_start_job_rejects_unavailable_audio_with_motion_media_missing(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    class _CrashChrome:
        def __init__(self, *args: object, **kwargs: object) -> None:
            self.session_id = "fake"

        def start(self) -> None:
            raise RuntimeError("render worker must not start with invalid audio")

        def close(self) -> None:
            return None

    monkeypatch.setattr(mwr, "find_chrome_binary", lambda: "/fake/chrome")
    monkeypatch.setattr(mwr, "find_ffmpeg_binary", lambda: "/fake/ffmpeg")
    monkeypatch.setattr(mwr, "_ChromePipeSession", _CrashChrome)

    started = None
    raised: ProjectError | None = None
    try:
        started = motion_web_render_manager.start_job(
            web=_minimal_web(),
            width=160,
            height=128,
            fps=1,
            duration=0.5,
            media_bindings=[],
            audio_sources=[
                {
                    "id": "bgm-bad",
                    "kind": "audio",
                    "title": "BGM",
                    "src": "file:///private/secret/bgm.mp3",
                }
            ],
            audio_volume=1.0,
            video_audio_volume=1.0,
            base_url=None,
        )
    except ProjectError as exc:
        raised = exc
    finally:
        if started is not None:
            _discard_job(started["jobId"])

    assert raised is not None, "unavailable audio must fail before starting a render job"
    assert raised.code == "motion_media_missing"
    assert raised.status == 422
    assert "bgm-bad" in str(raised)
    assert "file://" not in str(raised)
    assert "secret/bgm.mp3" not in str(raised)


def test_audio_volume_zero_does_not_block_export_with_unavailable_audio(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    started = motion_web_render_manager.start_job(
        web=_minimal_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[],
        audio_sources=[
            {
                "id": "bgm-missing",
                "kind": "audio",
                "title": "BGM",
                "src": "blob:http://127.0.0.1/dead",
            }
        ],
        audio_volume=0.0,
        video_audio_volume=0.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "done", status
        assert status["errorCode"] is None
        assert len(procs) == 1
        cmd = procs[0].cmd
        assert "pipe:0" in cmd
        assert "[aout]" not in cmd
        assert "-c:a" not in cmd
    finally:
        _discard_job(job_id)


@pytest.mark.parametrize("failure_mode", ["returns_none", "raises", "no_audio_stream", "probe_error"])
def test_worker_audio_materialization_failure_fails_with_motion_media_missing(
    monkeypatch: pytest.MonkeyPatch,
    failure_mode: str,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    if failure_mode == "returns_none":
        monkeypatch.setattr(mwr, "_materialize_audio_source", lambda *args, **kwargs: None)
    elif failure_mode == "raises":

        def _raise_materialize(*args: object, **kwargs: object) -> None:
            raise RuntimeError("corrupt audio at /private/secret/local/bgm.bin")

        monkeypatch.setattr(mwr, "_materialize_audio_source", _raise_materialize)
    elif failure_mode == "probe_error":

        def _raise_probe(*args: object, **kwargs: object) -> None:
            raise RuntimeError("ffprobe failed at /private/secret/local/bgm.bin")

        monkeypatch.setattr(mwr, "_file_has_audio_stream", _raise_probe)
    else:
        monkeypatch.setattr(mwr, "_file_has_audio_stream", lambda *args, **kwargs: False)

    started = motion_web_render_manager.start_job(
        web=_minimal_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[],
        audio_sources=[
            {
                "id": "bgm-1",
                "kind": "audio",
                "title": "BGM",
                "src": "data:audio/mpeg;base64,AAAA",
            }
        ],
        audio_volume=1.0,
        video_audio_volume=0.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "failed", status
        assert status["errorCode"] == "motion_media_missing"
        assert "private/secret" not in str(status.get("error") or "")
        assert procs == []
    finally:
        _discard_job(job_id)


def test_silent_video_clip_exports_when_video_has_no_audio_stream(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    monkeypatch.setattr(mwr, "_file_has_audio_stream", lambda *args, **kwargs: False)

    started = motion_web_render_manager.start_job(
        web=_silent_video_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[_silent_video_binding()],
        audio_sources=[_silent_video_binding()],
        audio_volume=1.0,
        video_audio_volume=1.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "done", status
        assert status["errorCode"] is None
        assert len(procs) == 1
        cmd = procs[0].cmd
        assert "[aout]" not in cmd
        assert "-c:a" not in cmd
    finally:
        _discard_job(job_id)


@pytest.mark.parametrize("materialization_result", ["returns_none", "missing_file"])
def test_video_materialization_failure_fails_explicitly(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    materialization_result: str,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    if materialization_result == "returns_none":
        monkeypatch.setattr(mwr, "_materialize_audio_source", lambda *args, **kwargs: None)
    else:
        missing_path = tmp_path / "missing-video.mp4"
        monkeypatch.setattr(mwr, "_materialize_audio_source", lambda *args, **kwargs: missing_path)
        monkeypatch.setattr(mwr, "_file_has_audio_stream", lambda *args, **kwargs: False)

    started = motion_web_render_manager.start_job(
        web=_silent_video_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[_silent_video_binding()],
        audio_sources=[_silent_video_binding()],
        audio_volume=1.0,
        video_audio_volume=1.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "failed", status
        assert status["errorCode"] == "motion_media_missing"
        assert procs == []
    finally:
        _discard_job(job_id)


def test_video_audio_probe_failure_fails_explicitly(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    fake_ffprobe = tmp_path / "ffprobe"
    fake_ffprobe.write_text("", encoding="utf-8")
    monkeypatch.setattr(mwr, "find_ffmpeg_binary", lambda: str(tmp_path / "ffmpeg"))

    orig_which = shutil.which
    monkeypatch.setattr(
        mwr.shutil,
        "which",
        lambda name: None if name == "ffprobe" else orig_which(name),
    )

    class _ProbeFailure:
        returncode = 1
        stdout = ""
        stderr = "Invalid data found when processing input"

    orig_run = subprocess.run
    probe_calls: list[list[str]] = []

    def _fake_run(args: list[str], *arg: object, **kwargs: object) -> object:
        if args and str(args[0]).endswith("ffprobe"):
            probe_calls.append(list(args))
            return _ProbeFailure()
        return orig_run(args, *arg, **kwargs)

    monkeypatch.setattr(mwr.subprocess, "run", _fake_run)

    started = motion_web_render_manager.start_job(
        web=_silent_video_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[_silent_video_binding()],
        audio_sources=[_silent_video_binding()],
        audio_volume=1.0,
        video_audio_volume=1.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "failed", status
        assert status["errorCode"] == "motion_media_missing"
        assert probe_calls
        assert procs == []
    finally:
        _discard_job(job_id)


def test_video_audio_materialization_exception_preserves_generic_render_failure(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _chromes, _procs = _install_fake_export(monkeypatch)

    def _raise_materialize(*args: object, **kwargs: object) -> None:
        raise RuntimeError("video materialization failed")

    monkeypatch.setattr(mwr, "_materialize_audio_source", _raise_materialize)
    started = motion_web_render_manager.start_job(
        web=_silent_video_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[_silent_video_binding()],
        audio_sources=[_silent_video_binding()],
        audio_volume=1.0,
        video_audio_volume=1.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "failed", status
        assert status["errorCode"] == "motion_render_failed"
        assert status["errorCode"] != "motion_media_missing"
    finally:
        _discard_job(job_id)


def test_silent_video_and_bgm_export_keeps_bgm_audio(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    monkeypatch.setattr(
        mwr,
        "_file_has_audio_stream",
        lambda _ffmpeg_bin, path: path.suffix == ".wav",
    )
    monkeypatch.setattr(mwr, "_probe_audio_duration", lambda *args, **kwargs: 2.0)

    started = motion_web_render_manager.start_job(
        web=_silent_video_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[_silent_video_binding()],
        audio_sources=[
            {"id": "bgm-1", "kind": "audio", "title": "BGM", "src": _make_wav_data_url()},
            _silent_video_binding(),
        ],
        audio_volume=1.0,
        video_audio_volume=1.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "done", status
        assert status["errorCode"] is None
        assert len(procs) == 1
        cmd = procs[0].cmd
        assert cmd.count("-i") == 2, cmd
        assert any(str(arg).endswith(".wav") for arg in cmd), cmd
        assert not any("aud-" in str(arg) and str(arg).endswith(".mp4") for arg in cmd), cmd
        assert "[aout]" in cmd
        assert "-c:a" in cmd
        assert "aac" in cmd
    finally:
        _discard_job(job_id)


def test_successful_bgm_export_schedules_audio_input_and_maps_audio_out(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _chromes, procs = _install_fake_export(monkeypatch)
    monkeypatch.setattr(mwr, "_file_has_audio_stream", lambda *args, **kwargs: True)
    monkeypatch.setattr(mwr, "_probe_audio_duration", lambda *args, **kwargs: 2.0)

    started = motion_web_render_manager.start_job(
        web=_minimal_web(),
        width=160,
        height=128,
        fps=1,
        duration=0.5,
        media_bindings=[],
        audio_sources=[
            {
                "id": "bgm-1",
                "kind": "audio",
                "title": "BGM",
                "src": _make_wav_data_url(),
            }
        ],
        audio_volume=1.0,
        video_audio_volume=0.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id)
        assert status["status"] == "done", status
        assert status["errorCode"] is None
        assert len(procs) == 1
        cmd = procs[0].cmd
        assert cmd.count("-i") == 2, cmd
        audio_inputs = [arg for arg in cmd if str(arg).endswith((".wav", ".mp3", ".bin", ".m4a"))]
        assert audio_inputs, cmd
        assert "-filter_complex" in cmd
        assert "[aout]" in cmd
        assert "-c:a" in cmd
        assert "aac" in cmd
    finally:
        _discard_job(job_id)


def test_real_bgm_export_contains_audio_stream() -> None:
    try:
        find_chrome_binary()
        ffmpeg_bin = find_ffmpeg_binary()
    except ProjectError:
        pytest.skip("Chrome or FFmpeg unavailable")

    started = motion_web_render_manager.start_job(
        web=_minimal_web(),
        width=160,
        height=128,
        fps=2,
        duration=0.6,
        media_bindings=[],
        audio_sources=[
            {
                "id": "bgm-1",
                "kind": "audio",
                "title": "BGM",
                "src": _make_wav_data_url(),
            }
        ],
        audio_volume=1.0,
        video_audio_volume=0.0,
        base_url=None,
    )
    job_id = started["jobId"]
    try:
        status = _wait_job(job_id, timeout=45.0)
        assert status["status"] == "done", status
        assert status["errorCode"] is None
        out_path = motion_web_render_manager.get_video_path(job_id)
        ffprobe_bin = shutil.which("ffprobe") or str(Path(ffmpeg_bin).with_name("ffprobe"))
        audio_probe = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-select_streams",
                "a",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "csv=p=0",
                str(out_path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert "audio" in audio_probe.stdout, audio_probe.stderr
        video_probe = subprocess.run(
            [
                ffprobe_bin,
                "-v",
                "error",
                "-select_streams",
                "v",
                "-show_entries",
                "stream=codec_type",
                "-of",
                "csv=p=0",
                str(out_path),
            ],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
        assert "video" in video_probe.stdout, video_probe.stderr
        decoded = subprocess.run(
            [
                ffmpeg_bin,
                "-v",
                "error",
                "-t",
                "0.3",
                "-i",
                str(out_path),
                "-map",
                "0:a:0",
                "-ac",
                "1",
                "-ar",
                "8000",
                "-f",
                "s16le",
                "pipe:1",
            ],
            capture_output=True,
            timeout=15,
            check=True,
        )
        raw = decoded.stdout
        assert len(raw) >= 2
        samples = struct.unpack(f"<{len(raw) // 2}h", raw[: len(raw) // 2 * 2])
        assert max(abs(v) for v in samples) > 100
    finally:
        _discard_job(job_id)
