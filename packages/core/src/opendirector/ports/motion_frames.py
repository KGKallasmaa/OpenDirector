from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import struct
import threading
from typing import Iterator, Protocol

from opendirector.domain.creation.contract_messages import contract_text
from opendirector.domain.projects import ProjectError

MAX_MOTION_FRAME_BYTES = 32 * 1024 * 1024
CHROME_RENDER_CONCURRENCY_LIMIT = 3
CHROME_RENDER_SEMAPHORE = threading.BoundedSemaphore(value=CHROME_RENDER_CONCURRENCY_LIMIT)
_PNG_SIGNATURE = b"\x89PNG\r\n\x1a\n"


@dataclass(frozen=True, slots=True)
class MotionFrameRequest:
    html: str
    width: int
    height: int
    times: tuple[float, ...]
    transparent: bool = False
    base_url: str | None = None
    extra_headers: dict[str, str] | None = None
    allowed_file_roots: tuple[Path, ...] = ()
    allowed_render_page_path: str | None = None
    allowed_project_id: str | None = None
    page_url: str | None = None
    seek_timeout_ms: int = 5000
    startup_timeout_seconds: float = 30.0


@dataclass(frozen=True, slots=True)
class MotionRenderedFrame:
    index: int
    time_sec: float
    png_bytes: bytes
    width: int
    height: int
    has_alpha: bool


def validate_png_frame(
    raw: bytes,
    width: int,
    height: int,
    *,
    require_alpha: bool = False,
    max_bytes: int = MAX_MOTION_FRAME_BYTES,
) -> bool:
    if (
        len(raw) < 33
        or len(raw) > max_bytes
        or raw[:8] != _PNG_SIGNATURE
        or raw[12:16] != b"IHDR"
    ):
        raise ProjectError(
            contract_text("motion_frame_format"),
            status=500,
            code="motion_frame_format",
        )
    frame_w, frame_h = struct.unpack(">II", raw[16:24])
    bit_depth = raw[24]
    color_type = raw[25]
    allowed_color_types = (6,) if require_alpha else (2, 6)
    if (frame_w, frame_h) != (width, height) or bit_depth != 8 or color_type not in allowed_color_types:
        raise ProjectError(
            contract_text("motion_frame_format"),
            status=500,
            code="motion_frame_format",
        )
    return color_type == 6


class MotionFrameProvider(Protocol):
    def is_available(self) -> bool: ...

    def render_frames(
        self,
        request: MotionFrameRequest,
        *,
        cancel_event: threading.Event | None = None,
    ) -> Iterator[MotionRenderedFrame]: ...
