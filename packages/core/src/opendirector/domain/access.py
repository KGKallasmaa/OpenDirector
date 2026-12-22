"""Framework-independent request ingress classification and validation.

This module owns the rules for deciding whether an HTTP request reached the
service through an allowed entry point.  It intentionally has no dependency on
FastAPI, Starlette or uvicorn so the same rules can be unit-tested directly and
reused by D2/D3 adapters.

The caller supplies the raw connection facts from the server (``peer``,
``server`` and direct ``scheme``) plus the raw headers in their original order,
including duplicate entries.  Client supplied forwarding headers are only
interpreted when the direct peer is explicitly configured as a trusted proxy.
"""

from __future__ import annotations

from dataclasses import dataclass
from functools import lru_cache
from hmac import compare_digest
import ipaddress
import re
from collections.abc import Mapping, Sequence
from typing import Any, Iterable

IPAddress = ipaddress.IPv4Address | ipaddress.IPv6Address
IPNetwork = ipaddress.IPv4Network | ipaddress.IPv6Network

DEFAULT_HOSTS = ("localhost", "127.0.0.1", "::1")
DEFAULT_ORIGINS = ("http://localhost:*", "http://127.0.0.1:*", "http://[::1]:*")
DEFAULT_CONTAINER_BRIDGE_NETWORKS = ("10.0.0.0/8", "172.16.0.0/12", "192.168.0.0/16")
FORWARDING_HEADERS = frozenset(
    {"forwarded", "x-forwarded-for", "x-forwarded-proto", "x-forwarded-host", "x-forwarded-port"}
)
INTERNAL_ACCESS_HEADER = "X-OpenDirector-Internal"
_INTERNAL_HEADER_NAME = INTERNAL_ACCESS_HEADER.lower()
FETCH_SITE_VALUES = frozenset({"same-origin", "same-site", "cross-site", "none"})
_SCHEMES = frozenset({"http", "https"})
_DEFAULT_PORTS = {"http": 80, "https": 443}
_HOST_LABEL_RE = re.compile(r"^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$")
_TOKEN_RE = re.compile(r"^[A-Za-z0-9!#$%&'*+\-.^_`|~]+$")
_CONTROL_RE = re.compile(r"[\x00-\x1f\x7f]")


class AccessConfigError(ValueError):
    """Raised when an access configuration cannot be interpreted safely."""


@dataclass(frozen=True)
class AccessConfig:
    """Immutable ingress policy.

    ``allowed_hosts`` entries are hostnames, IPv4 or bracketed/raw IPv6
    addresses, optionally followed by ``:port``.  An entry without a port
    permits any port; a leading ``*.`` matches subdomains.
    ``allowed_origins`` entries are full ``scheme://host[:port]`` origins;
    ``:*`` permits any port, otherwise the default port of the scheme is
    implied when omitted.
    ``trusted_proxies``, ``local_networks`` and ``container_networks`` accept
    IP addresses or CIDR ranges.  ``local_peer_aliases`` are non-IP peer names
    used by in-process test clients.
    """

    allowed_hosts: tuple[str, ...] = DEFAULT_HOSTS
    allowed_origins: tuple[str, ...] = DEFAULT_ORIGINS
    trusted_proxies: tuple[str, ...] = ()
    allowed_schemes: tuple[str, ...] = ("http", "https")
    allowed_fetch_sites: tuple[str, ...] = ("same-origin", "none")
    require_local_entry: bool = False
    local_networks: tuple[str, ...] = ()
    container_networks: tuple[str, ...] = ()
    local_peer_aliases: tuple[str, ...] = ()
    required_server_hosts: tuple[str, ...] = ()
    internal_token: str | None = None

    def __post_init__(self) -> None:
        for name in (
            "allowed_hosts", "allowed_origins", "trusted_proxies", "allowed_schemes",
            "allowed_fetch_sites", "local_networks", "container_networks",
            "local_peer_aliases", "required_server_hosts",
        ):
            object.__setattr__(self, name, tuple(getattr(self, name)))
        if not self.allowed_hosts:
            raise AccessConfigError("allowed_hosts must not be empty")
        if not self.allowed_schemes or any(value not in _SCHEMES for value in self.allowed_schemes):
            raise AccessConfigError("allowed_schemes must contain http and/or https")
        if any(value not in FETCH_SITE_VALUES for value in self.allowed_fetch_sites):
            raise AccessConfigError("allowed_fetch_sites contains an unsupported value")
        for entry in self.allowed_hosts:
            _parse_host_pattern(entry)
        for entry in self.allowed_origins:
            _parse_origin_pattern(entry)
        for group in (self.trusted_proxies, self.local_networks, self.container_networks):
            _parse_networks(group)
        for host in self.required_server_hosts:
            _normalize_bind_name(host)
        for alias in self.local_peer_aliases:
            if not alias.strip():
                raise AccessConfigError("local_peer_aliases must not contain empty names")
        if self.internal_token is not None and (
            not isinstance(self.internal_token, str) or not self.internal_token
        ):
            raise AccessConfigError("internal_token must be a non-empty string")


