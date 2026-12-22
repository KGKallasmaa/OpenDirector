from __future__ import annotations

import asyncio
import json
from pathlib import Path
from typing import Any

from fastapi import FastAPI, Request
from fastapi.testclient import TestClient
import pytest

from opendirector.domain.access import (
    AccessConfig,
    AccessConfigError,
    evaluate_asgi_scope,
    evaluate_request,
    lan_access_config,
    local_access_config,
    loopback_base_url_from_server,
)
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.access import AccessMiddleware, public_base_url, request_access
from opendirector_api.main import create_app

pytestmark = pytest.mark.cpu


def _headers(*items: tuple[str, str]) -> list[tuple[bytes, bytes]]:
    return [(name.encode("latin1"), value.encode("latin1")) for name, value in items]


def _evaluate(
    *,
    peer: str | None = "127.0.0.1",
    server: tuple[object, object] | None = ("127.0.0.1", 8000),
    scheme: str = "http",
    headers: list[tuple[bytes, bytes]] | None = None,
    config: AccessConfig | None = None,
):
    return evaluate_request(
        peer=peer,
        server=server,
        scheme=scheme,
        headers=headers if headers is not None else _headers(("Host", "127.0.0.1:8000")),
        config=config if config is not None else local_access_config(),
    )


def _proxy_config(**overrides: Any) -> AccessConfig:
    values: dict[str, Any] = {
        "allowed_hosts": ("app.example", "internal.example"),
        "allowed_origins": ("https://app.example", "http://internal.example:8080"),
        "trusted_proxies": ("10.0.0.0/8",),
        "allowed_schemes": ("http", "https"),
        "require_local_entry": False,
    }
    values.update(overrides)
    return AccessConfig(**values)


def test_direct_local_request_allows_loopback_and_forwarded_local_port() -> None:
    decision = _evaluate()
    assert decision.allowed
    assert decision.effective_scheme == "http"
    assert decision.secure is False
    assert decision.host == "127.0.0.1"
    assert decision.port == 8000
    assert decision.authority == "127.0.0.1:8000"
    assert decision.public_base_url == "http://127.0.0.1:8000"
    assert decision.client_ip == "127.0.0.1"
    assert decision.is_local_entry is True
    assert decision.local_entry_kind == "loopback"
    assert decision.is_proxied is False
    assert decision.proxy_trusted is False

    forwarded_port = _evaluate(headers=_headers(("Host", "localhost:9000")))
    assert forwarded_port.allowed
    assert forwarded_port.host == "localhost"
    assert forwarded_port.port == 9000
    assert forwarded_port.public_base_url == "http://localhost:9000"


def test_direct_request_from_untrusted_network_is_rejected_for_local_config() -> None:
    decision = _evaluate(
        peer="203.0.113.9",
        headers=_headers(("Host", "localhost:8000")),
    )
    assert not decision.allowed
    assert decision.reason == "local_only"


def test_direct_untrusted_peer_cannot_spoof_any_forwarding_header() -> None:
    for name, value in [
        ("X-Forwarded-For", "203.0.113.5"),
        ("X-Forwarded-Proto", "https"),
        ("X-Forwarded-Host", "app.example"),
        ("X-Forwarded-Port", "443"),
        ("Forwarded", "for=203.0.113.5;proto=https;host=app.example"),
    ]:
        decision = _evaluate(
            peer="198.51.100.8",
            config=_proxy_config(),
            headers=_headers(("Host", "app.example"), (name, value)),
        )
        assert not decision.allowed, name
        assert decision.reason == "untrusted_forwarded_header", name


def test_trusted_direct_proxy_without_forwarding_headers_is_classified() -> None:
    decision = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(("Host", "app.example")),
    )
    assert decision.allowed
    assert decision.is_proxied is False
    assert decision.proxy_trusted is True
    assert decision.effective_scheme == "http"


def test_forwarded_chain_resolves_right_to_left_first_untrusted_hop() -> None:
    decision = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(
            ("Host", "internal.example:8080"),
            (
                "Forwarded",
                'for=203.0.113.5;proto=https;host="app.example", '
                'for=10.0.0.3;proto=http;host=internal.example:8080',
            ),
        ),
    )
    assert decision.allowed
    assert decision.is_proxied is True
    assert decision.proxy_trusted is True
    assert decision.client_ip == "203.0.113.5"
    assert decision.trusted_chain_length == 1
    assert decision.effective_scheme == "https"
    assert decision.secure is True
    assert decision.public_base_url == "https://app.example"
    assert decision.forwarded_via == "forwarded"


