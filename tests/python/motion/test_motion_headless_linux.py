from __future__ import annotations

import asyncio
import base64
from io import BytesIO
import inspect
import json
import re
import shutil
import subprocess
from pathlib import Path
import time
from types import SimpleNamespace
import urllib.parse
import urllib.request

from fastapi.testclient import TestClient
from PIL import Image
import pytest

pytestmark = pytest.mark.cpu

from opendirector.application.motion import motion_web_render as mwr
from opendirector.application.motion.motion_web_render import (
    build_web_motion_render_html,
    inspect_web_motion_frames,
    render_web_motion_mp4_sync,
)
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.localization import ENGLISH_BY_CODE, localized_error
from opendirector_api.main import create_app
from opendirector_api.motion import _CHINESE_MOTION_ERROR_BY_CODE


def _chinese_web(*, script: str = "") -> dict:
    return {
        "version": 1,
        "baseWidth": 640,
        "baseHeight": 360,
        "theme": {"background": "#000000", "textColor": "#FFFFFF"},
        "html": (
            '<h1 data-clip-id="title" data-track="text" data-start="0" data-enter="none" '
            'style="position:absolute;left:0;top:0;width:640px;font-size:90px;color:#fff;">中文测试导出</h1>'
        ),
        "css": "",
        "script": script,
        "overrides": {},
    }


def _web_for_text(text: str) -> dict:
    web = _chinese_web()
    web["html"] = (
        '<h1 data-clip-id="title" data-track="text" data-start="0" data-enter="none" '
        "style=\"position:absolute;left:0;top:0;width:640px;font-size:90px;color:#fff;"
        f"font-family:'Noto Sans CJK SC',sans-serif;\">{text}</h1>"
    )
    return web


def _webgl_web() -> dict:
    return {
        "version": 1,
        "baseWidth": 320,
        "baseHeight": 180,
        "theme": {"background": "#000000", "textColor": "#FFFFFF"},
        "html": (
            '<canvas data-clip-id="gl" data-track="motion" data-start="0" data-enter="none" '
            'style="position:absolute;left:0;top:0;width:320px;height:180px"></canvas>'
        ),
        "css": "",
        "script": (
            "const c = ctx.clip('gl'); const gl = c && c.getContext('webgl');"
            " if (gl) { gl.clearColor(0.2, 0.4, 0.6, 1); gl.clear(gl.COLOR_BUFFER_BIT); }"
        ),
        "overrides": {},
    }


def _require_chrome_and_ffmpeg() -> tuple[str, str]:
    try:
        return mwr.find_chrome_binary(), mwr.find_ffmpeg_binary()
    except ProjectError:
        pytest.skip("Local Chrome or FFmpeg not available")


def _write_no_cjk_fontconfig(tmp_path: Path) -> Path:
    candidates = [
        Path("/usr/share/fonts/truetype/liberation"),
        Path("/usr/share/fonts/truetype/dejavu"),
        Path("/usr/share/fonts/opentype/urw-base35"),
        Path("/usr/share/fonts/truetype/freefont"),
    ]
    font_path: Path | None = None
    for directory in candidates:
        if not directory.is_dir():
            continue
        for pattern in ("*.ttf", "*.otf"):
            matches = sorted(directory.glob(pattern))
            if matches:
                font_path = matches[0]
                break
        if font_path is not None:
            break
    if font_path is None:
        for path in sorted(Path("/usr/share/fonts").rglob("*")):
            lowered = path.name.lower()
            if path.suffix.lower() not in {".ttf", ".otf"}:
                continue
            if "cjk" in lowered or "noto" in lowered:
                continue
            font_path = path
            break
    if font_path is None:
        pytest.skip("No non-CJK system font available to isolate fontconfig")
    fonts_dir = tmp_path / "only-latin-fonts"
    fonts_dir.mkdir(parents=True, exist_ok=True)
    shutil.copy2(font_path, fonts_dir / font_path.name)
    conf = tmp_path / "no-cjk-fonts.conf"
    conf.write_text(
        '<?xml version="1.0"?>\n'
        '<!DOCTYPE fontconfig SYSTEM "fonts.dtd">\n'
        "<fontconfig>\n"
        f"  <dir>{fonts_dir}</dir>\n"
        f"  <cachedir>{tmp_path / 'fontconfig-cache'}</cachedir>\n"
        "</fontconfig>\n",
        encoding="utf-8",
    )
    return conf


