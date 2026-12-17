from __future__ import annotations

import asyncio
import base64
from io import BytesIO
import re
import shutil
import subprocess
from pathlib import Path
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
    assert '@font-face' in css_source
    assert 'font-family: "Noto Sans CJK SC"' in css_source
    assert "__NOTO_FONT_URL__" in css_source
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
    assert "font-src data: http://127.0.0.1:18000;" in http_html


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


def test_chrome_session_keeps_unsafe_swiftshader_off_by_default() -> None:
    chrome_bin, _ = _require_chrome_and_ffmpeg()
    chrome = mwr._ChromePipeSession(chrome_bin, 320, 180)
    try:
        chrome.start()
        args = [str(arg) for arg in (chrome.proc.args if chrome.proc is not None else [])]
    finally:
        chrome.close()
    assert "--disable-gpu" in args
    assert "--enable-unsafe-swiftshader" not in args


def test_headless_chrome_initializes_webgl_with_software_gl(tmp_path: Path) -> None:
    chrome_bin, _ = _require_chrome_and_ffmpeg()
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


def test_webgl_documents_enable_software_gl_for_inspect_paths_while_plain_docs_stay_default(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _require_chrome_and_ffmpeg()
    assert mwr._web_motion_needs_webgl(_chinese_web(script="const t = ctx.clip('title');")) is False
    assert mwr._web_motion_needs_webgl(_chinese_web(script="const scene = new THREE.Scene();")) is True
    assert mwr._web_motion_needs_webgl(_chinese_web(script="const r = new WebGLRenderer();")) is True
    assert mwr._web_motion_needs_webgl(_webgl_web()) is True

    recorded: list[bool] = []
    real_session = mwr._ChromePipeSession

    class RecordingSession(real_session):
        def __init__(self, *args, **kwargs):
            recorded.append(bool(kwargs.get("allow_software_webgl", False)))
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(mwr, "_ChromePipeSession", RecordingSession)
    plain = _chinese_web(script="const t = ctx.clip('title'); if (t) t.style.opacity = '1';")
    assert inspect_web_motion_frames(web=plain, width=320, height=180, duration=1.0, times=[0.5])["ok"] is True
    assert inspect_web_motion_frames(web=_webgl_web(), width=320, height=180, duration=1.0, times=[0.5])["ok"] is True
    assert recorded == [False, True]

    recorded.clear()
    session = mwr.MotionInspectSession()
    try:
        assert (
            inspect_web_motion_frames(
                web=plain, width=320, height=180, duration=1.0, times=[0.5], chrome_session=session
            )["ok"]
            is True
        )
        assert (
            inspect_web_motion_frames(
                web=_webgl_web(), width=320, height=180, duration=1.0, times=[0.5], chrome_session=session
            )["ok"]
            is True
        )
        assert (
            inspect_web_motion_frames(
                web=_webgl_web(), width=320, height=180, duration=1.0, times=[0.5], chrome_session=session
            )["ok"]
            is True
        )
    finally:
        session.close()
    assert recorded == [False, True]
    assert session.boot_count == 2
    assert session.reuse_count >= 1


def test_export_worker_enables_software_gl_only_for_webgl_documents(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _require_chrome_and_ffmpeg()
    recorded: list[bool] = []
    real_session = mwr._ChromePipeSession

    class RecordingSession(real_session):
        def __init__(self, *args, **kwargs):
            recorded.append(bool(kwargs.get("allow_software_webgl", False)))
            super().__init__(*args, **kwargs)

    monkeypatch.setattr(mwr, "_ChromePipeSession", RecordingSession)
    plain = _chinese_web(script="const t = ctx.clip('title'); if (t) t.style.opacity = '1';")

    async def render(web: dict) -> bytes:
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
        )

    plain_mp4 = asyncio.run(render(plain))
    webgl_mp4 = asyncio.run(render(_webgl_web()))
    assert len(plain_mp4) > 1000 and b"ftyp" in plain_mp4[:32]
    assert len(webgl_mp4) > 1000 and b"ftyp" in webgl_mp4[:32]
    assert recorded == [False, True]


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