def test_forwarded_chain_ignores_spoofed_left_entries_before_first_untrusted_hop() -> None:
    decision = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(
            ("Host", "app.example"),
            (
                "Forwarded",
                "for=198.51.100.9;proto=http;host=evil.example, "
                "for=203.0.113.5;proto=https;host=app.example",
            ),
        ),
    )
    assert decision.allowed
    assert decision.client_ip == "203.0.113.5"
    assert decision.effective_scheme == "https"
    assert decision.public_base_url == "https://app.example"


def test_forwarded_all_trusted_hops_keep_leftmost_hop() -> None:
    decision = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(
            ("Host", "app.example"),
            ("Forwarded", "for=10.0.0.5;proto=https;host=app.example"),
        ),
    )
    assert decision.allowed
    assert decision.client_ip == "10.0.0.5"
    assert decision.trusted_chain_length == 1
    assert decision.effective_scheme == "https"


def test_x_forwarded_chain_resolves_right_to_left_and_restores_public_ingress() -> None:
    decision = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(
            ("Host", "internal.example:8080"),
            ("X-Forwarded-For", "203.0.113.5, 10.0.0.3"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
        ),
    )
    assert decision.allowed
    assert decision.client_ip == "203.0.113.5"
    assert decision.trusted_chain_length == 1
    assert decision.effective_scheme == "https"
    assert decision.public_base_url == "https://app.example"
    assert decision.forwarded_via == "x-forwarded"

    rightmost_untrusted = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(allowed_origins=("https://app.example", "http://app.example")),
        headers=_headers(
            ("Host", "app.example"),
            ("X-Forwarded-For", "203.0.113.5, 198.51.100.7"),
            ("X-Forwarded-Proto", "https"),
        ),
    )
    assert rightmost_untrusted.allowed
    assert rightmost_untrusted.client_ip == "198.51.100.7"
    assert rightmost_untrusted.trusted_chain_length == 0


def test_x_forwarded_port_and_default_ports_shape_public_origin() -> None:
    https_default = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(),
        headers=_headers(
            ("Host", "internal.example:8080"),
            ("X-Forwarded-For", "203.0.113.5"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
            ("X-Forwarded-Port", "443"),
        ),
    )
    assert https_default.allowed
    assert https_default.public_base_url == "https://app.example"

    custom_port = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(allowed_origins=("https://app.example:8443",)),
        headers=_headers(
            ("Host", "internal.example:8080"),
            ("X-Forwarded-For", "203.0.113.5"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
            ("X-Forwarded-Port", "8443"),
            ("Origin", "https://app.example:8443"),
        ),
    )
    assert custom_port.allowed
    assert custom_port.public_base_url == "https://app.example:8443"


@pytest.mark.parametrize(
    ("headers", "reason"),
    [
        ([("Host", "127.0.0.1:8000"), ("Host", "localhost:8000")], "multiple_host"),
        ([], "missing_host"),
        ([("Host", "evil@localhost")], "invalid_host"),
        ([("Host", "localhost:bad")], "invalid_host"),
        ([("Host", "localhost:0")], "invalid_host"),
        ([("Host", "localhost:8000"), ("Origin", "null")], "invalid_origin"),
        ([("Host", "localhost:8000"), ("Origin", "http://localhost:8000/")], "invalid_origin"),
        (
            [("Host", "localhost:8000"), ("Origin", "http://localhost:8000"), ("Origin", "http://localhost:8000")],
            "multiple_origin",
        ),
        ([("Host", "localhost:8000"), ("Origin", "https://localhost:8000")], "origin_not_allowed"),
        ([("Host", "localhost:8000"), ("Origin", "http://evil.example")], "origin_not_allowed"),
        ([("Host", "localhost:8000"), ("Sec-Fetch-Site", "cross-site")], "cross_site"),
        ([("Host", "localhost:8000"), ("Sec-Fetch-Site", "same-site")], "cross_site"),
        ([("Host", "localhost:8000"), ("Sec-Fetch-Site", "bogus")], "invalid_fetch_site"),
        (
            [("Host", "localhost:8000"), ("Sec-Fetch-Site", "same-origin"), ("Sec-Fetch-Site", "same-origin")],
            "invalid_fetch_site",
        ),
        ([("Host", "evil.example")], "host_not_allowed"),
    ],
)
def test_direct_header_rejections(headers: list[tuple[str, str]], reason: str) -> None:
    decision = _evaluate(headers=_headers(*headers))
    assert not decision.allowed
    assert decision.reason == reason


