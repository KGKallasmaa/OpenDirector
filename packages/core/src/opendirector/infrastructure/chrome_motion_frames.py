from __future__ import annotations

import base64
from collections import deque
import hashlib
import json
import logging
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time
from typing import Any, Iterator
import urllib.parse
import urllib.request
from uuid import UUID

from opendirector.domain.creation.contract_messages import contract_text
from opendirector.domain.projects import ProjectError
from opendirector.ports.motion_frames import (
    CHROME_RENDER_SEMAPHORE,
    MotionFrameRequest,
    MotionRenderedFrame,
    validate_png_frame,
)

logger = logging.getLogger(__name__)

_WS_URL_RE = re.compile(r"DevTools listening on (ws://[^\s]+)")
_SAFE_PROJECT_ASSET_CONTENT_RE = re.compile(
    r"^/api/creation/projects/([0-9a-fA-F-]{8,64})/assets/[0-9a-fA-F-]{8,64}/(?:content|browser-image)$"
)
_SAFE_LIBRARY_ITEM_CONTENT_RE = re.compile(r"^/api/library/items/[0-9a-fA-F-]{8,64}/content$")
_SAFE_EXACT_STATIC_PATHS = frozenset(
    {
        "/api/creation/motion/render-assets/three.min.js",
        "/assets/motion-templates/three.min.js",
    }
)
_CHROME_FRAME_SEMAPHORE = CHROME_RENDER_SEMAPHORE


def find_chrome_binary() -> str:
    env_bin = (os.environ.get("OPENDIRECTOR_CHROME_BIN") or "").strip()
    if env_bin and Path(env_bin).is_file():
        return env_bin
    candidates: list[str | None] = [
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
        "/Applications/Chromium.app/Contents/MacOS/Chromium",
        "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
        "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
        shutil.which("google-chrome"),
        shutil.which("google-chrome-stable"),
        shutil.which("chromium"),
        shutil.which("chromium-browser"),
        shutil.which("chrome"),
        shutil.which("msedge"),
    ]
    if os.name == "nt":
        for env_key in ("PROGRAMFILES", "PROGRAMFILES(X86)", "LOCALAPPDATA"):
            root = (os.environ.get(env_key) or "").strip()
            if not root:
                continue
            base = Path(root)
            candidates.extend(
                [
                    str(base / "Google" / "Chrome" / "Application" / "chrome.exe"),
                    str(base / "Microsoft" / "Edge" / "Application" / "msedge.exe"),
                    str(base / "BraveSoftware" / "Brave-Browser" / "Application" / "brave.exe"),
                    str(base / "Chromium" / "Application" / "chrome.exe"),
                ]
            )
    for item in candidates:
        if item and Path(item).is_file():
            return str(item)
    raise ProjectError(
        "Web 动效导出需要本机安装 Chrome、Chromium 或 Edge，或通过 OPENDIRECTOR_CHROME_BIN 指定浏览器路径。",
        status=503,
        code="motion_chrome_not_found",
    )


def _loopback_origin(url: str | None) -> tuple[str, str, int] | None:
    raw = str(url or "").strip()
    if not raw:
        return None
    parts = urllib.parse.urlsplit(raw)
    scheme = (parts.scheme or "").lower()
    host = (parts.hostname or "").lower()
    if scheme != "http" or host not in {"127.0.0.1", "localhost", "::1"}:
        return None
    try:
        port = parts.port or 80
    except ValueError:
        return None
    return (scheme, host, port)


def _project_ids_match(candidate_pid: str, allowed_project_id: str | None) -> bool:
    if not allowed_project_id:
        return False
    try:
        return UUID(str(candidate_pid)) == UUID(str(allowed_project_id))
    except (TypeError, ValueError):
        return False


