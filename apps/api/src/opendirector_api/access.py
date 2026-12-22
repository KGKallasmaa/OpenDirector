"""Thin ASGI adapter for the framework-independent access rules."""

from __future__ import annotations

from collections.abc import Callable
import json
from typing import Any

from opendirector.domain.access import AccessConfig, AccessDecision, evaluate_asgi_scope
from opendirector_api.localization import localized_error_for_language

_REJECTION_BY_REASON = {
    "host_not_allowed": ("local_only", "仅允许本机访问项目服务。"),
    "missing_host": ("local_only", "仅允许本机访问项目服务。"),
    "multiple_host": ("local_only", "仅允许本机访问项目服务。"),
    "invalid_host": ("local_only", "仅允许本机访问项目服务。"),
    "local_only": ("local_only", "仅允许本机访问项目服务。"),
    "server_not_allowed": ("local_only", "仅允许本机访问项目服务。"),
    "invalid_server": ("local_only", "仅允许本机访问项目服务。"),
    "origin_not_allowed": ("cross_origin", "不允许来自其他站点的文件访问。"),
    "multiple_origin": ("cross_origin", "不允许来自其他站点的文件访问。"),
    "invalid_origin": ("cross_origin", "不允许来自其他站点的文件访问。"),
    "cross_site": ("cross_origin", "不允许来自其他站点的文件访问。"),
    "untrusted_forwarded_header": ("invalid_local_request", "无效的本地应用请求。"),
    "duplicate_forwarding_header": ("invalid_local_request", "无效的本地应用请求。"),
    "conflicting_forwarding_headers": ("invalid_local_request", "无效的本地应用请求。"),
    "malformed_forwarded_header": ("invalid_local_request", "无效的本地应用请求。"),
    "invalid_scheme": ("invalid_local_request", "无效的本地应用请求。"),
    "invalid_fetch_site": ("invalid_local_request", "无效的本地应用请求。"),
    "invalid_internal_token": ("invalid_local_request", "无效的本地应用请求。"),
    "invalid_internal_request": ("invalid_local_request", "无效的本地应用请求。"),
}

ConfigResolver = Callable[[dict[str, Any]], AccessConfig]


class AccessMiddleware:
    """Validate raw ASGI requests before routing or streaming starts.

    The middleware reads ``scope['headers']`` directly so duplicate ``Host``,
    ``Origin`` and forwarding headers are preserved.  Valid requests have their
    effective scheme, resolved client and trusted ingress decision exposed on
    the scope and in ``request.state.access``.
    """

    def __init__(self, app: Callable[..., Any], config: AccessConfig | ConfigResolver) -> None:
        self.app = app
        self.config = config

    async def __call__(self, scope: dict[str, Any], receive: Callable[..., Any], send: Callable[..., Any]) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        config = self.config(scope) if callable(self.config) else self.config
        decision = evaluate_asgi_scope(scope, config)
        if not decision.allowed:
            await _send_rejection(scope, decision, send)
            return
        updated = dict(scope)
        if decision.effective_scheme:
            updated["scheme"] = decision.effective_scheme
        if decision.client_ip:
            original = scope.get("client")
            port = original[1] if isinstance(original, (list, tuple)) and len(original) == 2 else 0
            updated["client"] = (decision.client_ip, port)
        updated["opendirector.access"] = decision
        state = dict(scope.get("state") or {})
        state["access"] = decision
        updated["state"] = state
        await self.app(updated, receive, send)


def evaluate_scope(scope: dict[str, Any], config: AccessConfig | ConfigResolver) -> AccessDecision:
    resolved = config(scope) if callable(config) else config
    return evaluate_asgi_scope(scope, resolved)


def access_decision(scope: dict[str, Any]) -> AccessDecision | None:
    decision = scope.get("opendirector.access")
    if isinstance(decision, AccessDecision):
        return decision
    state = scope.get("state")
    if isinstance(state, dict):
        decision = state.get("access")
        if isinstance(decision, AccessDecision):
            return decision
    return None


def request_access(request: Any) -> AccessDecision | None:
    """Read the trusted access decision attached by :class:`AccessMiddleware`."""

    scope = getattr(request, "scope", None)
    return access_decision(scope) if isinstance(scope, dict) else None


def public_base_url(request: Any) -> str | None:
    """Trusted public ingress URL restored from the proxy chain, if any."""

    decision = request_access(request)
    return decision.public_base_url if decision is not None else None


async def _send_rejection(
    scope: dict[str, Any], decision: AccessDecision, send: Callable[..., Any]
) -> None:
    code, chinese = _REJECTION_BY_REASON.get(
        decision.reason or "", ("invalid_local_request", "无效的本地应用请求。")
    )
    language = _header_value(scope.get("headers") or (), "accept-language")
    detail = localized_error_for_language(language, chinese=chinese, status=403, code=code)
    body = json.dumps({"detail": detail, "code": code}, ensure_ascii=False).encode("utf-8")
    headers = [
        (b"content-type", b"application/json; charset=utf-8"),
        (b"content-length", str(len(body)).encode("ascii")),
        (b"cache-control", b"no-store"),
    ]
    await send({"type": "http.response.start", "status": 403, "headers": headers})
    await send({"type": "http.response.body", "body": body})


def _header_value(headers: Any, name: str) -> str | None:
    target = name.lower().encode("latin1")
    for raw_name, raw_value in headers:
        key = raw_name.lower() if isinstance(raw_name, bytes) else str(raw_name).lower().encode("latin1")
        if key == target:
            return raw_value.decode("latin1") if isinstance(raw_value, bytes) else str(raw_value)
    return None