@dataclass(frozen=True)
class AccessDecision:
    """Result of evaluating one request against an :class:`AccessConfig`."""

    allowed: bool
    reason: str | None = None
    effective_scheme: str | None = None
    secure: bool = False
    host: str | None = None
    port: int | None = None
    authority: str | None = None
    public_base_url: str | None = None
    client_ip: str | None = None
    is_proxied: bool = False
    proxy_trusted: bool = False
    trusted_chain_length: int = 0
    is_local_entry: bool = False
    local_entry_kind: str | None = None
    forwarded_via: str | None = None
    is_internal: bool = False


@dataclass(frozen=True)
class _Authority:
    host: str
    port: int | None = None


@dataclass(frozen=True)
class _HostPattern:
    host: str
    port: int | None = None


@dataclass(frozen=True)
class _OriginPattern:
    scheme: str
    host: str
    port: int | str


def local_access_config(*, container: bool = False) -> AccessConfig:
    """Default local-only configuration used by the API process."""

    return AccessConfig(
        allowed_hosts=("localhost", "127.0.0.1", "::1", "testserver"),
        allowed_origins=DEFAULT_ORIGINS,
        allowed_schemes=("http",),
        require_local_entry=True,
        container_networks=DEFAULT_CONTAINER_BRIDGE_NETWORKS if container else (),
        local_peer_aliases=("testclient",),
    )


def lan_access_config(
    authority: str,
    *,
    scheme: str,
    origin: str | None = None,
    required_server_hosts: tuple[str, ...] = (),
    require_local_entry: bool = False,
) -> AccessConfig:
    """Configuration for the exact-authority LAN/SSH gateways."""

    return AccessConfig(
        allowed_hosts=(authority,),
        allowed_origins=(origin or f"{scheme}://{authority}",),
        allowed_schemes=(scheme,),
        allowed_fetch_sites=("same-origin", "none"),
        require_local_entry=require_local_entry,
        required_server_hosts=required_server_hosts,
    )