def test_render_html_and_studio_preview_embed_bundled_noto_font() -> None:
    repo = Path(__file__).resolve().parents[3]
    css_source = (
        repo / "packages/core/src/opendirector/application/motion/motion_runtime/motion-runtime-base.css"
    ).read_text(encoding="utf-8")
    srcdoc_source = (
        repo / "apps/web/src/features/motion/motionWebSrcdoc.ts"
    ).read_text(encoding="utf-8")
    expected_unicode_range = (
        "unicode-range: U+2E80-2EFF, U+2F00-2FDF, U+3000-303F, U+3040-309F, U+30A0-30FF, "
        "U+3100-312F, U+3130-318F, U+31A0-31BF, U+31C0-31EF, U+31F0-31FF, U+3200-32FF, "
        "U+3300-33FF, U+3400-4DBF, U+4E00-9FFF, U+A960-A97F, U+AC00-D7AF, U+D7B0-D7FF, "
        "U+F900-FAFF, U+FE30-FE4F, U+FF00-FFEF, U+20000-2FA1F;"
    )
    assert '@font-face' in css_source
    assert 'font-family: "Noto Sans CJK SC"' in css_source
    assert "__NOTO_FONT_URL__" in css_source
    assert expected_unicode_range in css_source
    assert "/fonts/NotoSansCJKsc-Regular.otf" in srcdoc_source
    assert "__NOTO_FONT_URL__" in srcdoc_source

    bundle_path = mwr.resolve_bundled_static_file("fonts/NotoSansCJKsc-Regular.otf")
    assert bundle_path is not None and bundle_path.is_file()
    assert bundle_path.name == "NotoSansCJKsc-Regular.otf"

    file_html = build_web_motion_render_html(
        web=_chinese_web(),
        duration=1.0,
        fps=10,
        media_bindings=[],
        base_url=None,
    )
    assert "__NOTO_FONT_URL__" not in file_html
    assert "__PIXEL_FONT_URL__" not in file_html
    assert 'font-family: "Noto Sans CJK SC"' in file_html
    assert expected_unicode_range in file_html
    noto_match = re.search(
        r'font-family: "Noto Sans CJK SC";\s*src: url\("([^"]+)"\) format\("opentype"\)',
        file_html,
    )
    assert noto_match is not None
    noto_url = noto_match.group(1)
    assert noto_url.startswith("file://")
    parsed = urllib.parse.urlsplit(noto_url)
    noto_path = Path(urllib.request.url2pathname(urllib.parse.unquote(parsed.path)))
    assert noto_path == bundle_path
    assert mwr._is_allowed_file_uri(noto_url, mwr._default_allowed_file_roots())
    assert '"Noto Sans CJK SC"' in file_html.split("function resolveFontStack", 1)[1]

    http_html = build_web_motion_render_html(
        web=_chinese_web(),
        duration=1.0,
        fps=10,
        media_bindings=[],
        base_url="http://127.0.0.1:18000",
    )
    assert "__NOTO_FONT_URL__" not in http_html
    assert 'src: url("http://127.0.0.1:18000/fonts/NotoSansCJKsc-Regular.otf") format("opentype")' in http_html
    assert expected_unicode_range in http_html
    assert "font-src data: http://127.0.0.1:18000;" in http_html


