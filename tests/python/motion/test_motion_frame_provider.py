from __future__ import annotations

from io import BytesIO
import threading
from typing import Iterator

from PIL import Image
import pytest

from opendirector.application.motion.motion_web_edit import sanitize_web_doc
from opendirector.application.motion.motion_web_render import (
    build_web_motion_render_html,
    stream_web_motion_frames,
)
from opendirector.domain.creation.editors import MotionWebDoc
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.chrome_motion_frames import ChromeMotionFrameProvider
from opendirector.ports.motion_frames import (
    MotionFrameRequest,
    MotionRenderedFrame,
    validate_png_frame,
)
from opendirector.wiring import configure_runtime

pytestmark = pytest.mark.cpu


def _encode_png(width: int, height: int, mode: str, color: tuple[int, ...]) -> bytes:
    buf = BytesIO()
    Image.new(mode, (width, height), color).save(buf, format="PNG")
    return buf.getvalue()


def test_validate_png_frame_checks_alpha_dimensions_and_signature() -> None:
    rgba = _encode_png(64, 32, "RGBA", (255, 0, 0, 0))
    rgb = _encode_png(64, 32, "RGB", (10, 20, 30))

    assert validate_png_frame(rgba, 64, 32, require_alpha=True) is True
    assert validate_png_frame(rgba, 64, 32, require_alpha=False) is True
    assert validate_png_frame(rgb, 64, 32, require_alpha=False) is False

    with pytest.raises(ProjectError) as exc_rgb:
        validate_png_frame(rgb, 64, 32, require_alpha=True)
    assert exc_rgb.value.code == "motion_frame_format"

    with pytest.raises(ProjectError) as exc_dim:
        validate_png_frame(rgba, 32, 32, require_alpha=True)
    assert exc_dim.value.code == "motion_frame_format"

    with pytest.raises(ProjectError) as exc_sig:
        validate_png_frame(b"not-a-png" * 8, 64, 32, require_alpha=False)
    assert exc_sig.value.code == "motion_frame_format"

    with pytest.raises(ProjectError) as exc_max:
        validate_png_frame(rgba, 64, 32, require_alpha=True, max_bytes=16)
    assert exc_max.value.code == "motion_frame_format"


def test_motion_web_doc_transparent_background_roundtrip_is_backwards_compatible() -> None:
    default_doc = MotionWebDoc()
    assert default_doc.transparentBackground is False
    assert "transparentBackground" not in default_doc.model_dump(mode="json")

    overlay_doc = MotionWebDoc(transparentBackground=True)
    assert overlay_doc.transparentBackground is True
    assert overlay_doc.model_dump(mode="json")["transparentBackground"] is True

    sanitized_default = sanitize_web_doc({"html": '<div data-clip-id="a">Hi</div>'})
    assert "transparentBackground" not in sanitized_default

    sanitized_overlay = sanitize_web_doc(
        {"html": '<div data-clip-id="a">Hi</div>', "transparentBackground": True}
    )
    assert sanitized_overlay["transparentBackground"] is True


def test_build_web_motion_render_html_transparent_flag() -> None:
    web = {
        "version": 1,
        "baseWidth": 320,
        "baseHeight": 180,
        "theme": {"background": "#0B1120", "accentColor": "#D6A85A", "textColor": "#F2F5FA"},
        "html": '<div data-clip-id="badge" data-track="motion" data-start="0" data-end="2"></div>',
        "css": "",
        "script": "",
        "overrides": {},
    }
    opaque_html = build_web_motion_render_html(web=web, duration=2.0, fps=10, media_bindings=[])
    assert '<html lang="zh-CN" data-export-mode="true">' in opaque_html
    assert 'data-export-mode="true" data-transparent="true"' not in opaque_html

    transparent_html = build_web_motion_render_html(
        web=web, duration=2.0, fps=10, media_bindings=[], transparent=True
    )
    assert '<html lang="zh-CN" data-export-mode="true" data-transparent="true">' in transparent_html
    assert '"transparent": true' in transparent_html

    from_doc_html = build_web_motion_render_html(
        web={**web, "transparentBackground": True},
        duration=2.0,
        fps=10,
        media_bindings=[],
    )
    assert '<html lang="zh-CN" data-export-mode="true" data-transparent="true">' in from_doc_html


class _StubFrameProvider:
    def __init__(self) -> None:
        self.requests: list[MotionFrameRequest] = []

    def is_available(self) -> bool:
        return True

    def render_frames(
        self,
        request: MotionFrameRequest,
        *,
        cancel_event: threading.Event | None = None,
    ) -> Iterator[MotionRenderedFrame]:
        self.requests.append(request)
        png = _encode_png(request.width, request.height, "RGBA", (0, 255, 0, 128))
        for idx, t in enumerate(request.times):
            if cancel_event is not None and cancel_event.is_set():
                raise ProjectError("cancelled", status=499, code="motion_render_cancelled")
            has_alpha = validate_png_frame(
                png, request.width, request.height, require_alpha=request.transparent
            )
            yield MotionRenderedFrame(
                index=idx,
                time_sec=t,
                png_bytes=png,
                width=request.width,
                height=request.height,
                has_alpha=has_alpha,
            )