def evaluate_request(
    *,
    peer: str | None,
    server: tuple[Any, Any] | None,
    scheme: str | None,
    headers: Sequence[tuple[str | bytes, str | bytes]],
    config: AccessConfig,
    method: str | None = None,
) -> AccessDecision:
    """Evaluate one HTTP request from framework-neutral connection facts.

    ``headers`` must preserve duplicate header lines and their order.  Header
    names are matched case-insensitively.  Rejections return a decision with
    ``allowed=False`` and a stable ``reason`` code.
    """

    def rejected(reason: str) -> AccessDecision:
        return AccessDecision(allowed=False, reason=reason)

    raw_headers = _normalize_headers(headers)
    values_by_name = _headers_by_name(raw_headers)

    server_host, _ = _server_host(server)
    if config.required_server_hosts:
        if server is None or server_host is None:
            return rejected("invalid_server")
        required = {_normalize_bind_name(item) for item in config.required_server_hosts}
        if server_host not in required:
            return rejected("server_not_allowed")

    direct_scheme = (scheme or "").strip().lower()
    if direct_scheme not in _SCHEMES:
        return rejected("invalid_scheme")

    hosts = values_by_name.get("host", ())
    if not hosts:
        return rejected("missing_host")
    if len(hosts) > 1:
        return rejected("multiple_host")
    try:
        direct_host = _parse_authority(hosts[0])
    except ValueError:
        return rejected("invalid_host")

    forwarding_present = bool(FORWARDING_HEADERS.intersection(values_by_name))
    peer_ip = _parse_peer(peer, config.local_peer_aliases)
    peer_is_trusted = peer_ip is not None and _ip_in_networks(peer_ip, config.trusted_proxies)

    internal_values = values_by_name.get(_INTERNAL_HEADER_NAME, ())
    if internal_values:
        if config.internal_token is None or len(internal_values) != 1:
            return rejected("invalid_internal_token")
        try:
            matches = compare_digest(
                internal_values[0].encode("latin1"), config.internal_token.encode("latin1")
            )
        except UnicodeEncodeError:
            matches = False
        if not matches:
            return rejected("invalid_internal_token")
        internal_method = (method or "").strip().upper()
        internal_port = direct_host.port if direct_host.port is not None else 80
        internal_origin_valid = True
        origins = values_by_name.get("origin", ())
        if origins:
            if len(origins) != 1:
                internal_origin_valid = False
            else:
                try:
                    internal_origin_valid = _parse_origin(origins[0]) == (
                        "http", direct_host.host, internal_port
                    )
                except ValueError:
                    internal_origin_valid = False
        fetch_sites = values_by_name.get("sec-fetch-site", ())
        fetch_site_valid = True
        if fetch_sites:
            if len(fetch_sites) != 1:
                fetch_site_valid = False
            else:
                fetch_site_valid = fetch_sites[0].strip().lower() in {"same-origin", "none"}
        if (
            internal_method in {"GET", "HEAD"}
            and direct_scheme == "http"
            and not forwarding_present
            and peer_ip is not None
            and peer_ip.is_loopback
            and _is_loopback_host(direct_host.host)
            and internal_origin_valid
            and fetch_site_valid
        ):
            internal_scheme = "http"
            internal_authority = _format_authority(direct_host.host, internal_port, internal_scheme)
            return AccessDecision(
                allowed=True,
                effective_scheme=internal_scheme,
                secure=False,
                host=direct_host.host,
                port=internal_port,
                authority=internal_authority,
                public_base_url=None,
                client_ip=str(peer_ip),
                is_proxied=False,
                proxy_trusted=False,
                trusted_chain_length=0,
                is_local_entry=True,
                local_entry_kind="loopback",
                forwarded_via=None,
                is_internal=True,
            )
        return rejected("invalid_internal_request")

    if forwarding_present and not peer_is_trusted:
        return rejected("untrusted_forwarded_header")

    for name in FORWARDING_HEADERS:
        if len(values_by_name.get(name, ())) > 1:
            return rejected("duplicate_forwarding_header")
    has_forwarded = "forwarded" in values_by_name
    has_x_forwarded = any(name.startswith("x-forwarded-") for name in FORWARDING_HEADERS if name in values_by_name)
    if has_forwarded and has_x_forwarded:
        return rejected("conflicting_forwarding_headers")

    effective_scheme = direct_scheme
    effective_host = direct_host
    effective_port: int | None = direct_host.port
    if peer_ip is not None:
        client_ip: str | None = str(peer_ip)
    elif peer is not None and peer.strip().lower() in {alias.lower() for alias in config.local_peer_aliases}:
        client_ip = peer.strip().lower()
    else:
        client_ip = None
    is_proxied = False
    proxy_trusted = peer_is_trusted
    trusted_chain_length = 0
    has_client_chain = False
    forwarded_via: str | None = None

    if forwarding_present:
        is_proxied = True
        proxy_trusted = True
        try:
            if has_forwarded:
                parsed = _parse_forwarded(values_by_name["forwarded"][0])
                chain = [item["for"] for item in parsed]
                selected_index, trusted_chain_length, _ = _resolve_chain(chain, config)
                selected = parsed[selected_index]
                client_ip = chain[selected_index]
                has_client_chain = True
                forwarded_via = "forwarded"
                proto = selected.get("proto")
                if proto is not None:
                    if proto not in _SCHEMES:
                        raise ValueError("invalid scheme")
                    effective_scheme = proto
                forward_host = selected.get("host")
                if forward_host is not None:
                    effective_host = forward_host
                    effective_port = forward_host.port
            else:
                xff_raw = values_by_name.get("x-forwarded-for", ())
                if xff_raw:
                    chain = [_parse_node(token) for token in _split_comma_values(xff_raw[0])]
                    selected_index, trusted_chain_length, _all_trusted = _resolve_chain(chain, config)
                    client_ip = chain[selected_index]
                    has_client_chain = True
                else:
                    client_ip = str(peer_ip) if peer_ip is not None else client_ip
                forwarded_via = "x-forwarded"
                proto_values = _unique_header_values(
                    values_by_name.get("x-forwarded-proto"), "invalid forwarded proto"
                )
                if proto_values is not None:
                    proto = proto_values.lower()
                    if proto not in _SCHEMES:
                        raise ValueError("invalid scheme")
                    effective_scheme = proto
                host_values = _unique_header_values(
                    values_by_name.get("x-forwarded-host"), "invalid forwarded host"
                )
                forward_host = _parse_authority(host_values) if host_values is not None else None
                if forward_host is not None:
                    effective_host = forward_host
                    effective_port = forward_host.port
                port_values = _unique_header_values(
                    values_by_name.get("x-forwarded-port"), "invalid forwarded port"
                )
                forward_port = _parse_port_value(port_values) if port_values is not None else None
                if forward_port is not None:
                    if effective_port is not None and effective_port != forward_port:
                        raise ValueError("conflicting forwarded port")
                    effective_port = forward_port
        except ValueError:
            return rejected("malformed_forwarded_header")
    if effective_scheme not in _SCHEMES:
        return rejected("invalid_scheme")
    if effective_scheme not in config.allowed_schemes:
        return rejected("invalid_scheme")

    effective_port = effective_port if effective_port is not None else _DEFAULT_PORTS[effective_scheme]
    if not 1 <= effective_port <= 65535:
        return rejected("invalid_host")

    if direct_scheme not in config.allowed_schemes and not is_proxied:
        return rejected("invalid_scheme")

    if not _host_allowed(effective_host.host, effective_port, config.allowed_hosts):
        return rejected("host_not_allowed")

    origins = values_by_name.get("origin", ())
    if origins:
        if len(origins) > 1:
            return rejected("multiple_origin")
        try:
            origin = _parse_origin(origins[0])
        except ValueError:
            return rejected("invalid_origin")
        if not _origin_allowed(origin, config.allowed_origins):
            return rejected("origin_not_allowed")

    fetch_sites = values_by_name.get("sec-fetch-site", ())
    if fetch_sites:
        if len(fetch_sites) > 1:
            return rejected("invalid_fetch_site")
        value = fetch_sites[0].strip().lower()
        if value not in FETCH_SITE_VALUES:
            return rejected("invalid_fetch_site")
        if value not in config.allowed_fetch_sites:
            return rejected("cross_site")

    local_source = client_ip if is_proxied else _peer_identity(peer, peer_ip, config.local_peer_aliases)
    local_kind = _classify_local_source(local_source, config)
    if is_proxied and not has_client_chain:
        local_kind = None
    is_local_entry = local_kind is not None
    if config.require_local_entry and not is_local_entry:
        return rejected("local_only")

    origin_authority = _format_authority(effective_host.host, effective_port, effective_scheme)
    public_base_url = f"{effective_scheme}://{origin_authority}"
    return AccessDecision(
        allowed=True,
        effective_scheme=effective_scheme,
        secure=effective_scheme == "https",
        host=effective_host.host,
        port=effective_port,
        authority=origin_authority,
        public_base_url=public_base_url,
        client_ip=client_ip,
        is_proxied=is_proxied,
        proxy_trusted=proxy_trusted,
        trusted_chain_length=trusted_chain_length,
        is_local_entry=is_local_entry,
        local_entry_kind=local_kind,
        forwarded_via=forwarded_via,
    )