def _is_allowed_same_origin_path(
    raw_url: str,
    allowed_render_page_path: str | None,
    *,
    allowed_project_id: str | None = None,
) -> bool:
    parsed = urllib.parse.urlsplit(str(raw_url or "").strip())
    decoded = urllib.parse.unquote(parsed.path)
    if ".." in decoded.split("/") or "\\" in decoded or "\x00" in decoded:
        return False
    if allowed_render_page_path and decoded == allowed_render_page_path:
        return True
    if not decoded.startswith("/") or decoded.startswith("//"):
        return False
    if decoded in _SAFE_EXACT_STATIC_PATHS or decoded.startswith("/fonts/"):
        return True
    m_asset = _SAFE_PROJECT_ASSET_CONTENT_RE.match(decoded)
    if m_asset:
        return _project_ids_match(m_asset.group(1), allowed_project_id)
    if _SAFE_LIBRARY_ITEM_CONTENT_RE.match(decoded):
        return True
    return False


def _is_allowed_file_uri(url: str, allowed_roots: tuple[Path, ...]) -> bool:
    parts = urllib.parse.urlsplit(url)
    if parts.scheme.lower() != "file":
        return False
    if parts.netloc and parts.netloc.lower() != "localhost":
        return False
    try:
        local_path = Path(urllib.request.url2pathname(urllib.parse.unquote(parts.path))).resolve()
    except Exception:
        return False
    return any(local_path == root or local_path.is_relative_to(root) for root in allowed_roots)


def _kill_tree(proc: subprocess.Popen[bytes]) -> None:
    if proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            subprocess.run(["taskkill", "/PID", str(proc.pid), "/T", "/F"], capture_output=True, timeout=0.3)
        else:
            os.killpg(proc.pid, signal.SIGKILL)
    except (OSError, subprocess.SubprocessError, AttributeError):
        pass
    if proc.poll() is None:
        proc.kill()


