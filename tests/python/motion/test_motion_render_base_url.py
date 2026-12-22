from __future__ import annotations

from pathlib import Path
from types import SimpleNamespace

from fastapi import FastAPI
from fastapi.testclient import TestClient
import pytest
from starlette.requests import Request

pytestmark = pytest.mark.cpu

from opendirector.application.motion.motion_generation import MotionGeneration
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector_api import motion as motion_api_mod
from opendirector_api.lan import LanAccess
from opendirector_api.motion import motion_routes


def _make_request(
    server: object,
    *,
    host: str = "localhost:9000",
    headers: list[tuple[bytes, bytes]] | None = None,
    app: object | None = None,
) -> Request:
    scope = {
        "type": "http",
        "method": "POST",
        "scheme": "http",
        "path": "/",
        "raw_path": b"/",
        "query_string": b"",
        "headers": [(b"host", host.encode("ascii")), *(headers or [])],
        "client": ("127.0.0.1", 12345),
        "server": server,
        "app": app,
    }
    return Request(scope)


@pytest.mark.parametrize(
    ("server", "expected"),
    [
        (("127.0.0.1", 8000), "http://127.0.0.1:8000"),
        (("127.0.0.1", 80), "http://127.0.0.1:80"),
        (("localhost", 8000), "http://localhost:8000"),
        (("0.0.0.0", 8000), "http://127.0.0.1:8000"),
        (("::", 8000), "http://[::1]:8000"),
        (("0:0:0:0:0:0:0:0", 8000), "http://[::1]:8000"),
        (("::1", 8000), "http://[::1]:8000"),
        (("[::1]", 8000), "http://[::1]:8000"),
    ],
)
def test_render_base_url_uses_actual_loopback_server_and_ignores_host(server: object, expected: str) -> None:
    from opendirector_api.motion import _render_base_url

    request = _make_request(
        server,
        host="localhost:9000",
        headers=[
            (b"x-forwarded-host", b"evil.example:1234"),
            (b"x-forwarded-proto", b"https"),
        ],
    )
    assert _render_base_url(request) == expected


@pytest.mark.parametrize(
    "server",
    [
        None,
        (),
        ("127.0.0.1",),
        ("127.0.0.1", 8000, "extra"),
        ("127.0.0.1", 0),
        ("127.0.0.1", 65536),
        ("127.0.0.1", -1),
        ("127.0.0.1", "8000"),
        ("127.0.0.1", None),
        ("127.0.0.1", True),
        (None, 8000),
        ("", 8000),
        ("testserver", 80),
        ("192.168.1.10", 18000),
        ("example.com", 8000),
        ("127.0.0.1.evil.example", 8000),
    ],
)
def test_render_base_url_returns_none_for_missing_invalid_or_non_loopback_server(server: object) -> None:
    from opendirector_api.motion import _render_base_url

    assert _render_base_url(_make_request(server)) is None


def test_render_base_url_falls_back_to_file_for_lan_ssh_gateway_without_weakening_auth() -> None:
    from opendirector_api.motion import _render_base_url

    access = LanAccess("192.168.1.5", 18000, b"x" * 40, ssh_browser_port=38000)
    app = SimpleNamespace(state=SimpleNamespace(lan_access=access))
    request = _make_request(("127.0.0.1", 18000), host="127.0.0.1:38000", app=app)
    assert _render_base_url(request) is None


def _install_endpoint_stubs(monkeypatch: pytest.MonkeyPatch) -> tuple[list[object], list[object], list[object]]:
    render_base_urls: list[object] = []
    inspect_base_urls: list[object] = []
    chat_base_urls: list[object] = []

    class _FakeRenderManager:
        def start_job(self, **kwargs: object) -> dict[str, object]:
            render_base_urls.append(kwargs.get("base_url"))
            return {"jobId": "job-1", "status": "running"}

    def _fake_inspect(**kwargs: object) -> dict[str, object]:
        inspect_base_urls.append(kwargs.get("base_url"))
        return {"ok": True, "frames": []}

    async def _fake_chat(*args: object, **kwargs: object):
        chat_base_urls.append(kwargs.get("render_base_url"))
        yield {"type": "done"}

    monkeypatch.setattr(motion_api_mod, "motion_web_render_manager", _FakeRenderManager())
    monkeypatch.setattr(motion_api_mod, "inspect_web_motion_frames", _fake_inspect)
    monkeypatch.setattr(motion_api_mod, "stream_motion_director_chat", _fake_chat)
    return render_base_urls, inspect_base_urls, chat_base_urls