def test_stream_web_motion_frames_delegates_to_provider_and_honors_cancel() -> None:
    stub = _StubFrameProvider()
    web = {
        "version": 1,
        "baseWidth": 320,
        "baseHeight": 180,
        "theme": {"background": "#0B1120", "accentColor": "#D6A85A", "textColor": "#F2F5FA"},
        "html": '<div data-clip-id="box" data-track="motion" data-start="0" data-end="2"></div>',
        "css": "",
        "script": "",
        "overrides": {},
    }
    frames = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=1.0,
            times=[0.0, 0.5],
            transparent=True,
            provider=stub,
        )
    )
    assert len(frames) == 2
    assert [f.time_sec for f in frames] == [0.0, 0.5]
    assert all(f.has_alpha and f.width == 320 and f.height == 180 for f in frames)
    assert len(stub.requests) == 1
    assert stub.requests[0].transparent is True
    assert 'data-transparent="true"' in stub.requests[0].html

    cancel = threading.Event()
    cancel.set()
    with pytest.raises(ProjectError) as exc:
        list(
            stream_web_motion_frames(
                web=web,
                width=320,
                height=180,
                fps=10,
                duration=1.0,
                times=[0.0],
                transparent=True,
                cancel_event=cancel,
                provider=stub,
            )
        )
    assert exc.value.code == "motion_render_cancelled"


def test_chrome_motion_frame_provider_renders_transparent_rgba_and_opaque_frames() -> None:
    ports = configure_runtime()
    provider = ports.motion_frames()
    assert isinstance(provider, ChromeMotionFrameProvider)
    if not provider.is_available():
        pytest.skip("Headless Chrome binary unavailable")

    web = {
        "version": 1,
        "baseWidth": 320,
        "baseHeight": 180,
        "theme": {"background": "#123456", "accentColor": "#E5484D", "textColor": "#FFFFFF"},
        "html": (
            '<div data-clip-id="box" data-track="motion" data-name="Box" '
            'data-start="0" data-end="2" data-enter="none" data-exit="none" '
            'style="position:absolute;left:110px;top:40px;width:100px;height:100px;background:#e5484d;">'
            "</div>"
        ),
        "css": "",
        "script": "",
        "overrides": {},
    }

    transparent_frames = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=2.0,
            times=[0.0, 0.5],
            transparent=True,
        )
    )
    assert len(transparent_frames) == 2
    for frame in transparent_frames:
        assert frame.has_alpha is True
        img = Image.open(BytesIO(frame.png_bytes))
        assert img.mode == "RGBA"
        assert img.size == (320, 180)
        corner_rgba = img.getpixel((4, 4))
        center_rgba = img.getpixel((160, 90))
        assert corner_rgba[3] == 0
        assert center_rgba[3] == 255
        assert center_rgba[0] > 200 and center_rgba[1] < 100

    opaque_frames = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=2.0,
            times=[0.0],
            transparent=False,
        )
    )
    assert len(opaque_frames) == 1
    opaque_img = Image.open(BytesIO(opaque_frames[0].png_bytes)).convert("RGBA")
    opaque_corner = opaque_img.getpixel((4, 4))
    assert opaque_corner[3] == 255
    assert opaque_corner[2] > opaque_corner[0]


def test_chrome_motion_frame_provider_wraps_cdp_errors(monkeypatch) -> None:
    from opendirector.infrastructure import chrome_motion_frames as cmf

    monkeypatch.setattr(cmf, "find_chrome_binary", lambda: "/fake/chrome")

    def _boom(self):
        raise RuntimeError("cdp socket closed")

    monkeypatch.setattr(cmf._ChromeFrameSession, "start", _boom)

    provider = ChromeMotionFrameProvider()
    with pytest.raises(ProjectError) as exc_info:
        list(
            provider.render_frames(
                MotionFrameRequest(
                    html="<html><body></body></html>",
                    width=320,
                    height=180,
                    times=(0.0,),
                )
            )
        )
    assert exc_info.value.code == "motion_render_failed"
    assert exc_info.value.status == 500