def evaluate_asgi_scope(scope: Mapping[str, Any], config: AccessConfig) -> AccessDecision:
    """Evaluate a raw ASGI HTTP scope."""

    client = scope.get("client")
    peer = client[0] if isinstance(client, (list, tuple)) and client else None
    server = scope.get("server")
    return evaluate_request(
        peer=peer,
        server=server if isinstance(server, (list, tuple)) and len(server) == 2 else None,
        scheme=scope.get("scheme"),
        headers=scope.get("headers") or (),
        config=config,
        method=scope.get("method"),
    )


def loopback_base_url_from_server(server: Any) -> str | None:
    """Return ``http://<loopback>:<actual_port>`` for a loopback/wildcard listener.

    Missing, malformed or non-loopback server scopes return ``None``.
    """

    if not isinstance(server, (list, tuple)) or len(server) != 2:
        return None
    host, port = server
    if not isinstance(host, str):
        return None
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return None
    clean_host = host.strip().lower()
    if clean_host.startswith("[") and clean_host.endswith("]"):
        clean_host = clean_host[1:-1]
    if clean_host in {"0.0.0.0"}:
        clean_host = "127.0.0.1"
    elif clean_host in {"::", "0:0:0:0:0:0:0:0"}:
        clean_host = "::1"
    try:
        ip = _normalize_ip(clean_host)
    except ValueError:
        if clean_host != "localhost":
            return None
    else:
        if not ip.is_loopback:
            return None
        clean_host = str(ip)
    host_part = f"[{clean_host}]" if ":" in clean_host else clean_host
    return f"http://{host_part}:{port}"