def test_origin_and_fetch_site_allowlists_accept_expected_values() -> None:
    decision = _evaluate(
        headers=_headers(
            ("Host", "localhost:8000"),
            ("Origin", "http://localhost:5173"),
            ("Sec-Fetch-Site", "same-origin"),
        ),
    )
    assert decision.allowed

    none = _evaluate(headers=_headers(("Host", "localhost:8000"), ("Sec-Fetch-Site", "none")))
    assert none.allowed


def test_host_allowlist_supports_ports_ipv4_ipv6_and_wildcards() -> None:
    config = AccessConfig(
        allowed_hosts=("127.0.0.1:8000", "[::1]:9000", "*.example.com"),
        allowed_origins=("http://127.0.0.1:8000", "http://[::1]:9000", "https://*.example.com"),
        allowed_schemes=("http", "https"),
    )
    allowed_v4 = _evaluate(
        peer="127.0.0.1",
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:8000")),
        config=config,
    )
    assert allowed_v4.allowed
    wrong_port = _evaluate(
        peer="127.0.0.1",
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:8001")),
        config=config,
    )
    assert not wrong_port.allowed and wrong_port.reason == "host_not_allowed"
    allowed_v6 = _evaluate(
        peer="::1",
        scheme="http",
        headers=_headers(("Host", "[::1]:9000")),
        config=config,
    )
    assert allowed_v6.allowed
    assert allowed_v6.host == "::1"
    assert allowed_v6.public_base_url == "http://[::1]:9000"
    subdomain = _evaluate(
        peer="203.0.113.10",
        scheme="https",
        headers=_headers(("Host", "media.example.com"), ("Origin", "https://media.example.com")),
        config=config,
    )
    assert subdomain.allowed
    assert subdomain.public_base_url == "https://media.example.com"


def test_ipv6_host_origin_and_mapped_loopback_peer() -> None:
    config = AccessConfig(
        allowed_hosts=("::1",),
        allowed_origins=("http://[::1]:8000",),
        allowed_schemes=("http",),
        require_local_entry=True,
    )
    decision = _evaluate(
        peer="::ffff:127.0.0.1",
        server=("::", 8000),
        headers=_headers(("Host", "[::1]:8000"), ("Origin", "http://[::1]:8000")),
        config=config,
    )
    assert decision.allowed
    assert decision.client_ip == "127.0.0.1"
    assert decision.local_entry_kind == "loopback"
    assert decision.public_base_url == "http://[::1]:8000"


def test_forwarding_header_duplicates_conflicts_and_malformed_values_are_rejected() -> None:
    cases = [
        (
            [("Host", "app.example"), ("Forwarded", "for=203.0.113.5"), ("Forwarded", "for=203.0.113.6")],
            "duplicate_forwarding_header",
        ),
        (
            [("Host", "app.example"), ("X-Forwarded-For", "203.0.113.5"), ("X-Forwarded-For", "203.0.113.6")],
            "duplicate_forwarding_header",
        ),
        (
            [("Host", "app.example"), ("X-Forwarded-Proto", "https"), ("X-Forwarded-Proto", "https")],
            "duplicate_forwarding_header",
        ),
        (
            [
                ("Host", "app.example"),
                ("Forwarded", "for=203.0.113.5;proto=https"),
                ("X-Forwarded-For", "203.0.113.5"),
            ],
            "conflicting_forwarding_headers",
        ),
        ([("Host", "app.example"), ("Forwarded", "proto=https")], "malformed_forwarded_header"),
        ([("Host", "app.example"), ("Forwarded", "for=unknown;proto=https")], "malformed_forwarded_header"),
        ([("Host", "app.example"), ("Forwarded", "for=203.0.113.5;proto=ftp")], "malformed_forwarded_header"),
        (
            [("Host", "app.example"), ("Forwarded", "for=203.0.113.5;proto=https;proto=http")],
            "malformed_forwarded_header",
        ),
        (
            [("Host", "app.example"), ("Forwarded", 'for="203.0.113.5;proto=https')],
            "malformed_forwarded_header",
        ),
        ([("Host", "app.example"), ("X-Forwarded-For", "203.0.113.5,")], "malformed_forwarded_header"),
        ([("Host", "app.example"), ("X-Forwarded-For", "not-an-ip")], "malformed_forwarded_header"),
        (
            [("Host", "app.example"), ("X-Forwarded-For", "203.0.113.5"), ("X-Forwarded-Proto", "https, http")],
            "malformed_forwarded_header",
        ),
        (
            [
                ("Host", "app.example"),
                ("X-Forwarded-For", "203.0.113.5"),
                ("X-Forwarded-Host", "app.example:443"),
                ("X-Forwarded-Port", "8443"),
            ],
            "malformed_forwarded_header",
        ),
    ]
    for headers, reason in cases:
        decision = _evaluate(peer="10.0.0.2", config=_proxy_config(), headers=_headers(*headers))
        assert not decision.allowed, headers
        assert decision.reason == reason, (headers, decision.reason)