def test_render_page_loads_bundled_cjk_font_only_for_cjk_text(tmp_path: Path) -> None:
    chrome_bin, _ = _require_chrome_and_ffmpeg()
    pages = [
        ("Hello World", "unloaded"),
        ("中文测试导出", "loaded"),
        ("日本語テスト", "loaded"),
        ("한국어 테스트", "loaded"),
    ]
    chrome = mwr._ChromePipeSession(chrome_bin, 640, 360)
    try:
        chrome.start()
        chrome.send("Network.enable", {}, chrome.session_id)
        chrome.configure_network_policy(
            base_url=None,
            headers={},
            allowed_file_roots=mwr._default_allowed_file_roots((tmp_path,)),
        )
        for index, (text, expected_noto_status) in enumerate(pages):
            page = tmp_path / f"page-{index}.html"
            page.write_text(
                build_web_motion_render_html(
                    web=_web_for_text(text),
                    duration=1.0,
                    fps=10,
                    media_bindings=[],
                    base_url=None,
                ),
                encoding="utf-8",
            )
            chrome.send("Page.navigate", {"url": page.as_uri()}, chrome.session_id)
            deadline = time.monotonic() + 10.0
            while True:
                ready = chrome.send(
                    "Runtime.evaluate",
                    {
                        "expression": (
                            "document.readyState === 'complete' && Boolean(window.__OD_MOTION__) "
                            "&& document.querySelector('[data-clip-id=\"title\"]')?.textContent === "
                            + json.dumps(text)
                        ),
                        "returnByValue": True,
                    },
                    chrome.session_id,
                )
                if ready.get("result", {}).get("value") is True:
                    break
                if time.monotonic() >= deadline:
                    raise AssertionError(f"Render page did not load for {text!r}")
                chrome.pump_events(0.05)
            fonts = chrome.send(
                "Runtime.evaluate",
                {
                    "expression": (
                        "document.fonts.ready.then(() => Object.fromEntries("
                        "Array.from(document.fonts).map(f => [f.family, f.status])))"
                    ),
                    "awaitPromise": True,
                    "returnByValue": True,
                },
                chrome.session_id,
            )
            statuses = fonts.get("result", {}).get("value")
            assert isinstance(statuses, dict)
            assert statuses.get("Noto Sans CJK SC") == expected_noto_status, statuses
    finally:
        chrome.close()


def test_inspect_default_deadline_uses_existing_maximum_cap() -> None:
    default = inspect.signature(inspect_web_motion_frames).parameters["deadline_seconds"].default
    assert default == 30.0


def test_source_checkout_api_serves_bundled_font_for_http_render_pages(tmp_path: Path) -> None:
    client = TestClient(create_app(LocalProjects(tmp_path / "data")))
    response = client.get("/fonts/NotoSansCJKsc-Regular.otf")
    assert response.status_code == 200
    assert response.headers.get("content-type", "").startswith("font/otf")
    assert len(response.content) > 1_000_000
    assert response.headers.get("access-control-allow-origin") == "*"
    assert client.get("/fonts/%2e%2e/package.json").status_code == 404


def test_linux_chrome_args_keep_unsafe_swiftshader_off_by_default() -> None:
    default_linux = mwr._chrome_platform_args(platform_name="linux", no_sandbox=False)
    assert "--no-sandbox" in default_linux
    assert "--disable-dev-shm-usage" in default_linux
    assert "--disable-gpu" in default_linux
    assert "--enable-unsafe-swiftshader" not in default_linux

    explicit_linux = mwr._chrome_platform_args(
        platform_name="linux", no_sandbox=False, allow_software_webgl=True
    )
    assert "--no-sandbox" in explicit_linux
    assert "--disable-dev-shm-usage" in explicit_linux
    assert "--disable-gpu" in explicit_linux
    assert "--enable-unsafe-swiftshader" in explicit_linux

    assert "--enable-unsafe-swiftshader" not in mwr._chrome_platform_args(
        platform_name="darwin", no_sandbox=False, allow_software_webgl=True
    )
    sandbox_override = mwr._chrome_platform_args(
        platform_name="darwin", no_sandbox=True, allow_software_webgl=True
    )
    assert "--enable-unsafe-swiftshader" in sandbox_override