def _normalize_headers(headers: Sequence[tuple[str | bytes, str | bytes]]) -> list[tuple[str, str]]:
    normalized: list[tuple[str, str]] = []
    for name, value in headers:
        if isinstance(name, bytes):
            try:
                name_text = name.decode("latin1")
            except UnicodeDecodeError as exc:  # pragma: no cover - latin1 always decodes
                raise ValueError("invalid header name") from exc
        else:
            name_text = name
        if isinstance(value, bytes):
            value_text = value.decode("latin1")
        else:
            value_text = value
        normalized.append((name_text.strip().lower(), value_text))
    return normalized


def _headers_by_name(headers: Iterable[tuple[str, str]]) -> dict[str, list[str]]:
    result: dict[str, list[str]] = {}
    for name, value in headers:
        result.setdefault(name, []).append(value)
    return result


@lru_cache(maxsize=128)
def _parse_networks(values: tuple[str, ...]) -> tuple[IPNetwork, ...]:
    networks: list[IPNetwork] = []
    for raw in values:
        text = raw.strip()
        if not text:
            raise AccessConfigError("empty network entry")
        try:
            if "/" in text:
                network = ipaddress.ip_network(text, strict=False)
            else:
                address = ipaddress.ip_address(text)
                network = ipaddress.ip_network(f"{address}/{address.max_prefixlen}", strict=False)
        except ValueError as exc:
            raise AccessConfigError(f"invalid network entry: {raw!r}") from exc
        networks.append(network)
    return tuple(networks)


def _normalize_ip(value: str) -> IPAddress:
    text = value.strip()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    if not text or "%" in text:
        raise ValueError("invalid IP")
    ip = ipaddress.ip_address(text)
    if isinstance(ip, ipaddress.IPv6Address) and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def _parse_peer(peer: str | None, aliases: tuple[str, ...]) -> IPAddress | None:
    if peer is None:
        return None
    value = peer.strip()
    if not value:
        return None
    if value.lower() in {alias.lower() for alias in aliases}:
        return None
    try:
        return _normalize_ip(value)
    except ValueError:
        return None


def _peer_identity(peer: str | None, peer_ip: IPAddress | None, aliases: tuple[str, ...]) -> str | IPAddress | None:
    if peer_ip is not None:
        return peer_ip
    if peer is not None and peer.strip().lower() in {alias.lower() for alias in aliases}:
        return peer.strip().lower()
    return None


def _ip_in_networks(ip: IPAddress, networks: tuple[str, ...]) -> bool:
    return any(ip in network for network in _parse_networks(networks) if ip.version == network.version)


def _resolve_chain(
    chain: list[str], config: AccessConfig
) -> tuple[int, int, bool]:
    """Resolve a proxy chain right-to-left to the first untrusted hop.

    Returns ``(selected_index, trusted_suffix_length, all_trusted)``.
    """

    trusted_suffix = 0
    for index in range(len(chain) - 1, -1, -1):
        ip = _normalize_ip(chain[index])
        if _ip_in_networks(ip, config.trusted_proxies):
            trusted_suffix += 1
            continue
        return index, trusted_suffix, False
    return 0, trusted_suffix, True


def _split_quoted(text: str, delimiter: str) -> list[str]:
    parts: list[str] = []
    start = 0
    in_quote = False
    escaped = False
    for index, char in enumerate(text):
        if escaped:
            escaped = False
            continue
        if in_quote:
            if char == "\\":
                escaped = True
            elif char == '"':
                in_quote = False
            continue
        if char == '"':
            in_quote = True
        elif char == delimiter:
            parts.append(text[start:index])
            start = index + 1
    if in_quote or escaped:
        raise ValueError("unterminated quoted string")
    parts.append(text[start:])
    return parts


