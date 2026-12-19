"""Shared connection classification for the ComfyUI protocol."""
from __future__ import annotations

from ipaddress import ip_address
import socket
from urllib.parse import urlsplit


def is_loopback_url(url) -> bool:
    if not isinstance(url, str) or not url.strip():
        return True
    try:
        hostname = urlsplit(url).hostname
    except ValueError:
        return True
    if not hostname:
        return True
    host = hostname.rstrip('.').lower()
    if host == 'localhost' or host.endswith('.localhost'):
        return True
    try:
        address = ip_address(host)
    except ValueError:
        try:
            return socket.inet_aton(host)[0] == 127
        except OSError:
            return False
    mapped = getattr(address, 'ipv4_mapped', None)
    return address.is_loopback or bool(mapped is not None and mapped.is_loopback)


def is_remote_comfyui(config) -> bool:
    return (bool(config) and config.get('protocol') == 'comfyui'
            and config.get('kind') == 'video'
            and not is_loopback_url(config.get('url')))


def is_local_comfyui(config) -> bool:
    return bool(config) and config.get('protocol') == 'comfyui' and not is_remote_comfyui(config)