def test_scheme_rules_direct_vs_proxied_and_config_restrictions() -> None:
    direct_https = _evaluate(
        peer="127.0.0.1",
        scheme="https",
        headers=_headers(("Host", "localhost:8000")),
        config=AccessConfig(
            allowed_hosts=("localhost",),
            allowed_origins=("https://localhost:*",),
            allowed_schemes=("https",),
        ),
    )
    assert direct_https.allowed
    assert direct_https.secure is True
    assert direct_https.public_base_url == "https://localhost:8000"

    default_https = _evaluate(
        peer="127.0.0.1",
        scheme="https",
        headers=_headers(("Host", "localhost:8000")),
    )
    assert not default_https.allowed
    assert default_https.reason == "invalid_scheme"

    proxied_no_proto = _evaluate(
        peer="10.0.0.2",
        scheme="http",
        config=_proxy_config(allowed_origins=("http://app.example",)),
        headers=_headers(("Host", "app.example"), ("X-Forwarded-For", "203.0.113.5")),
    )
    assert proxied_no_proto.allowed
    assert proxied_no_proto.effective_scheme == "http"
    assert proxied_no_proto.secure is False

    invalid_transport = _evaluate(scheme="ftp")
    assert not invalid_transport.allowed
    assert invalid_transport.reason == "invalid_scheme"


def test_local_entry_classification_supports_loopback_aliases_and_container_bridge() -> None:
    assert _evaluate(peer="testclient", headers=_headers(("Host", "testserver"))).local_entry_kind == "local_alias"

    container = local_access_config(container=True)
    decision = _evaluate(
        peer="172.17.0.1",
        server=("0.0.0.0", 8000),
        headers=_headers(("Host", "localhost:8000")),
        config=container,
    )
    assert decision.allowed
    assert decision.is_local_entry is True
    assert decision.local_entry_kind == "container_bridge"

    non_container = _evaluate(
        peer="172.17.0.1",
        server=("0.0.0.0", 8000),
        headers=_headers(("Host", "localhost:8000")),
        config=local_access_config(),
    )
    assert not non_container.allowed
    assert non_container.reason == "local_only"

    local_network = _evaluate(
        peer="192.168.50.7",
        config=AccessConfig(
            allowed_hosts=("localhost",),
            allowed_origins=("http://localhost:*",),
            require_local_entry=True,
            local_networks=("192.168.50.0/24",),
        ),
        headers=_headers(("Host", "localhost:8000")),
    )
    assert local_network.allowed
    assert local_network.local_entry_kind == "local_network"