def _unquote_forwarded(value: str) -> str:
    text = value.strip()
    if not text:
        raise ValueError("empty forwarded value")
    if text.startswith('"'):
        if len(text) < 2 or not text.endswith('"'):
            raise ValueError("malformed quote")
        inner = text[1:-1]
        out: list[str] = []
        index = 0
        while index < len(inner):
            char = inner[index]
            if char == "\\":
                index += 1
                if index >= len(inner):
                    raise ValueError("dangling escape")
                out.append(inner[index])
            elif char == '"':
                raise ValueError("unescaped quote")
            else:
                out.append(char)
            index += 1
        result = "".join(out)
    else:
        if '"' in text:
            raise ValueError("unescaped quote")
        result = text
    if not result or _CONTROL_RE.search(result):
        raise ValueError("invalid forwarded value")
    return result


def _parse_forwarded(raw: str) -> list[dict[str, Any]]:
    text = raw.strip()
    if not text or _CONTROL_RE.search(text):
        raise ValueError("empty forwarded header")
    elements: list[dict[str, Any]] = []
    for element_text in _split_quoted(text, ","):
        if not element_text.strip():
            raise ValueError("empty forwarded element")
        fields: dict[str, str] = {}
        for pair in _split_quoted(element_text, ";"):
            if not pair.strip():
                raise ValueError("empty forwarded parameter")
            if "=" not in pair:
                raise ValueError("invalid forwarded parameter")
            key, value = pair.split("=", 1)
            key = key.strip().lower()
            if not key or not _TOKEN_RE.match(key):
                raise ValueError("invalid forwarded parameter name")
            if key in fields:
                raise ValueError("duplicate forwarded parameter")
            fields[key] = _unquote_forwarded(value)
        if "for" not in fields:
            raise ValueError("missing forwarded for")
        parsed: dict[str, Any] = {"for": _parse_node(fields["for"])}
        if "proto" in fields:
            proto = fields["proto"].strip().lower()
            if proto not in _SCHEMES:
                raise ValueError("invalid forwarded proto")
            parsed["proto"] = proto
        if "host" in fields:
            parsed["host"] = _parse_authority(fields["host"])
        elements.append(parsed)
    if not elements:
        raise ValueError("empty forwarded header")
    return elements


def _parse_node(value: str) -> str:
    text = value.strip()
    if not text:
        raise ValueError("empty node")
    lowered = text.lower()
    if lowered == "unknown" or lowered.startswith("_"):
        raise ValueError("unsupported node")
    try:
        ip = _normalize_ip(text)
        return str(ip)
    except ValueError:
        pass
    if text.startswith("["):
        end = text.find("]")
        if end <= 1:
            raise ValueError("malformed bracketed node")
        host = text[1:end]
        rest = text[end + 1:]
        if rest:
            if not rest.startswith(":"):
                raise ValueError("malformed node port")
            _parse_port_value(rest[1:])
        try:
            ip = _normalize_ip(host)
        except ValueError as exc:
            raise ValueError("malformed node") from exc
        if ip.version != 6:
            raise ValueError("bracketed node must be IPv6")
        return str(ip)
    if text.count(":") == 1:
        host, port = text.split(":", 1)
        if not host:
            raise ValueError("missing node host")
        try:
            ip = _normalize_ip(host)
        except ValueError as exc:
            raise ValueError("malformed node") from exc
        if ip.version != 4:
            raise ValueError("port only permitted with IPv4 or bracketed IPv6")
        _parse_port_value(port)
        return str(ip)
    raise ValueError("malformed node")


def _split_comma_values(raw: str) -> list[str]:
    if _CONTROL_RE.search(raw):
        raise ValueError("control character in header")
    values = [item.strip() for item in raw.split(",")]
    if not values or any(not item for item in values):
        raise ValueError("empty comma value")
    return values


def _unique_header_values(values: list[str] | None, message: str) -> str | None:
    if values is None:
        return None
    tokens = _split_comma_values(values[0])
    normalized = [token.strip() for token in tokens]
    if any(not token for token in normalized):
        raise ValueError(message)
    if len({token.lower() for token in normalized}) != 1:
        raise ValueError(message)
    return normalized[0]


def _parse_port_value(value: str) -> int:
    text = str(value).strip()
    if not text or not text.isdigit() or len(text) > 5:
        raise ValueError("invalid port")
    port = int(text)
    if not 1 <= port <= 65535:
        raise ValueError("invalid port")
    return port