class _LoopbackWebSocket:
    def __init__(self, ws_url: str, timeout: float = 30.0, check=None) -> None:
        self._check = check
        self._timeout = timeout
        parsed = urllib.parse.urlparse(ws_url)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 80
        path = parsed.path or "/"
        if parsed.query:
            path = f"{path}?{parsed.query}"

        sock = socket.create_connection((host, port), timeout=timeout)
        sock.settimeout(timeout)
        key = base64.b64encode(os.urandom(16)).decode("ascii")
        req = (
            f"GET {path} HTTP/1.1\r\n"
            f"Host: {host}:{port}\r\n"
            f"Upgrade: websocket\r\n"
            f"Connection: Upgrade\r\n"
            f"Sec-WebSocket-Key: {key}\r\n"
            f"Sec-WebSocket-Version: 13\r\n\r\n"
        )
        sock.sendall(req.encode("ascii"))

        buf = bytearray()
        while b"\r\n\r\n" not in buf:
            chunk = self._receive(sock, 4096)
            if not chunk:
                sock.close()
                raise RuntimeError("Chrome CDP WebSocket handshake closed")
            buf.extend(chunk)

        header_end = buf.index(b"\r\n\r\n")
        header_bytes = bytes(buf[:header_end])
        leftover = bytearray(buf[header_end + 4 :])
        if b" 101 " not in header_bytes.split(b"\r\n", 1)[0]:
            sock.close()
            raise RuntimeError(f"Chrome CDP WebSocket handshake failed: {header_bytes[:160]!r}")

        expected_accept = base64.b64encode(
            hashlib.sha1((key + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11").encode("ascii")).digest()
        ).decode("ascii")
        if expected_accept.encode("ascii") not in header_bytes:
            sock.close()
            raise RuntimeError("Chrome CDP WebSocket accept key mismatch")

        self._sock = sock
        self._buf = leftover

    def _receive(self, sock: socket.socket, count: int) -> bytes:
        deadline = time.monotonic() + self._timeout
        while True:
            if self._check:
                self._check()
            if select.select([sock], [], [], 0.05)[0]:
                return sock.recv(count)
            if time.monotonic() >= deadline:
                raise TimeoutError("Chrome CDP WebSocket timeout")

    def _read_exact(self, n: int) -> bytes:
        while len(self._buf) < n:
            chunk = self._receive(self._sock, max(65536, n - len(self._buf)))
            if not chunk:
                raise RuntimeError("Chrome CDP WebSocket closed unexpectedly")
            self._buf.extend(chunk)
        out = bytes(self._buf[:n])
        del self._buf[:n]
        return out

    def send_text(self, text: str) -> None:
        payload = text.encode("utf-8")
        length = len(payload)
        mask = os.urandom(4)
        header = bytearray([0x81])
        if length < 126:
            header.append(0x80 | length)
        elif length < 65536:
            header.append(0x80 | 126)
            header.extend(struct.pack("!H", length))
        else:
            header.append(0x80 | 127)
            header.extend(struct.pack("!Q", length))
        header.extend(mask)
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def _send_pong(self, payload: bytes) -> None:
        mask = os.urandom(4)
        length = len(payload)
        header = bytearray([0x8A, 0x80 | length]) + mask
        masked = bytes(b ^ mask[i & 3] for i, b in enumerate(payload))
        self._sock.sendall(bytes(header) + masked)

    def recv_text(self) -> str:
        chunks: list[bytes] = []
        while True:
            b1, b2 = self._read_exact(2)
            fin = bool(b1 & 0x80)
            opcode = b1 & 0x0F
            masked = bool(b2 & 0x80)
            length = b2 & 0x7F
            if length == 126:
                length = struct.unpack("!H", self._read_exact(2))[0]
            elif length == 127:
                length = struct.unpack("!Q", self._read_exact(8))[0]
            mask = self._read_exact(4) if masked else None
            data = self._read_exact(length) if length else b""
            if mask is not None:
                data = bytes(b ^ mask[i & 3] for i, b in enumerate(data))
            if opcode == 0x8:
                raise RuntimeError("Chrome CDP WebSocket closed by browser")
            if opcode == 0x9:
                self._send_pong(data)
                continue
            if opcode == 0xA:
                continue
            chunks.append(data)
            if fin:
                return b"".join(chunks).decode("utf-8")

    def close(self) -> None:
        try:
            self._sock.shutdown(socket.SHUT_RDWR)
        except OSError:
            pass
        try:
            self._sock.close()
        except Exception:
            pass


class _ChromeFrameSession:
    def __init__(
        self,
        chrome_bin: str,
        width: int,
        height: int,
        *,
        timeout: float = 30.0,
        cancel_event: threading.Event | None = None,
    ) -> None:
        self.chrome_bin = chrome_bin
        self.width = width
        self.height = height
        self.timeout = max(5.0, float(timeout))
        self.cancel_event = cancel_event
        self.user_data_dir = tempfile.mkdtemp(prefix="od-motion-frames-chrome-")
        self.proc: subprocess.Popen[bytes] | None = None
        self._ws: _LoopbackWebSocket | None = None
        self._next_id = 1
        self.session_id: str | None = None
        self._close_lock = threading.Lock()
        self._stderr_tail: deque[str] = deque(maxlen=64)
        self._ws_url: str | None = None
        self._ws_ready = threading.Event()
        self._stderr_thread: threading.Thread | None = None
        self._allowed_origin: tuple[str, str, int] | None = None
        self._allowed_render_page_path: str | None = None
        self._scoped_headers: dict[str, str] = {}
        self._allowed_file_roots: tuple[Path, ...] = ()
        self._allowed_project_id: str | None = None
        self._main_target_id: str | None = None
        self._fetch_enabled = False

    def _drain_stderr(self, pipe: Any) -> None:
        try:
            for line_b in iter(pipe.readline, b""):
                line = line_b.decode("utf-8", errors="replace").strip()
                if line:
                    self._stderr_tail.append(line)
                    if self._ws_url is None:
                        m = _WS_URL_RE.search(line)
                        if m:
                            self._ws_url = m.group(1)
                            self._ws_ready.set()
        except Exception:
            pass
        finally:
            self._ws_ready.set()
            try:
                pipe.close()
            except Exception:
                pass

    def _check_cancelled(self) -> None:
        if self.cancel_event is not None and self.cancel_event.is_set():
            raise ProjectError("已取消 Web 动效导出。", status=499, code="motion_render_cancelled")

    def start(self) -> None:
        self._check_cancelled()
        chrome_args = [
            self.chrome_bin,
            "--headless=new",
            "--remote-debugging-port=0",
            "--no-first-run",
            "--no-default-browser-check",
            "--no-proxy-server",
            "--host-resolver-rules=MAP * ~NOTFOUND , EXCLUDE 127.0.0.1, EXCLUDE localhost, EXCLUDE ::1",
            "--block-new-web-contents",
            "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
            "--enforce-webrtc-ip-permission-check",
            "--disable-background-networking",
            "--disable-background-timer-throttling",
            "--disable-backgrounding-occluded-windows",
            "--disable-renderer-backgrounding",
            "--disable-sync",
            "--disable-extensions",
            "--hide-scrollbars",
            "--mute-audio",
        ]
        if sys.platform.startswith("linux") or os.environ.get("OPENDIRECTOR_CHROME_NO_SANDBOX") == "1":
            chrome_args.extend(["--no-sandbox", "--disable-dev-shm-usage", "--disable-gpu"])
        chrome_args.extend(
            [
                f"--window-size={max(self.width, 800)},{max(self.height, 600)}",
                f"--user-data-dir={self.user_data_dir}",
                "about:blank",
            ]
        )
        self.proc = subprocess.Popen(
            chrome_args,
            start_new_session=os.name != "nt",
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.PIPE,
        )
        assert self.proc.stderr is not None
        self._stderr_thread = threading.Thread(
            target=self._drain_stderr,
            args=(self.proc.stderr,),
            name="od-motion-frame-stderr",
            daemon=True,
        )
        self._stderr_thread.start()

        deadline = time.monotonic() + self.timeout
        while time.monotonic() < deadline:
            self._check_cancelled()
            if self._ws_ready.wait(timeout=0.05):
                break
            if self.proc.poll() is not None:
                break

        if not self._ws_url:
            tail = " | ".join(list(self._stderr_tail)[-4:])
            raise RuntimeError(f"Headless Chrome did not emit DevTools URL ({tail})")

        self._check_cancelled()
        self._ws = _LoopbackWebSocket(self._ws_url, timeout=self.timeout, check=self._check_cancelled)
        targets = self.send("Target.getTargets")
        page = next((t for t in targets.get("targetInfos", []) if t.get("type") == "page"), None)
        if page is None:
            created = self.send("Target.createTarget", {"url": "about:blank"})
            target_id = created["targetId"]
        else:
            target_id = page["targetId"]
        self._main_target_id = str(target_id)
        attached = self.send("Target.attachToTarget", {"targetId": target_id, "flatten": True})
        self.session_id = attached["sessionId"]
        try:
            self.send(
                "Target.setAutoAttach",
                {"autoAttach": True, "waitForDebuggerOnStart": False, "flatten": True},
            )
        except Exception:
            pass
        self.send("Page.enable", {}, self.session_id)
        self.send("Runtime.enable", {}, self.session_id)
        self.send(
            "Emulation.setDeviceMetricsOverride",
            {"width": self.width, "height": self.height, "deviceScaleFactor": 1, "mobile": False},
            self.session_id,
        )

    def configure_network_policy(
        self,
        *,
        base_url: str | None,
        headers: dict[str, str] | None,
        allowed_file_roots: tuple[Path, ...] = (),
        allowed_render_page_path: str | None = None,
        allowed_project_id: str | None = None,
    ) -> None:
        self._allowed_origin = _loopback_origin(base_url)
        self._allowed_render_page_path = allowed_render_page_path
        self._allowed_project_id = allowed_project_id
        self._scoped_headers = {str(k): str(v) for k, v in (headers or {}).items() if k and v is not None}
        self._allowed_file_roots = tuple(r.resolve() for r in allowed_file_roots)
        if not self._fetch_enabled:
            self.send("Fetch.enable", {"patterns": [{"urlPattern": "*"}]}, self.session_id)
            self._fetch_enabled = True

    def _send_fire_and_forget(self, method: str, params: dict[str, Any], session_id: str | None = None) -> None:
        ws = self._ws
        if ws is None:
            return
        msg_id = self._next_id
        self._next_id += 1
        payload: dict[str, Any] = {"id": msg_id, "method": method, "params": params}
        if session_id:
            payload["sessionId"] = session_id
        ws.send_text(json.dumps(payload, separators=(",", ":")))

    def _handle_event(self, msg: dict[str, Any]) -> None:
        method = msg.get("method")
        params = msg.get("params")
        ev_session = msg.get("sessionId") or self.session_id
        if method == "Page.javascriptDialogOpening":
            self._send_fire_and_forget("Page.handleJavaScriptDialog", {"accept": False}, ev_session)
            return
        if method == "Target.attachedToTarget" and isinstance(params, dict):
            tinfo = params.get("targetInfo")
            child_tid = tinfo.get("targetId") if isinstance(tinfo, dict) else None
            if child_tid and str(child_tid) != self._main_target_id:
                self._send_fire_and_forget("Target.closeTarget", {"targetId": str(child_tid)})
            return
        if method == "Page.frameNavigated" and self._fetch_enabled and isinstance(params, dict):
            frame = params.get("frame")
            if isinstance(frame, dict) and not frame.get("parentId"):
                nav_url = str(frame.get("url") or "")
                if nav_url and nav_url != "about:blank":
                    allowed_nav = False
                    if self._allowed_origin is not None and _loopback_origin(nav_url) == self._allowed_origin:
                        allowed_nav = _is_allowed_same_origin_path(
                            nav_url,
                            self._allowed_render_page_path,
                            allowed_project_id=self._allowed_project_id,
                        )
                    elif self._allowed_origin is None and nav_url.lower().startswith("file://"):
                        allowed_nav = _is_allowed_file_uri(nav_url, self._allowed_file_roots)
                    if not allowed_nav:
                        self._send_fire_and_forget("Page.stopLoading", {}, ev_session)
                        self._send_fire_and_forget("Page.navigate", {"url": "about:blank"}, ev_session)
            return
        if method != "Fetch.requestPaused" or not isinstance(params, dict):
            return
        request_id = params.get("requestId")
        req = params.get("request")
        if not request_id or not isinstance(req, dict):
            return
        req_url = str(req.get("url") or "")
        req_method = str(req.get("method") or "GET").upper()
        if (
            self._allowed_origin is not None
            and req_method in {"GET", "HEAD"}
            and _loopback_origin(req_url) == self._allowed_origin
            and _is_allowed_same_origin_path(
                req_url,
                self._allowed_render_page_path,
                allowed_project_id=self._allowed_project_id,
            )
        ):
            continue_params: dict[str, Any] = {"requestId": request_id}
            if self._scoped_headers:
                merged: dict[str, str] = {}
                key_map: dict[str, str] = {}
                for k, v in (req.get("headers") or {}).items():
                    ks = str(k)
                    if not ks or ks.startswith(":"):
                        continue
                    merged[ks] = str(v)
                    key_map[ks.lower()] = ks
                for k, v in self._scoped_headers.items():
                    existing = key_map.get(k.lower())
                    if existing and existing != k:
                        merged.pop(existing, None)
                    merged[k] = v
                    key_map[k.lower()] = k
                continue_params["headers"] = [{"name": k, "value": v} for k, v in merged.items()]
            self._send_fire_and_forget("Fetch.continueRequest", continue_params, ev_session)
            return
        if (
            self._allowed_origin is None
            and req_url.lower().startswith("file://")
            and _is_allowed_file_uri(req_url, self._allowed_file_roots)
        ):
            self._send_fire_and_forget("Fetch.continueRequest", {"requestId": request_id}, ev_session)
            return
        self._send_fire_and_forget(
            "Fetch.failRequest",
            {"requestId": request_id, "errorReason": "BlockedByClient"},
            ev_session,
        )

    def pump_events(self, wait_seconds: float = 0.05) -> None:
        ws = self._ws
        if ws is None:
            time.sleep(wait_seconds)
            return
        deadline = time.monotonic() + max(0.0, wait_seconds)
        while True:
            self._check_cancelled()
            remaining = deadline - time.monotonic()
            if remaining <= 0:
                return
            if ws._buf:
                self._handle_event(json.loads(ws.recv_text()))
                continue
            ready, _, _ = select.select([ws._sock], [], [], min(remaining, 0.02))
            if not ready:
                continue
            self._handle_event(json.loads(ws.recv_text()))

    def send(self, method: str, params: dict[str, Any] | None = None, session_id: str | None = None) -> dict[str, Any]:
        self._check_cancelled()
        ws = self._ws
        if ws is None:
            raise RuntimeError("Chrome CDP WebSocket is closed")
        msg_id = self._next_id
        self._next_id += 1
        payload: dict[str, Any] = {"id": msg_id, "method": method, "params": params or {}}
        if session_id:
            payload["sessionId"] = session_id
        ws.send_text(json.dumps(payload, separators=(",", ":")))

        while True:
            self._check_cancelled()
            msg = json.loads(ws.recv_text())
            if msg.get("id") == msg_id:
                if "error" in msg:
                    raise RuntimeError(f"CDP error {msg['error'].get('code')}: {msg['error'].get('message')}")
                return msg.get("result") or {}
            self._handle_event(msg)

    def close(self) -> None:
        with self._close_lock:
            ws = self._ws
            self._ws = None
            proc = self.proc
            self.proc = None
        if ws is not None:
            ws.close()
        try:
            if proc is not None and proc.poll() is None:
                _kill_tree(proc)
                proc.wait(timeout=0.2)
        except Exception:
            pass
        shutil.rmtree(self.user_data_dir, ignore_errors=True)


def _capture_png_fast(
    chrome: _ChromeFrameSession,
    params: dict[str, Any],
    allow_fast: bool,
) -> tuple[dict[str, Any], bool]:
    if allow_fast:
        try:
            return (
                chrome.send(
                    "Page.captureScreenshot",
                    {**params, "optimizeForSpeed": True},
                    chrome.session_id,
                ),
                True,
            )
        except RuntimeError as exc:
            if "optimizeForSpeed" in str(exc) or "Invalid parameters" in str(exc) or "invalid" in str(exc).lower():
                logger.debug("chrome_motion_frames.optimizeForSpeed_fallback: %s", exc)
            else:
                raise
    return (
        chrome.send("Page.captureScreenshot", params, chrome.session_id),
        False,
    )


class ChromeMotionFrameProvider:
    def is_available(self) -> bool:
        try:
            find_chrome_binary()
            return True
        except ProjectError:
            return False

    def render_frames(
        self,
        request: MotionFrameRequest,
        *,
        cancel_event: threading.Event | None = None,
    ) -> Iterator[MotionRenderedFrame]:
        if not 128 <= int(request.width) <= 3840 or not 128 <= int(request.height) <= 2160:
            raise ProjectError(
                contract_text("motion_frame_format"),
                status=400,
                code="motion_frame_format",
            )
        if not request.times:
            return

        chrome_bin = find_chrome_binary()
        sem_acquired = False
        tmp_dir: Path | None = None
        chrome: _ChromeFrameSession | None = None

        try:
            while not sem_acquired:
                if cancel_event is not None and cancel_event.is_set():
                    raise ProjectError("已取消 Web 动效导出。", status=499, code="motion_render_cancelled")
                sem_acquired = _CHROME_FRAME_SEMAPHORE.acquire(timeout=0.1)

            allowed_roots = list(request.allowed_file_roots)
            nav_url = request.page_url
            if not nav_url:
                tmp_dir = Path(tempfile.mkdtemp(prefix="od-motion-frame-page-"))
                html_path = tmp_dir / "render.html"
                html_path.write_text(request.html, encoding="utf-8")
                allowed_roots.append(tmp_dir)
                nav_url = html_path.resolve().as_uri()

            chrome = _ChromeFrameSession(
                chrome_bin,
                int(request.width),
                int(request.height),
                timeout=request.startup_timeout_seconds,
                cancel_event=cancel_event,
            )
            chrome.start()
            chrome.send("Network.enable", {}, chrome.session_id)
            chrome.configure_network_policy(
                base_url=request.base_url if request.page_url else None,
                headers=request.extra_headers if request.page_url else None,
                allowed_file_roots=tuple(allowed_roots),
                allowed_render_page_path=request.allowed_render_page_path if request.page_url else None,
                allowed_project_id=request.allowed_project_id,
            )

            if request.transparent:
                chrome.send(
                    "Emulation.setDefaultBackgroundColorOverride",
                    {"color": {"r": 0, "g": 0, "b": 0, "a": 0}},
                    chrome.session_id,
                )

            chrome.send("Page.navigate", {"url": nav_url}, chrome.session_id)

            ready_deadline = time.monotonic() + max(5.0, float(request.startup_timeout_seconds))
            page_ready = False
            while time.monotonic() < ready_deadline:
                if cancel_event is not None and cancel_event.is_set():
                    raise ProjectError("已取消 Web 动效导出。", status=499, code="motion_render_cancelled")
                try:
                    check = chrome.send(
                        "Runtime.evaluate",
                        {
                            "expression": "Boolean(window.__OD_MOTION__)",
                            "returnByValue": True,
                        },
                        chrome.session_id,
                    )
                    if check.get("result", {}).get("value") is True:
                        page_ready = True
                        break
                except Exception:
                    pass
                chrome.pump_events(0.05)

            if not page_ready:
                raise ProjectError("Web 动效导出失败。", status=500, code="motion_render_failed")

            chrome.send(
                "Runtime.evaluate",
                {
                    "expression": "document.fonts ? document.fonts.ready.then(() => true).catch(() => true) : true",
                    "awaitPromise": True,
                    "returnByValue": True,
                },
                chrome.session_id,
            )

            supports_fast_png = True
            for index, raw_t in enumerate(request.times):
                if cancel_event is not None and cancel_event.is_set():
                    raise ProjectError("已取消 Web 动效导出。", status=499, code="motion_render_cancelled")
                t_sec = max(0.0, float(raw_t))
                chrome.send(
                    "Runtime.evaluate",
                    {
                        "expression": f"window.__OD_MOTION__.seekAndReady({t_sec:.6f}, {{ singleRaf: true }})",
                        "awaitPromise": True,
                        "returnByValue": True,
                        "timeout": int(request.seek_timeout_ms),
                    },
                    chrome.session_id,
                )
                shot, supports_fast_png = _capture_png_fast(
                    chrome,
                    {"format": "png", "fromSurface": True},
                    supports_fast_png,
                )
                b64_data = shot.get("data") or ""
                png_bytes = base64.b64decode(b64_data)
                has_alpha = validate_png_frame(
                    png_bytes,
                    int(request.width),
                    int(request.height),
                    require_alpha=bool(request.transparent),
                )
                yield MotionRenderedFrame(
                    index=index,
                    time_sec=t_sec,
                    png_bytes=png_bytes,
                    width=int(request.width),
                    height=int(request.height),
                    has_alpha=has_alpha,
                )
        except ProjectError:
            raise
        except Exception as exc:
            raise ProjectError("Web 动效导出失败。", status=500, code="motion_render_failed") from exc
        finally:
            if chrome is not None:
                chrome.close()
            if sem_acquired:
                _CHROME_FRAME_SEMAPHORE.release()
            if tmp_dir is not None:
                shutil.rmtree(tmp_dir, ignore_errors=True)