def test_stream_web_motion_frames_loopback_registration_and_non_loopback_fallback() -> None:
    from opendirector.application.motion.motion_web_render import motion_web_render_manager

    captured: list[tuple[MotionFrameRequest, bool]] = []

    class CapturingProvider:
        def is_available(self) -> bool:
            return True

        def render_frames(
            self,
            request: MotionFrameRequest,
            *,
            cancel_event: threading.Event | None = None,
        ) -> Iterator[MotionRenderedFrame]:
            page_registered = False
            if request.allowed_render_page_path:
                token = request.allowed_render_page_path.rsplit("/", 1)[-1]
                page_registered = motion_web_render_manager.get_page(token) is not None
            captured.append((request, page_registered))
            png = _encode_png(request.width, request.height, "RGBA", (0, 0, 0, 0))
            yield MotionRenderedFrame(
                index=0,
                time_sec=0.0,
                png_bytes=png,
                width=request.width,
                height=request.height,
                has_alpha=True,
            )

    web = {
        "version": 1,
        "baseWidth": 320,
        "baseHeight": 180,
        "theme": {"background": "#0f172a", "accentColor": "#38bdf8", "textColor": "#f8fafc"},
        "html": '<div data-clip-id="box" data-track="motion" data-start="0" data-end="2"></div>',
        "css": "",
        "script": "",
        "overrides": {},
    }

    frames_loopback = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=2.0,
            times=[0.0],
            base_url="http://127.0.0.1:8000/",
            extra_headers={"Authorization": "Bearer local"},
            provider=CapturingProvider(),
        )
    )
    assert len(frames_loopback) == 1
    req_lb, was_registered = captured[0]
    assert was_registered is True
    assert req_lb.base_url == "http://127.0.0.1:8000"
    assert req_lb.page_url is not None
    assert req_lb.page_url.startswith("http://127.0.0.1:8000/api/creation/motion/render-page/")
    assert req_lb.extra_headers == {
        "X-OpenDirector-Request": "1",
        "Authorization": "Bearer local",
    }
    token = req_lb.allowed_render_page_path.rsplit("/", 1)[-1]
    assert motion_web_render_manager.get_page(token) is None

    frames_default_header = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=2.0,
            times=[0.0],
            base_url="http://127.0.0.1:8000",
            provider=CapturingProvider(),
        )
    )
    assert len(frames_default_header) == 1
    req_default, default_registered = captured[1]
    assert default_registered is True
    assert req_default.extra_headers == {"X-OpenDirector-Request": "1"}

    frames_remote = list(
        stream_web_motion_frames(
            web=web,
            width=320,
            height=180,
            fps=10,
            duration=2.0,
            times=[0.0],
            base_url="https://remote.example.com",
            extra_headers={"Authorization": "Bearer secret"},
            provider=CapturingProvider(),
        )
    )
    assert len(frames_remote) == 1
    req_remote, remote_registered = captured[2]
    assert remote_registered is False
    assert req_remote.base_url is None
    assert req_remote.page_url is None
    assert req_remote.allowed_render_page_path is None
    assert req_remote.extra_headers is None


def test_chrome_frame_provider_shares_render_concurrency_semaphore() -> None:
    from opendirector.application.motion import motion_web_render as mwr
    from opendirector.infrastructure import chrome_motion_frames as cmf

    assert cmf._CHROME_FRAME_SEMAPHORE is mwr._CHROME_CONCURRENCY_SEMAPHORE


def test_stream_web_motion_frames_loopback_http_server_enforces_request_header() -> None:
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    from opendirector.application.motion.motion_web_render import motion_web_render_manager

    provider = ChromeMotionFrameProvider()
    if not provider.is_available():
        pytest.skip("Headless Chrome binary unavailable")

    seen_headers: list[str | None] = []

    class _RenderPageHandler(BaseHTTPRequestHandler):
        def do_GET(self) -> None:
            req_hdr = self.headers.get("X-OpenDirector-Request")
            seen_headers.append(req_hdr)
            if req_hdr != "1":
                self.send_response(403)
                self.end_headers()
                return
            prefix = "/api/creation/motion/render-page/"
            if not self.path.startswith(prefix):
                self.send_response(404)
                self.end_headers()
                return
            token = self.path[len(prefix) :].split("?", 1)[0]
            html = motion_web_render_manager.get_page(token)
            if html is None:
                self.send_response(404)
                self.end_headers()
                return
            body = html.encode("utf-8")
            self.send_response(200)
            self.send_header("Content-Type", "text/html; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def log_message(self, format: str, *args) -> None:
            return

    server = ThreadingHTTPServer(("127.0.0.1", 0), _RenderPageHandler)
    port = server.server_address[1]
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        web = {
            "version": 1,
            "baseWidth": 320,
            "baseHeight": 180,
            "theme": {"background": "#123456", "accentColor": "#E5484D", "textColor": "#FFFFFF"},
            "html": (
                '<div data-clip-id="box" data-track="motion" data-name="Box" '
                'data-start="0" data-end="2" data-enter="none" data-exit="none" '
                'style="position:absolute;left:110px;top:40px;width:100px;height:100px;background:#e5484d;">'
                "</div>"
            ),
            "css": "",
            "script": "",
            "overrides": {},
        }
        frames = list(
            stream_web_motion_frames(
                web=web,
                width=320,
                height=180,
                fps=10,
                duration=2.0,
                times=[0.0],
                transparent=True,
                base_url=f"http://127.0.0.1:{port}",
            )
        )
        assert len(frames) == 1
        assert seen_headers and all(h == "1" for h in seen_headers)
        img = Image.open(BytesIO(frames[0].png_bytes))
        assert img.mode == "RGBA"
        assert img.getpixel((4, 4))[3] == 0
        assert img.getpixel((160, 90))[3] == 255
    finally:
        server.shutdown()
        server.server_close()
        thread.join(timeout=2)