def _parse_authority(raw: str) -> _Authority:
    value = str(raw).strip()
    if not value or _CONTROL_RE.search(value) or any(ch.isspace() for ch in value):
        raise ValueError("invalid authority")
    if any(char in value for char in "/\\?#@,;"):
        raise ValueError("invalid authority")
    port: int | None = None
    if value.startswith("["):
        end = value.find("]")
        if end <= 1:
            raise ValueError("invalid IPv6 authority")
        host_raw = value[1:end]
        rest = value[end + 1:]
        if rest:
            if not rest.startswith(":"):
                raise ValueError("invalid authority suffix")
            port = _parse_port_value(rest[1:])
    else:
        if value.count(":") == 0:
            host_raw = value
        elif value.count(":") == 1:
            host_raw, port_text = value.split(":", 1)
            port = _parse_port_value(port_text)
        else:
            host_raw = value
    if not host_raw:
        raise ValueError("missing host")
    host = _normalize_host(host_raw)
    return _Authority(host=host, port=port)


def _normalize_host(raw: str) -> str:
    text = raw.strip().lower()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    if not text or "%" in text:
        raise ValueError("invalid host")
    try:
        return str(_normalize_ip(text))
    except ValueError:
        pass
    if text.endswith("."):
        text = text[:-1]
    if not text or len(text) > 253:
        raise ValueError("invalid host")
    if not all(_HOST_LABEL_RE.match(label) for label in text.split(".")):
        raise ValueError("invalid host")
    return text


def _is_loopback_host(host: str) -> bool:
    if host == "localhost":
        return True
    try:
        return _normalize_ip(host).is_loopback
    except ValueError:
        return False


def _normalize_bind_name(raw: str) -> str:
    text = str(raw).strip().lower()
    if text.startswith("[") and text.endswith("]"):
        text = text[1:-1]
    if text in {"0.0.0.0", "0:0:0:0:0:0:0:0"}:
        return "0.0.0.0" if text == "0.0.0.0" else "::"
    try:
        return str(_normalize_ip(text))
    except ValueError:
        return text


def _server_host(server: Any) -> tuple[str | None, str | None]:
    if not isinstance(server, (list, tuple)) or len(server) != 2:
        return None, "invalid_server"
    host, port = server
    if not isinstance(host, str):
        return None, "invalid_server"
    if isinstance(port, bool) or not isinstance(port, int) or not 1 <= port <= 65535:
        return None, "invalid_server"
    try:
        normalized = _normalize_bind_name(host)
    except ValueError:
        return None, "invalid_server"
    if not normalized:
        return None, "invalid_server"
    return normalized, None


def _parse_host_pattern(entry: str) -> _HostPattern:
    text = str(entry).strip().lower()
    if not text:
        raise AccessConfigError("empty host pattern")
    port: int | None = None
    host_part = text
    if text.startswith("["):
        end = text.find("]")
        if end <= 1:
            raise AccessConfigError(f"invalid host pattern: {entry!r}")
        host_part = text[1:end]
        rest = text[end + 1:]
        if rest:
            if not rest.startswith(":"):
                raise AccessConfigError(f"invalid host pattern: {entry!r}")
            try:
                port = _parse_port_value(rest[1:])
            except ValueError as exc:
                raise AccessConfigError(f"invalid host pattern: {entry!r}") from exc
    elif text.count(":") == 1:
        host_part, port_text = text.split(":", 1)
        try:
            port = _parse_port_value(port_text)
        except ValueError as exc:
            raise AccessConfigError(f"invalid host pattern: {entry!r}") from exc
    elif text.count(":") > 1:
        host_part = text
    if host_part == "*":
        return _HostPattern(host="*", port=port)
    if host_part.startswith("*."):
        suffix = host_part[2:]
        try:
            normalized_suffix = _normalize_host(suffix)
        except ValueError as exc:
            raise AccessConfigError(f"invalid host pattern: {entry!r}") from exc
        return _HostPattern(host="*." + normalized_suffix, port=port)
    try:
        normalized = _normalize_host(host_part)
    except ValueError as exc:
        raise AccessConfigError(f"invalid host pattern: {entry!r}") from exc
    return _HostPattern(host=normalized, port=port)