def _make_client(tmp_path: Path, *, base_url: str, lan_access: LanAccess | None = None) -> TestClient:
    app = FastAPI()
    if lan_access is not None:
        app.state.lan_access = lan_access
    app.include_router(motion_routes(MotionGeneration(ModelConfigs(tmp_path), None)))
    return TestClient(app, base_url=base_url)


def test_motion_endpoints_use_actual_server_port_when_client_host_port_is_forwarded(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    render_base_urls, inspect_base_urls, chat_base_urls = _install_endpoint_stubs(monkeypatch)
    client = _make_client(tmp_path, base_url="http://127.0.0.1:8000")
    headers = {"X-OpenDirector-Request": "1", "Host": "localhost:9000"}
    web = {"html": "<div>x</div>", "css": ""}

    render_resp = client.post(
        "/api/creation/motion/render-jobs",
        headers=headers,
        json={"web": web, "duration": 2.0},
    )
    assert render_resp.status_code == 200
    inspect_resp = client.post(
        "/api/creation/motion/inspect-frames",
        headers=headers,
        json={"web": web, "duration": 2.0},
    )
    assert inspect_resp.status_code == 200
    chat_resp = client.post(
        "/api/creation/motion/chat",
        headers=headers,
        json={"messages": [{"role": "user", "content": "animate"}]},
    )
    assert chat_resp.status_code == 200

    assert render_base_urls == ["http://127.0.0.1:8000"]
    assert inspect_base_urls == ["http://127.0.0.1:8000"]
    assert chat_base_urls == ["http://127.0.0.1:8000"]


def test_motion_endpoints_use_loopback_for_wildcard_listener_on_forwarded_port(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    render_base_urls, inspect_base_urls, chat_base_urls = _install_endpoint_stubs(monkeypatch)
    client = _make_client(tmp_path, base_url="http://0.0.0.0:8000")
    headers = {"X-OpenDirector-Request": "1", "Host": "localhost:9000"}
    web = {"html": "<div>x</div>", "css": ""}

    assert client.post("/api/creation/motion/render-jobs", headers=headers, json={"web": web}).status_code == 200
    assert client.post("/api/creation/motion/inspect-frames", headers=headers, json={"web": web}).status_code == 200
    assert client.post(
        "/api/creation/motion/chat",
        headers=headers,
        json={"messages": [{"role": "user", "content": "animate"}]},
    ).status_code == 200

    assert render_base_urls == ["http://127.0.0.1:8000"]
    assert inspect_base_urls == ["http://127.0.0.1:8000"]
    assert chat_base_urls == ["http://127.0.0.1:8000"]


@pytest.mark.parametrize(
    ("base_url", "host"),
    [
        ("http://192.168.1.10:18000", "localhost:9000"),
        ("http://192.168.1.10:18000", "192.168.1.10:18000"),
        ("https://192.168.1.10:18000", "192.168.1.10:18000"),
    ],
)
def test_motion_endpoints_keep_file_fallback_for_non_loopback_access(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, base_url: str, host: str
) -> None:
    render_base_urls, inspect_base_urls, chat_base_urls = _install_endpoint_stubs(monkeypatch)
    client = _make_client(tmp_path, base_url=base_url)
    headers = {"X-OpenDirector-Request": "1", "Host": host}
    web = {"html": "<div>x</div>", "css": ""}

    assert client.post("/api/creation/motion/render-jobs", headers=headers, json={"web": web}).status_code == 200
    assert client.post("/api/creation/motion/inspect-frames", headers=headers, json={"web": web}).status_code == 200
    assert client.post(
        "/api/creation/motion/chat",
        headers=headers,
        json={"messages": [{"role": "user", "content": "animate"}]},
    ).status_code == 200

    assert render_base_urls == [None]
    assert inspect_base_urls == [None]
    assert chat_base_urls == [None]


def test_motion_endpoints_fall_back_to_file_under_lan_ssh_gateway(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    render_base_urls, inspect_base_urls, chat_base_urls = _install_endpoint_stubs(monkeypatch)
    access = LanAccess("192.168.1.5", 18000, b"x" * 40, ssh_browser_port=38000)
    client = _make_client(tmp_path, base_url="http://127.0.0.1:18000", lan_access=access)
    headers = {"X-OpenDirector-Request": "1", "Host": "127.0.0.1:38000"}
    web = {"html": "<div>x</div>", "css": ""}

    assert client.post("/api/creation/motion/render-jobs", headers=headers, json={"web": web}).status_code == 200
    assert client.post("/api/creation/motion/inspect-frames", headers=headers, json={"web": web}).status_code == 200
    assert client.post(
        "/api/creation/motion/chat",
        headers=headers,
        json={"messages": [{"role": "user", "content": "animate"}]},
    ).status_code == 200

    assert render_base_urls == [None]
    assert inspect_base_urls == [None]
    assert chat_base_urls == [None]


def test_render_base_url_prefers_explicit_internal_upstream_and_rejects_invalid_values() -> None:
    from opendirector_api.motion import _render_base_url

    app = SimpleNamespace(state=SimpleNamespace(motion_internal_base_url="http://127.0.0.1:18001"))
    request = _make_request(("127.0.0.1", 8000), host="localhost:9000", app=app)
    assert _render_base_url(request) == "http://127.0.0.1:18001"

    for invalid in (
        "https://127.0.0.1:18001",
        "http://192.168.1.10:18001",
        "http://127.0.0.1:18001/path",
        "http://127.0.0.1:0",
        "http://127.0.0.1:0/",
        "http://[::1",
        "http://127.0.0.1:bad",
        "http://127.0.0.1:65536",
        "http://user:pass@127.0.0.1:18001",
        "not-a-url",
    ):
        app.state.motion_internal_base_url = invalid
        assert _render_base_url(request) is None, invalid

    access = LanAccess("192.168.1.5", 18000, b"x" * 40, ssh_browser_port=38000)
    app.state.motion_internal_base_url = "http://127.0.0.1:18001"
    app.state.lan_access = access
    assert _render_base_url(request) is None


@pytest.mark.parametrize(
    "invalid",
    [
        "http://[::1",
        "http://127.0.0.1:bad",
        "http://127.0.0.1:65536",
        "http://127.0.0.1:0",
    ],
)
def test_motion_endpoints_fall_back_to_file_for_malformed_explicit_internal_upstream(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, invalid: str
) -> None:
    render_base_urls, inspect_base_urls, chat_base_urls = _install_endpoint_stubs(monkeypatch)
    app = FastAPI()
    app.state.motion_internal_base_url = invalid
    app.include_router(motion_routes(MotionGeneration(ModelConfigs(tmp_path), None)))
    client = TestClient(app, base_url="http://127.0.0.1:8000")
    headers = {"X-OpenDirector-Request": "1", "Host": "localhost:9000"}
    web = {"html": "<div>x</div>", "css": ""}
    assert client.post(
        "/api/creation/motion/render-jobs", headers=headers, json={"web": web, "duration": 1.0}
    ).status_code == 200
    assert client.post(
        "/api/creation/motion/inspect-frames", headers=headers, json={"web": web, "duration": 1.0}
    ).status_code == 200
    assert client.post(
        "/api/creation/motion/chat",
        headers=headers,
        json={"messages": [{"role": "user", "content": "animate"}]},
    ).status_code == 200
    assert render_base_urls == [None]
    assert inspect_base_urls == [None]
    assert chat_base_urls == [None]