def test_chrome_session_enforces_deployment_env_and_explicit_opt_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    chrome_bin, _ = _require_chrome_and_ffmpeg()

    def _start_args(*, allow_software_webgl: bool, env_value: str | None) -> list[str]:
        if env_value is None:
            monkeypatch.delenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", raising=False)
        else:
            monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", env_value)
        chrome = mwr._ChromePipeSession(chrome_bin, 320, 180, allow_software_webgl=allow_software_webgl)
        try:
            chrome.start()
            return [str(arg) for arg in (chrome.proc.args if chrome.proc is not None else [])]
        finally:
            chrome.close()

    default_args = _start_args(allow_software_webgl=False, env_value=None)
    assert "--disable-gpu" in default_args
    assert "--enable-unsafe-swiftshader" not in default_args

    env_only_args = _start_args(allow_software_webgl=False, env_value="1")
    assert "--disable-gpu" in env_only_args
    assert "--enable-unsafe-swiftshader" not in env_only_args

    request_only_args = _start_args(allow_software_webgl=True, env_value=None)
    assert "--disable-gpu" in request_only_args
    assert "--enable-unsafe-swiftshader" not in request_only_args

    both_args = _start_args(allow_software_webgl=True, env_value="1")
    assert "--no-sandbox" in both_args
    assert "--disable-gpu" in both_args
    assert "--enable-unsafe-swiftshader" in both_args