def test_local_entry_through_trusted_proxy_uses_resolved_client_not_proxy_peer() -> None:
    local_client = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(require_local_entry=True),
        headers=_headers(
            ("Host", "app.example"),
            ("X-Forwarded-For", "127.0.0.1"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
        ),
    )
    assert local_client.allowed
    assert local_client.client_ip == "127.0.0.1"
    assert local_client.is_local_entry is True
    assert local_client.local_entry_kind == "loopback"

    remote_client = _evaluate(
        peer="10.0.0.2",
        config=_proxy_config(require_local_entry=True),
        headers=_headers(
            ("Host", "app.example"),
            ("X-Forwarded-For", "203.0.113.5"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
        ),
    )
    assert not remote_client.allowed
    assert remote_client.reason == "local_only"


def test_config_validation_and_loopback_server_normalization() -> None:
    with pytest.raises(AccessConfigError):
        AccessConfig(allowed_hosts=())
    with pytest.raises(AccessConfigError):
        AccessConfig(trusted_proxies=("not-a-network",))
    with pytest.raises(AccessConfigError):
        AccessConfig(allowed_schemes=("ftp",))

    assert loopback_base_url_from_server(("127.0.0.1", 8000)) == "http://127.0.0.1:8000"
    assert loopback_base_url_from_server(("localhost", 8000)) == "http://localhost:8000"
    assert loopback_base_url_from_server(("0.0.0.0", 8000)) == "http://127.0.0.1:8000"
    assert loopback_base_url_from_server(("::", 8000)) == "http://[::1]:8000"
    assert loopback_base_url_from_server(("0:0:0:0:0:0:0:0", 8000)) == "http://[::1]:8000"
    assert loopback_base_url_from_server(("[::1]", 8000)) == "http://[::1]:8000"
    for invalid in [None, (), ("127.0.0.1",), ("127.0.0.1", 0), ("127.0.0.1", 65536),
                    ("127.0.0.1", "8000"), ("127.0.0.1", True), ("192.168.1.10", 8000),
                    ("example.com", 8000), ("127.0.0.1.evil.example", 8000)]:
        assert loopback_base_url_from_server(invalid) is None, invalid


def test_lan_config_matches_exact_authority_and_ssh_gateway_semantics() -> None:
    lan_https = lan_access_config("192.168.1.5:18000", scheme="https")
    allowed = _evaluate(
        peer="192.168.1.20",
        server=("192.168.1.5", 18000),
        scheme="https",
        headers=_headers(
            ("Host", "192.168.1.5:18000"),
            ("Origin", "https://192.168.1.5:18000"),
            ("Sec-Fetch-Site", "same-origin"),
        ),
        config=lan_https,
    )
    assert allowed.allowed
    assert allowed.secure is True

    wrong_host = _evaluate(
        peer="192.168.1.20",
        server=("192.168.1.5", 18000),
        scheme="https",
        headers=_headers(("Host", "localhost:18000")),
        config=lan_https,
    )
    assert not wrong_host.allowed

    forwarded = _evaluate(
        peer="192.168.1.20",
        server=("192.168.1.5", 18000),
        scheme="https",
        headers=_headers(("Host", "192.168.1.5:18000"), ("X-Forwarded-For", "127.0.0.1")),
        config=lan_https,
    )
    assert not forwarded.allowed
    assert forwarded.reason == "untrusted_forwarded_header"

    ssh = lan_access_config(
        "127.0.0.1:38000",
        scheme="http",
        required_server_hosts=("127.0.0.1",),
        require_local_entry=True,
    )
    assert _evaluate(
        peer="127.0.0.1",
        server=("127.0.0.1", 18000),
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:38000"), ("Origin", "http://127.0.0.1:38000")),
        config=ssh,
    ).allowed
    assert not _evaluate(
        peer="192.168.1.20",
        server=("127.0.0.1", 18000),
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:38000")),
        config=ssh,
    ).allowed
    assert not _evaluate(
        peer="127.0.0.1",
        server=("192.168.1.5", 18000),
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:38000")),
        config=ssh,
    ).allowed


class _ProbeApp:
    def __init__(self) -> None:
        self.calls: list[dict[str, Any]] = []

    async def __call__(self, scope, receive, send) -> None:
        decision = request_access(type("Req", (), {"scope": scope})())
        self.calls.append({"scope": scope, "decision": decision})
        body = json.dumps({
            "scheme": scope["scheme"],
            "client": scope.get("client"),
            "publicBaseUrl": decision.public_base_url if decision else None,
            "secure": decision.secure if decision else None,
            "local": decision.is_local_entry if decision else None,
        }).encode()
        await send({"type": "http.response.start", "status": 200,
                    "headers": [(b"content-type", b"application/json")]})
        await send({"type": "http.response.body", "body": body})


def _run_asgi(app, scope) -> tuple[dict[str, Any], list[bytes]]:
    sent: list[dict[str, Any]] = []
    payload = b""

    async def receive():
        return {"type": "http.request", "body": payload, "more_body": False}

    async def send(message):
        sent.append(message)

    asyncio.run(app(scope, receive, send))
    start = next(item for item in sent if item["type"] == "http.response.start")
    body = b"".join(item.get("body", b"") for item in sent if item["type"] == "http.response.body")
    return start, body


def _asgi_scope(*headers: tuple[str, str], peer: str = "127.0.0.1",
                server: tuple[str, int] = ("127.0.0.1", 8000), scheme: str = "http",
                path: str = "/api/health") -> dict[str, Any]:
    return {
        "type": "http",
        "http_version": "1.1",
        "method": "GET",
        "scheme": scheme,
        "path": path,
        "raw_path": path.encode(),
        "query_string": b"",
        "headers": _headers(*headers) if headers else _headers(("Host", "127.0.0.1:8000")),
        "client": (peer, 12345),
        "server": server,
    }


def test_asgi_middleware_rejects_duplicate_host_and_restores_trusted_proxy_scope() -> None:
    probe = _ProbeApp()
    middleware = AccessMiddleware(probe, local_access_config())
    start, body = _run_asgi(
        middleware,
        _asgi_scope(("Host", "localhost:8000"), ("Host", "localhost:8000")),
    )
    assert start["status"] == 403
    assert json.loads(body.decode())["code"] == "local_only"
    assert probe.calls == []

    proxy_probe = _ProbeApp()
    proxy_middleware = AccessMiddleware(proxy_probe, _proxy_config())
    start, body = _run_asgi(
        proxy_middleware,
        _asgi_scope(
            ("Host", "internal.example:8080"),
            ("X-Forwarded-For", "203.0.113.5"),
            ("X-Forwarded-Proto", "https"),
            ("X-Forwarded-Host", "app.example"),
            ("Origin", "https://app.example"),
            peer="10.0.0.2",
        ),
    )
    assert start["status"] == 200
    result = json.loads(body.decode())
    assert result == {
        "scheme": "https",
        "client": ["203.0.113.5", 12345],
        "publicBaseUrl": "https://app.example",
        "secure": True,
        "local": False,
    }
    assert len(proxy_probe.calls) == 1


def test_api_rejects_invalid_ingress_before_route_and_streaming_validation(tmp_path: Path) -> None:
    app = create_app(LocalProjects(tmp_path))
    calls: list[str] = []

    @app.get("/api/access-probe")
    def probe(request: Request):
        decision = request_access(request)
        calls.append("probe")
        return {
            "scheme": request.scope["scheme"],
            "publicBaseUrl": decision.public_base_url if decision else None,
        }

    with TestClient(app) as client:
        headers = {"X-OpenDirector-Request": "1"}
        assert client.get("/api/health", headers={**headers, "Host": "localhost:9000"}).status_code == 200
        assert client.get("/api/health", headers={**headers, "Host": "evil.example"}).status_code == 403
        assert client.get(
            "/api/health", headers={**headers, "Origin": "https://localhost:8000"}
        ).status_code == 403
        assert client.get(
            "/api/health", headers={**headers, "Sec-Fetch-Site": "cross-site"}
        ).status_code == 403
        assert client.get(
            "/api/health", headers={**headers, "X-Forwarded-For": "203.0.113.5"}
        ).status_code == 403
        assert client.get("/api/access-probe", headers=headers).json()["scheme"] == "http"
        assert calls == ["probe"]

        rejected = client.post(
            "/api/creation/motion/chat",
            headers={**headers, "Host": "evil.example"},
            content=b"",
        )
        assert rejected.status_code == 403
        assert rejected.headers["content-type"].startswith("application/json")
        assert calls == ["probe"]


def test_api_trusted_proxy_restores_public_ingress_while_keeping_internal_entry_decision(tmp_path: Path) -> None:
    config = _proxy_config(allowed_hosts=("app.example", "internal.example:8080"))
    app = create_app(LocalProjects(tmp_path), access_config=config)

    @app.get("/api/access-probe")
    def probe(request: Request):
        decision = request_access(request)
        return {
            "scheme": request.scope["scheme"],
            "urlScheme": request.url.scheme,
            "client": request.client.host if request.client else None,
            "publicBaseUrl": public_base_url(request),
            "isProxied": decision.is_proxied if decision else None,
            "forwardedVia": decision.forwarded_via if decision else None,
        }

    with TestClient(app, client=("10.0.0.2", 40000), base_url="http://127.0.0.1:8000") as client:
        response = client.get(
            "/api/access-probe",
            headers={
                "X-OpenDirector-Request": "1",
                "Host": "internal.example:8080",
                "Origin": "https://app.example",
                "X-Forwarded-For": "203.0.113.5",
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "app.example",
            },
        )
        assert response.status_code == 200
        assert response.json() == {
            "scheme": "https",
            "urlScheme": "https",
            "client": "203.0.113.5",
            "publicBaseUrl": "https://app.example",
            "isProxied": True,
            "forwardedVia": "x-forwarded",
        }
        rejected = client.get(
            "/api/health",
            headers={
                "X-OpenDirector-Request": "1",
                "Host": "internal.example:8080",
                "Forwarded": "for=203.0.113.5;proto=https;host=app.example",
                "X-Forwarded-For": "203.0.113.5",
            },
        )
        assert rejected.status_code == 403


def test_server_and_desktop_disable_uvicorn_proxy_headers(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    import io
    import sys
    from types import SimpleNamespace

    import opendirector_api.desktop as desktop
    import opendirector_api.server as server_module

    server_captured: dict[str, Any] = {}

    class FakeServer:
        def __init__(self, config: Any) -> None:
            server_captured["config"] = config
            self.should_exit = False

        async def serve(self, sockets: Any = None) -> None:
            await asyncio.sleep(0)
            self.should_exit = True

        def run(self) -> None:
            server_captured["ran"] = True

    monkeypatch.setattr(server_module.uvicorn, "Config", lambda *args, **kwargs: kwargs)
    monkeypatch.setattr(server_module.uvicorn, "Server", FakeServer)
    monkeypatch.setattr(server_module, "initialize_folders", lambda *args: SimpleNamespace(
        repository=tmp_path, unavailable=False,
    ))
    monkeypatch.setattr(sys, "argv", ["opendirector", "--port", "8123"])
    server_module.main()
    assert server_captured["config"]["proxy_headers"] is False
    assert server_captured.get("ran") is True

    desktop_captured: dict[str, Any] = {}

    class FakeDesktopServer(FakeServer):
        def __init__(self, config: Any) -> None:
            super().__init__(config)
            desktop_captured["config"] = config

        async def serve(self, sockets: Any = None) -> None:
            await asyncio.sleep(0)
            self.should_exit = True

    class FakeListener:
        def getsockname(self) -> tuple[str, int]:
            return ("127.0.0.1", 18000)

        def close(self) -> None:
            desktop_captured["closed"] = True

    class FakeApp:
        state = SimpleNamespace(project_store=None, desktop_activity=lambda: {})

        def include_router(self, router: Any) -> None:
            return None

    monkeypatch.setattr(desktop.uvicorn, "Config", lambda *args, **kwargs: kwargs)
    monkeypatch.setattr(desktop.uvicorn, "Server", FakeDesktopServer)
    monkeypatch.setattr(desktop, "runtime_check", lambda: {"python": "3.11"})
    monkeypatch.setattr(desktop, "initialize_folders", lambda: None)
    monkeypatch.setattr(desktop, "create_app", lambda **kwargs: FakeApp())
    monkeypatch.setattr(desktop, "bind_local_listener", lambda preferred: FakeListener())
    monkeypatch.setattr(desktop.sys, "stdin", io.StringIO(""))
    monkeypatch.setattr(desktop.sys, "stdout", io.StringIO())
    asyncio.run(desktop.serve())
    assert desktop_captured["config"]["proxy_headers"] is False
    assert desktop_captured["closed"] is True


def test_api_trusted_proxy_internal_loopback_requests_require_process_token(
    tmp_path: Path,
) -> None:
    config = _proxy_config(
        allowed_hosts=("app.example",),
        allowed_origins=("https://app.example",),
        trusted_proxies=("10.0.0.0/8", "127.0.0.1/32"),
    )
    app = create_app(LocalProjects(tmp_path), access_config=config)
    token = app.state.internal_access_token
    assert isinstance(token, str) and len(token) >= 32

    with TestClient(app, client=("10.0.0.2", 40000), base_url="http://127.0.0.1:8000") as proxied:
        response = proxied.get(
            "/api/health",
            headers={
                "X-OpenDirector-Request": "1",
                "Host": "app.example",
                "Origin": "https://app.example",
                "X-Forwarded-For": "203.0.113.5",
                "X-Forwarded-Proto": "https",
                "X-Forwarded-Host": "app.example",
            },
        )
        assert response.status_code == 200

    from opendirector.application.motion.motion_web_render import motion_web_render_manager

    page_token = motion_web_render_manager.register_page("<html>internal render ok</html>")
    try:
        with TestClient(app, client=("127.0.0.1", 50000), base_url="http://127.0.0.1:8000") as local:
            internal_headers = {
                "X-OpenDirector-Request": "1",
                "Host": "127.0.0.1:8000",
                "X-OpenDirector-Internal": token,
            }
            page_path = f"/api/creation/motion/render-page/{page_token}"
            internal = local.get(page_path, headers=internal_headers)
            assert internal.status_code == 200
            assert "internal render ok" in internal.text
            assert local.get(
                page_path,
                headers={k: v for k, v in internal_headers.items() if k != "X-OpenDirector-Internal"},
            ).status_code == 403
            assert local.get(
                page_path,
                headers={**internal_headers, "X-OpenDirector-Internal": "wrong"},
            ).status_code == 403
            assert local.post(
                "/api/health",
                headers=internal_headers,
            ).status_code == 403
            assert local.get(
                page_path,
                headers={**internal_headers, "X-Forwarded-For": "203.0.113.5"},
            ).status_code == 403
    finally:
        motion_web_render_manager.remove_page(page_token)

    remote_headers = {
        "X-OpenDirector-Request": "1",
        "Host": "127.0.0.1:8000",
        "X-OpenDirector-Internal": token,
    }
    with TestClient(app, client=("10.0.0.2", 40000), base_url="http://127.0.0.1:8000") as remote:
        assert remote.get("/api/health", headers=remote_headers).status_code == 403


def test_pure_internal_token_requires_matching_token_and_loopback_get() -> None:
    config = AccessConfig(
        allowed_hosts=("app.example",),
        allowed_origins=("https://app.example",),
        allowed_schemes=("http", "https"),
        internal_token="secret-token",
    )
    headers = _headers(
        ("Host", "127.0.0.1:8000"),
        ("X-OpenDirector-Internal", "secret-token"),
    )
    decision = evaluate_request(
        peer="127.0.0.1",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=headers,
        config=config,
        method="GET",
    )
    assert decision.allowed
    assert decision.is_internal is True
    assert decision.is_local_entry is True
    assert decision.public_base_url is None

    wrong = evaluate_request(
        peer="127.0.0.1",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=_headers(("Host", "127.0.0.1:8000"), ("X-OpenDirector-Internal", "wrong")),
        config=config,
        method="GET",
    )
    assert not wrong.allowed and wrong.reason == "invalid_internal_token"

    duplicate = evaluate_request(
        peer="127.0.0.1",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=_headers(
            ("Host", "127.0.0.1:8000"),
            ("X-OpenDirector-Internal", "secret-token"),
            ("X-OpenDirector-Internal", "secret-token"),
        ),
        config=config,
        method="GET",
    )
    assert not duplicate.allowed and duplicate.reason == "invalid_internal_token"

    wrong_method = evaluate_request(
        peer="127.0.0.1",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=headers,
        config=config,
        method="POST",
    )
    assert not wrong_method.allowed and wrong_method.reason == "invalid_internal_request"

    proxied_loopback = evaluate_request(
        peer="127.0.0.1",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=_headers(
            ("Host", "127.0.0.1:8000"),
            ("X-OpenDirector-Internal", "secret-token"),
            ("X-Forwarded-For", "203.0.113.5"),
        ),
        config=config,
        method="GET",
    )
    assert not proxied_loopback.allowed and proxied_loopback.reason == "invalid_internal_request"

    non_loopback = evaluate_request(
        peer="10.0.0.2",
        server=("127.0.0.1", 8000),
        scheme="http",
        headers=headers,
        config=config,
        method="GET",
    )
    assert not non_loopback.allowed and non_loopback.reason == "invalid_internal_request"


def test_create_app_exposes_explicit_motion_internal_upstream(tmp_path: Path) -> None:
    app = create_app(
        LocalProjects(tmp_path),
        motion_internal_base_url="http://127.0.0.1:18001",
    )
    assert app.state.motion_internal_base_url == "http://127.0.0.1:18001"