def _parse_origin_pattern(entry: str) -> _OriginPattern:
    text = str(entry).strip()
    if not text or _CONTROL_RE.search(text) or any(ch.isspace() for ch in text):
        raise AccessConfigError(f"invalid origin pattern: {entry!r}")
    if "://" not in text:
        raise AccessConfigError(f"invalid origin pattern: {entry!r}")
    scheme, remainder = text.split("://", 1)
    scheme = scheme.lower()
    if scheme not in _SCHEMES or not remainder or any(ch in remainder for ch in "/?#@\\"):
        raise AccessConfigError(f"invalid origin pattern: {entry!r}")
    port: int | str
    host_part = remainder
    if remainder.startswith("["):
        end = remainder.find("]")
        if end <= 1:
            raise AccessConfigError(f"invalid origin pattern: {entry!r}")
        host_part = remainder[1:end]
        rest = remainder[end + 1:]
        if rest:
            if not rest.startswith(":"):
                raise AccessConfigError(f"invalid origin pattern: {entry!r}")
            port_text = rest[1:]
            if port_text == "*":
                port = "*"
            else:
                try:
                    port = _parse_port_value(port_text)
                except ValueError as exc:
                    raise AccessConfigError(f"invalid origin pattern: {entry!r}") from exc
        else:
            port = _DEFAULT_PORTS[scheme]
    elif ":" in remainder:
        host_part, port_text = remainder.rsplit(":", 1)
        if not host_part or ":" in host_part:
            raise AccessConfigError(f"invalid origin pattern: {entry!r}")
        if port_text == "*":
            port = "*"
        else:
            try:
                port = _parse_port_value(port_text)
            except ValueError as exc:
                raise AccessConfigError(f"invalid origin pattern: {entry!r}") from exc
    else:
        port = _DEFAULT_PORTS[scheme]
    if host_part == "*":
        host = "*"
    elif host_part.startswith("*."):
        try:
            host = "*." + _normalize_host(host_part[2:])
        except ValueError as exc:
            raise AccessConfigError(f"invalid origin pattern: {entry!r}") from exc
    else:
        try:
            host = _normalize_host(host_part)
        except ValueError as exc:
            raise AccessConfigError(f"invalid origin pattern: {entry!r}") from exc
    return _OriginPattern(scheme=scheme, host=host, port=port)


def _parse_origin(raw: str) -> tuple[str, str, int]:
    text = str(raw).strip()
    if not text or _CONTROL_RE.search(text) or any(ch.isspace() for ch in text):
        raise ValueError("invalid origin")
    if text.lower() == "null" or "://" not in text:
        raise ValueError("invalid origin")
    scheme, remainder = text.split("://", 1)
    scheme = scheme.lower()
    if scheme not in _SCHEMES or not remainder:
        raise ValueError("invalid origin")
    if any(char in remainder for char in "/?#@\\"):
        raise ValueError("invalid origin")
    authority = _parse_authority(remainder)
    port = authority.port if authority.port is not None else _DEFAULT_PORTS[scheme]
    return scheme, authority.host, port


def _hostname_matches(pattern: str, host: str) -> bool:
    if pattern == "*":
        return True
    if pattern.startswith("*."):
        suffix = pattern[1:]
        return host.endswith(suffix) and host != suffix[1:]
    return pattern == host


def _host_allowed(host: str, port: int, patterns: tuple[str, ...]) -> bool:
    for raw in patterns:
        pattern = _parse_host_pattern(raw)
        if not _hostname_matches(pattern.host, host):
            continue
        if pattern.port is None or pattern.port == port:
            return True
    return False


def _origin_allowed(origin: tuple[str, str, int], patterns: tuple[str, ...]) -> bool:
    scheme, host, port = origin
    for raw in patterns:
        pattern = _parse_origin_pattern(raw)
        if pattern.scheme != scheme or not _hostname_matches(pattern.host, host):
            continue
        if pattern.port == "*" or pattern.port == port:
            return True
    return False


def _classify_local_source(source: str | IPAddress | None, config: AccessConfig) -> str | None:
    if source is None:
        return None
    if isinstance(source, str):
        if source.lower() in {alias.lower() for alias in config.local_peer_aliases}:
            return "local_alias"
        try:
            source = _normalize_ip(source)
        except ValueError:
            return None
    if source.is_loopback:
        return "loopback"
    if _ip_in_networks(source, config.container_networks):
        return "container_bridge"
    if _ip_in_networks(source, config.local_networks):
        return "local_network"
    return None


def _format_authority(host: str, port: int, scheme: str) -> str:
    host_part = f"[{host}]" if ":" in host else host
    if port == _DEFAULT_PORTS[scheme]:
        return host_part
    return f"{host_part}:{port}"