def test_headless_chrome_initializes_webgl_with_software_gl(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    chrome_bin, _ = _require_chrome_and_ffmpeg()
    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    page = tmp_path / "webgl.html"
    page.write_text("<!doctype html><html><body><canvas id=\"gl\"></canvas></body></html>", encoding="utf-8")
    chrome = mwr._ChromePipeSession(chrome_bin, 320, 180, allow_software_webgl=True)
    try:
        chrome.start()
        args = [str(arg) for arg in (chrome.proc.args if chrome.proc is not None else [])]
        assert "--enable-unsafe-swiftshader" in args
        assert "--disable-gpu" in args
        chrome.send("Page.navigate", {"url": page.as_uri()}, chrome.session_id)
        result = chrome.send(
            "Runtime.evaluate",
            {
                "expression": (
                    "(() => { const canvas = document.createElement('canvas');"
                    " const gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl');"
                    " return { ok: Boolean(gl), renderer: gl ? String(gl.getParameter(gl.RENDERER)) : '' }; })()"
                ),
                "returnByValue": True,
            },
            chrome.session_id,
        )
    finally:
        chrome.close()
    value = result.get("result", {}).get("value")
    assert isinstance(value, dict)
    assert value.get("ok") is True
    assert value.get("renderer")


def _record_chrome_sessions(monkeypatch: pytest.MonkeyPatch) -> tuple[list[bool], list[list[str]]]:
    recorded: list[bool] = []
    args_seen: list[list[str]] = []
    real_session = mwr._ChromePipeSession

    class RecordingSession(real_session):
        def __init__(self, *args, **kwargs):
            recorded.append(bool(kwargs.get("allow_software_webgl", False)))
            super().__init__(*args, **kwargs)

        def start(self):
            super().start()
            args_seen.append([str(arg) for arg in (self.proc.args if self.proc is not None else [])])

    monkeypatch.setattr(mwr, "_ChromePipeSession", RecordingSession)
    return recorded, args_seen


def _colored_pixels(image: Image.Image) -> int:
    rgb = image.convert("RGB")
    return sum(1 for pixel in rgb.get_flattened_data() if pixel[2] > 100 and pixel[0] > 20)


def test_inspect_requires_deployment_env_and_explicit_allow_software_webgl_opt_in(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _require_chrome_and_ffmpeg()
    recorded, args_seen = _record_chrome_sessions(monkeypatch)
    keyword_script = (
        "// webgl THREE\n"
        "const label = 'WebGLRenderer THREE'; const t = ctx.clip('title');"
        " if (t && label) t.style.opacity = '1';"
    )

    def _inspect(web: dict, *, allow_software_webgl: bool = False, include_image: bool = False) -> dict:
        return inspect_web_motion_frames(
            web=web,
            width=320,
            height=180,
            duration=1.0,
            times=[0.5],
            include_image=include_image,
            allow_software_webgl=allow_software_webgl,
        )

    monkeypatch.delenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", raising=False)
    assert _inspect(_chinese_web(script=keyword_script))["ok"] is True
    assert recorded[-1] is False
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    assert _inspect(_chinese_web(script=keyword_script))["ok"] is True
    assert recorded[-1] is False
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.delenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", raising=False)
    res_request_only = _inspect(_webgl_web(), allow_software_webgl=True)
    assert res_request_only["ok"] is True
    assert recorded[-1] is True
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    res_opt_in = _inspect(_webgl_web(), allow_software_webgl=True, include_image=True)
    assert res_opt_in["ok"] is True
    assert recorded[-1] is True
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" in args_seen[-1]
    filmstrip_url = str(res_opt_in.get("filmstripDataUrl") or "")
    assert filmstrip_url.startswith("data:image/jpeg;base64,")
    with Image.open(BytesIO(base64.b64decode(filmstrip_url.split(",", 1)[1]))) as image:
        colored_pixels = _colored_pixels(image)
    assert colored_pixels > 1000, f"Expected WebGL canvas color, got {colored_pixels} colored pixels"


def test_warm_inspect_session_rebuilds_when_allow_software_webgl_changes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _require_chrome_and_ffmpeg()
    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    recorded, args_seen = _record_chrome_sessions(monkeypatch)
    plain = _chinese_web(script="const t = ctx.clip('title'); if (t) t.style.opacity = '1';")
    session = mwr.MotionInspectSession()
    try:
        results = [
            inspect_web_motion_frames(
                web=plain, width=320, height=180, duration=1.0, times=[0.5], chrome_session=session
            ),
            inspect_web_motion_frames(
                web=_webgl_web(),
                width=320,
                height=180,
                duration=1.0,
                times=[0.5],
                chrome_session=session,
                allow_software_webgl=True,
            ),
            inspect_web_motion_frames(
                web=_webgl_web(),
                width=320,
                height=180,
                duration=1.0,
                times=[0.5],
                chrome_session=session,
                allow_software_webgl=True,
            ),
        ]
        assert all(result["ok"] is True for result in results)
        assert recorded == [False, True]
        assert "--enable-unsafe-swiftshader" not in args_seen[0]
        assert "--enable-unsafe-swiftshader" in args_seen[1]
        assert session.boot_count == 2
        assert session.reuse_count >= 1
    finally:
        session.close()


def test_export_requires_deployment_env_and_explicit_allow_software_webgl_opt_in(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    _, ffmpeg_bin = _require_chrome_and_ffmpeg()
    recorded, args_seen = _record_chrome_sessions(monkeypatch)
    keyword_script = (
        "// webgl THREE\n"
        "const label = 'WebGLRenderer THREE'; const t = ctx.clip('title');"
        " if (t && label) t.style.opacity = '1';"
    )

    async def render(web: dict, allow_software_webgl: bool) -> bytes:
        return await render_web_motion_mp4_sync(
            web=web,
            width=320,
            height=180,
            fps=5,
            duration=0.5,
            media_bindings=[],
            audio_sources=[],
            audio_volume=1.0,
            video_audio_volume=1.0,
            allow_software_webgl=allow_software_webgl,
        )

    monkeypatch.delenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", raising=False)
    default_mp4 = asyncio.run(render(_chinese_web(script=keyword_script), False))
    assert len(default_mp4) > 1000 and b"ftyp" in default_mp4[:32]
    assert recorded[-1] is False
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    env_only_mp4 = asyncio.run(render(_chinese_web(script=keyword_script), False))
    assert len(env_only_mp4) > 1000 and b"ftyp" in env_only_mp4[:32]
    assert recorded[-1] is False
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.delenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", raising=False)
    request_only_mp4 = asyncio.run(render(_webgl_web(), True))
    assert len(request_only_mp4) > 1000 and b"ftyp" in request_only_mp4[:32]
    assert recorded[-1] is True
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" not in args_seen[-1]

    monkeypatch.setenv("OPENDIRECTOR_MOTION_ALLOW_SOFTWARE_WEBGL", "1")
    webgl_mp4 = asyncio.run(render(_webgl_web(), True))
    assert len(webgl_mp4) > 1000 and b"ftyp" in webgl_mp4[:32]
    assert recorded[-1] is True
    assert "--disable-gpu" in args_seen[-1]
    assert "--enable-unsafe-swiftshader" in args_seen[-1]
    out_mp4 = tmp_path / "webgl.mp4"
    out_mp4.write_bytes(webgl_mp4)
    frame_png = tmp_path / "webgl.png"
    subprocess.run(
        [ffmpeg_bin, "-y", "-v", "error", "-i", str(out_mp4), "-frames:v", "1", str(frame_png)],
        check=True,
    )
    with Image.open(frame_png) as image:
        colored_pixels = _colored_pixels(image)
    assert colored_pixels > 1000, f"Expected WebGL canvas color, got {colored_pixels} colored pixels"


def test_api_passes_explicit_allow_software_webgl_default_false(monkeypatch: pytest.MonkeyPatch) -> None:
    from fastapi import FastAPI
    from opendirector_api import motion as motion_api_mod

    seen_inspect: list[dict] = []
    seen_render: list[dict] = []

    def fake_inspect(**kwargs):
        seen_inspect.append(kwargs)
        return {"ok": True, "frames": []}

    def fake_start_job(**kwargs):
        seen_render.append(kwargs)
        return {"jobId": "stub-job", "status": "running", "percent": 0}

    monkeypatch.setattr(motion_api_mod, "inspect_web_motion_frames", fake_inspect)
    monkeypatch.setattr(motion_api_mod.motion_web_render_manager, "start_job", fake_start_job)
    app = FastAPI()
    app.include_router(motion_api_mod.motion_routes(SimpleNamespace()))
    client = TestClient(app)
    payload = {"web": _chinese_web(), "duration": 1.0}

    assert client.post("/api/creation/motion/inspect-frames", json=payload).json()["ok"] is True
    assert seen_inspect[-1]["allow_software_webgl"] is False
    assert (
        client.post(
            "/api/creation/motion/inspect-frames", json={**payload, "allowSoftwareWebgl": True}
        ).json()["ok"]
        is True
    )
    assert seen_inspect[-1]["allow_software_webgl"] is True

    assert client.post("/api/creation/motion/render-jobs", json=payload).json()["jobId"] == "stub-job"
    assert seen_render[-1]["allow_software_webgl"] is False
    assert (
        client.post(
            "/api/creation/motion/render-jobs", json={**payload, "allowSoftwareWebgl": True}
        ).json()["jobId"]
        == "stub-job"
    )
    assert seen_render[-1]["allow_software_webgl"] is True


def test_cli_motion_commands_pass_explicit_allow_software_webgl_default_false(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    from uuid import uuid4
    from typer.testing import CliRunner
    from opendirector import cli as cli_mod

    editor_id = uuid4()
    project_id = uuid4()
    requests: list[tuple[str, str, dict]] = []
    calls: list[tuple[str, dict]] = []

    class _StreamResponse:
        is_success = True

        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

        def iter_bytes(self):
            yield b"\x00\x00\x00\x18ftypmp42stub"

    class _FakeHttp:
        def stream(self, method: str, url: str):
            requests.append(("STREAM", url, {}))
            return _StreamResponse()

    class _FakeClient:
        def __init__(self, live: bool):
            self.project = project_id
            self.live = live
            self.command = ""
            self.opened = False
            self.owns_session = False
            self.session = "test-session"
            self.operation_id = None
            self._http = None

        @property
        def http(self):
            return _FakeHttp()

        def snapshot(self):
            return {
                "project": {"id": str(project_id)},
                "editorDocuments": [
                    {
                        "id": str(editor_id),
                        "kind": "motion",
                        "data": {
                            "width": 320,
                            "height": 180,
                            "fps": 30,
                            "duration": 1.0,
                            "web": _chinese_web(),
                            "inputs": [],
                        },
                    }
                ],
            }

        def request(self, method: str, path: str, **kwargs):
            requests.append((method, path, kwargs))
            if path.endswith("/inspect-frames"):
                return {"ok": True}
            if path.endswith("/render-jobs"):
                return {"jobId": "stub-job", "status": "done", "percent": 100}
            raise AssertionError(path)

        def call(self, name: str, arguments: dict, **kwargs):
            calls.append((name, arguments))
            return {"ok": True}

    runner = CliRunner()

    def invoke(args: list[str], *, live: bool):
        monkeypatch.setattr(cli_mod, "Client", lambda *a, **kw: _FakeClient(live))
        result = runner.invoke(
            cli_mod.app,
            ["--project", str(project_id), "--url", "http://127.0.0.1:18000", "motion", *args],
        )
        assert result.exit_code == 0, result.output
        return result

    invoke(["inspect", "--editor-id", str(editor_id)], live=False)
    assert requests[-1][1].endswith("/inspect-frames")
    assert "allowSoftwareWebgl" not in requests[-1][2]["json"]
    invoke(["inspect", "--editor-id", str(editor_id), "--allow-software-webgl"], live=False)
    assert requests[-1][2]["json"]["allowSoftwareWebgl"] is True

    out_default = tmp_path / "default.mp4"
    invoke(["render", "--editor-id", str(editor_id), "--output", str(out_default)], live=False)
    assert requests[-2][1].endswith("/render-jobs")
    assert "allowSoftwareWebgl" not in requests[-2][2]["json"]
    assert out_default.read_bytes() == b"\x00\x00\x00\x18ftypmp42stub"
    out_opt_in = tmp_path / "opt-in.mp4"
    invoke(
        ["render", "--editor-id", str(editor_id), "--output", str(out_opt_in), "--allow-software-webgl"],
        live=False,
    )
    assert requests[-2][2]["json"]["allowSoftwareWebgl"] is True
    assert out_opt_in.read_bytes() == b"\x00\x00\x00\x18ftypmp42stub"

    invoke(["inspect", "--editor-id", str(editor_id)], live=True)
    assert calls[-1][0] == "motion_inspect"
    assert "allowSoftwareWebgl" not in calls[-1][1]
    invoke(["inspect", "--editor-id", str(editor_id), "--allow-software-webgl"], live=True)
    assert calls[-1][1]["allowSoftwareWebgl"] is True
    invoke(
        ["render", "--editor-id", str(editor_id), "--output", str(tmp_path / "live-default.mp4")],
        live=True,
    )
    assert calls[-1][0] == "motion_render"
    assert "allowSoftwareWebgl" not in calls[-1][1]
    invoke(
        [
            "render",
            "--editor-id",
            str(editor_id),
            "--output",
            str(tmp_path / "live-opt-in.mp4"),
            "--allow-software-webgl",
        ],
        live=True,
    )
    assert calls[-1][1]["allowSoftwareWebgl"] is True


def test_agent_motion_tool_schemas_expose_optional_allow_software_webgl() -> None:
    from opendirector.agent.tools import tools

    schemas = {item["function"]["name"]: item["function"]["parameters"] for item in tools()}
    for name in ("motion_inspect", "motion_render"):
        parameters = schemas[name]
        assert parameters["properties"]["allowSoftwareWebgl"] == {"type": "boolean"}
        assert "allowSoftwareWebgl" not in parameters["required"]


def test_headless_inspect_shows_chinese_without_system_cjk_fonts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _require_chrome_and_ffmpeg()
    conf = _write_no_cjk_fontconfig(tmp_path)
    monkeypatch.setenv("FONTCONFIG_FILE", str(conf))

    result = inspect_web_motion_frames(
        web=_chinese_web(),
        width=640,
        height=360,
        duration=1.0,
        fps=10,
        times=[0.5],
        include_image=True,
    )
    assert result["ok"] is True, result
    assert result["frames"][0]["runtimeErrors"] == []
    clip = result["frames"][0]["activeClips"][0]
    assert clip["id"] == "title"
    assert clip["status"] == "ok"
    assert clip["box"]["w"] > 100
    assert clip["box"]["h"] > 40
    filmstrip_url = str(result.get("filmstripDataUrl") or "")
    assert filmstrip_url.startswith("data:image/jpeg;base64,")
    with Image.open(BytesIO(base64.b64decode(filmstrip_url.split(",", 1)[1]))) as image:
        filmstrip = image.convert("RGB")
        bright_pixels = sum(1 for pixel in filmstrip.get_flattened_data() if max(pixel) > 100)
    assert bright_pixels > 4000, f"Expected rendered Chinese glyphs, got {bright_pixels} bright pixels"


def test_headless_export_renders_chinese_without_system_cjk_fonts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, ffmpeg_bin = _require_chrome_and_ffmpeg()
    conf = _write_no_cjk_fontconfig(tmp_path)
    monkeypatch.setenv("FONTCONFIG_FILE", str(conf))

    raw = asyncio.run(
        render_web_motion_mp4_sync(
            web=_chinese_web(),
            width=640,
            height=360,
            fps=5,
            duration=0.5,
            media_bindings=[],
            audio_sources=[],
            audio_volume=1.0,
            video_audio_volume=1.0,
        )
    )
    assert len(raw) > 2000
    out_mp4 = tmp_path / "chinese.mp4"
    out_mp4.write_bytes(raw)
    frame_png = tmp_path / "frame.png"
    subprocess.run(
        [ffmpeg_bin, "-y", "-v", "error", "-i", str(out_mp4), "-frames:v", "1", str(frame_png)],
        check=True,
    )
    with Image.open(frame_png) as image:
        rgb = image.convert("RGB")
        bright_pixels = sum(1 for pixel in rgb.get_flattened_data() if max(pixel) > 100)
    assert bright_pixels > 8000, f"Expected visible Chinese glyphs, got {bright_pixels} bright pixels"


def test_render_fails_on_script_runtime_and_compile_errors_but_completes_normal_script() -> None:
    _require_chrome_and_ffmpeg()
    normal_script = (
        "const title = ctx.clip('title');"
        "if (title) title.style.opacity = String(ctx.clamp(ctx.t + 0.5, 0.5, 1));"
    )

    async def _render(script: str) -> bytes:
        return await render_web_motion_mp4_sync(
            web=_chinese_web(script=script),
            width=640,
            height=360,
            fps=5,
            duration=0.5,
            media_bindings=[],
            audio_sources=[],
            audio_volume=1.0,
            video_audio_volume=1.0,
        )

    assert len(asyncio.run(_render(normal_script))) > 2000

    for bad_script in ("throw new Error('BOOL_TEST_BOOM');", "const broken = (;"):
        with pytest.raises(ProjectError) as caught:
            asyncio.run(_render(bad_script))
        assert caught.value.code == "motion_script_runtime_error"
        assert caught.value.status == 500
        assert "脚本" in str(caught.value)


def test_motion_script_runtime_error_code_is_mapped_in_chinese_and_english() -> None:
    code = "motion_script_runtime_error"
    assert _CHINESE_MOTION_ERROR_BY_CODE[code]
    assert mwr._MOTION_RENDER_ERROR_MESSAGES[code] == _CHINESE_MOTION_ERROR_BY_CODE[code]
    assert "script" in ENGLISH_BY_CODE[code].lower()
    zh_message = localized_error(
        SimpleNamespace(headers={"accept-language": "zh-CN"}),
        chinese=_CHINESE_MOTION_ERROR_BY_CODE[code],
        status=500,
        code=code,
    )
    en_message = localized_error(
        SimpleNamespace(headers={"accept-language": "en-US"}),
        chinese=_CHINESE_MOTION_ERROR_BY_CODE[code],
        status=500,
        code=code,
    )
    assert zh_message == _CHINESE_MOTION_ERROR_BY_CODE[code]
    assert en_message == ENGLISH_BY_CODE[code]
    assert zh_message != en_message
