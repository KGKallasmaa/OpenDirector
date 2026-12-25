"""Shared streaming byte-range responses for stored media."""
import re

from fastapi.responses import Response, StreamingResponse
from starlette.background import BackgroundTask
from starlette.concurrency import run_in_threadpool

from opendirector.domain.projects import ProjectError

CHUNK_BYTES = 1024 * 1024


def parse_byte_range(value: str | None, size: int) -> tuple[int, int]:
    """Return inclusive start/end offsets; reject malformed or unsatisfiable ranges."""
    start, end = 0, size - 1
    if value is None:
        return start, end
    try:
        match = re.fullmatch(r'bytes=(\d*)-(\d*)', value) if len(value) <= 128 else None
        if match is None or not any(match.groups()) or not size:
            raise ValueError()
        first, last = match.groups()
        if first:
            start, end = int(first), min(int(last), size - 1) if last else size - 1
        else:
            suffix = int(last)
            if suffix <= 0:
                raise ValueError()
            start = max(0, size - suffix)
        if start > end or start >= size:
            raise ValueError()
    except ValueError:
        raise ValueError('invalid byte range') from None
    return start, end


def media_response(stream, metadata, headers, range_header, *, close, check=None):
    """Stream a range-aware media response, allowing temporary previews to close mid-stream."""
    size = metadata.size
    try:
        start, end = parse_byte_range(range_header, size)
    except ValueError:
        close()
        return Response(status_code=416, headers={**headers, 'Content-Range': f'bytes */{size}'})
    if range_header is not None:
        headers['Content-Range'] = f'bytes {start}-{end}/{size}'
    if check is None:
        headers['Content-Length'] = str(end - start + 1)
    else:
        headers['X-OpenDirector-Preview-Length'] = str(end - start + 1)

    def read(amount):
        if check:
            check()
        chunk = stream.read(amount)
        if check:
            check()
        return chunk

    async def chunks():
        try:
            stream.seek(start)
            remaining = end - start + 1
            while remaining > 0:
                data = await run_in_threadpool(read, min(CHUNK_BYTES, remaining))
                if not data:
                    break
                remaining -= len(data)
                yield data
        except ProjectError as error:
            if check is None or error.code != 'import_closed':
                raise
        finally:
            close()

    return StreamingResponse(
        chunks(), status_code=206 if range_header else 200,
        media_type=metadata.mimeType, headers=headers,
        background=BackgroundTask(close))
