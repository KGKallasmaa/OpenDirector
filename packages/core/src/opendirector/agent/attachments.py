"""One-turn raster image attachments for structured-image transports.

Attachment bytes are a one-shot payload: they live only on ``RunContext`` and
in the outgoing model request. Metadata (asset id, fingerprint, output MIME,
dimensions and byte size) is the only thing that can be audited or persisted.
"""
from __future__ import annotations

import base64
from collections.abc import Iterable, Mapping
import io
from dataclasses import dataclass, field
import json
from typing import Any

from PIL import Image

from opendirector.domain.agent_runtime import (
    IMAGE_INPUT_POLICY_OFF,
    IMAGE_INPUT_READY,
    IMAGE_INPUT_TRANSPORT_UNSUPPORTED,
    IMAGE_INPUT_MODEL_UNSUPPORTED,
    IMAGE_INPUT_RUNTIME_UNKNOWN,
    StructuredImageCapability,
)
from opendirector.domain.projects import ProjectError
from opendirector.media.processing import open_image

MAX_ATTACHMENTS = 2
MAX_LONG_EDGE = 512
MAX_ENCODED_BYTES = 50 * 1024
MAX_SOURCE_BYTES = 32 * 1024 * 1024
MAX_AUDIT_ENTRIES = 32

RASTER_IMAGE_MIMES = frozenset({
    'image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif',
    'image/bmp', 'image/tiff',
})
IMAGE_MIMES = frozenset({
    'image/svg+xml', 'image/heic', 'image/heif', 'image/avif',
})

ATTACHMENT_POLICY_OFF = IMAGE_INPUT_POLICY_OFF
ATTACHMENT_READY = IMAGE_INPUT_READY
ATTACHMENT_NOT_IMAGE = 'image_attachment_not_image'
ATTACHMENT_NON_RASTER = 'image_attachment_non_raster'
ATTACHMENT_MISSING_ASSET = 'image_attachment_missing_asset'
ATTACHMENT_STALE_REFERENCE = 'image_attachment_stale_reference'
ATTACHMENT_LIMIT = 'image_attachment_limit'
ATTACHMENT_DECODE_FAILED = 'image_attachment_decode_failed'
ATTACHMENT_ENCODE_FAILED = 'image_attachment_encode_failed'
ATTACHMENT_BUDGET = 'image_attachment_budget'
ATTACHMENT_SOURCE_TOO_LARGE = 'image_attachment_source_too_large'
ATTACHMENT_VERIFY_FAILED = 'image_attachment_verify_failed'

ATTACHMENT_REASONS = frozenset({
    ATTACHMENT_POLICY_OFF, ATTACHMENT_READY, ATTACHMENT_NOT_IMAGE,
    ATTACHMENT_NON_RASTER, ATTACHMENT_MISSING_ASSET, ATTACHMENT_STALE_REFERENCE,
    ATTACHMENT_LIMIT, ATTACHMENT_DECODE_FAILED, ATTACHMENT_ENCODE_FAILED,
    ATTACHMENT_BUDGET, ATTACHMENT_SOURCE_TOO_LARGE, ATTACHMENT_VERIFY_FAILED,
    IMAGE_INPUT_TRANSPORT_UNSUPPORTED,
    IMAGE_INPUT_MODEL_UNSUPPORTED, IMAGE_INPUT_RUNTIME_UNKNOWN,
})

_QUALITIES = (85, 78, 70, 62, 54, 46, 38, 30)
_SCALES = (1.0, 0.85, 0.7, 0.55, 0.42, 0.32, 0.24)


@dataclass(frozen=True)
class ImageAttachment:
    """Encoded image bytes plus metadata safe to log or audit."""

    asset_id: str
    revision: int
    fingerprint: str
    mime_type: str
    source_mime_type: str
    width: int
    height: int
    bytes: int
    data: bytes = field(repr=False, compare=False)

    def base64(self) -> str:
        return base64.b64encode(self.data).decode('ascii')

    def data_uri(self) -> str:
        return f'data:{self.mime_type};base64,{self.base64()}'

    def wire_part(self) -> dict[str, Any]:
        return {'type': 'image_url', 'image_url': {'url': self.data_uri()}}

    def as_dict(self) -> dict[str, Any]:
        return {
            'assetId': self.asset_id,
            'revision': self.revision,
            'fingerprint': self.fingerprint,
            'mimeType': self.mime_type,
            'sourceMimeType': self.source_mime_type,
            'width': self.width,
            'height': self.height,
            'bytes': self.bytes,
        }


@dataclass
class AttachmentPlan:
    """Selection result for one turn; selected bytes stay only in this turn."""

    policy_enabled: bool
    capability: StructuredImageCapability
    candidates: list[dict[str, Any]] = field(default_factory=list)
    selected: list[ImageAttachment] = field(default_factory=list)
    omitted: list[dict[str, Any]] = field(default_factory=list)
    reason: str = ATTACHMENT_POLICY_OFF
    total_candidates: int = 0
    truncated: bool = False

    def wire_reserve(self) -> int:
        return attachment_wire_reserve(self.selected)

    def drop_last_for_budget(self) -> ImageAttachment | None:
        if not self.selected:
            return None
        attachment = self.selected.pop()
        entry = {**attachment.as_dict(), 'status': 'omitted', 'reason': ATTACHMENT_BUDGET}
        self.omitted.append(entry)
        for candidate in self.candidates:
            if candidate.get('assetId') == attachment.asset_id and candidate.get('status') == 'selected':
                candidate.update({'status': 'omitted', 'reason': ATTACHMENT_BUDGET})
                break
        self.reason = ATTACHMENT_BUDGET
        return attachment

    def as_dict(self) -> dict[str, Any]:
        selected = [item.as_dict() for item in self.selected]
        return {
            'enabled': bool(self.policy_enabled),
            'reason': self.reason,
            'capability': self.capability.as_dict(),
            'candidateCount': self.total_candidates,
            'candidates': list(self.candidates),
            'selected': selected,
            'selectedCount': len(selected),
            'omitted': list(self.omitted),
            'totalBytes': sum(item['bytes'] for item in selected),
            'truncated': self.truncated,
        }


def attach_openai_images(messages: Any, attachments: Iterable[ImageAttachment]) -> Any:
    """Add one-turn image parts to the last user message of a chat payload."""
    images = list(attachments or ())
    if not images or not isinstance(messages, list):
        return messages
    index = next((position for position in range(len(messages) - 1, -1, -1)
                  if isinstance(messages[position], Mapping)
                  and messages[position].get('role') == 'user'), None)
    if index is None:
        return messages
    original = messages[index]
    content = original.get('content')
    if isinstance(content, str):
        parts: list[Any] = [{'type': 'text', 'text': content}]
    elif isinstance(content, list):
        parts = list(content)
    elif content is None:
        parts = []
    else:
        parts = [{'type': 'text', 'text': str(content)}]
    parts.extend(attachment.wire_part() for attachment in images)
    updated = [*messages[:index], {**original, 'content': parts}, *messages[index + 1:]]
    return updated


def attachment_wire_reserve(attachments: Iterable[ImageAttachment]) -> int:
    """Bytes added to the model request by the wire image parts."""
    total = 0
    for attachment in attachments:
        total += len(json.dumps(attachment.wire_part(), ensure_ascii=False).encode('utf-8')) + 1
    return total


def _asset_mime(asset: Any) -> str:
    metadata = getattr(asset, 'metadata', None)
    value = getattr(metadata, 'mimeType', None) if metadata is not None else None
    return str(value or '').strip().lower()


def _asset_dimensions(asset: Any) -> tuple[int | None, int | None]:
    metadata = getattr(asset, 'metadata', None)
    width = getattr(metadata, 'width', None) if metadata is not None else None
    height = getattr(metadata, 'height', None) if metadata is not None else None
    return (width if isinstance(width, int) and not isinstance(width, bool) else None,
            height if isinstance(height, int) and not isinstance(height, bool) else None)


def _attachment_metadata(ref: Mapping[str, Any], asset: Any) -> dict[str, Any]:
    ref_asset = ref.get('asset') if isinstance(ref.get('asset'), Mapping) else {}
    asset_id = ref_asset.get('assetId') or ref_asset.get('id')
    fingerprint = ref_asset.get('fingerprint')
    revision = ref_asset.get('revision')
    width, height = _asset_dimensions(asset)
    return {
        'assetId': str(asset_id or (getattr(asset, 'id', '') if asset is not None else '')),
        'revision': revision if isinstance(revision, int) and not isinstance(revision, bool) else 0,
        'fingerprint': str(fingerprint or ''),
        'sourceMimeType': _asset_mime(asset) if asset is not None else '',
        'mimeType': None,
        'width': width,
        'height': height,
        'bytes': None,
    }


def _encode_attachment(data: bytes) -> tuple[bytes, int, int]:
    try:
        image = open_image(data)
    except ProjectError:
        raise ValueError(ATTACHMENT_DECODE_FAILED) from None
    background = Image.new('RGBA', image.size, (255, 255, 255, 255))
    rgb = Image.alpha_composite(background, image.convert('RGBA')).convert('RGB')
    width, height = rgb.size
    long_edge = max(width, height)
    for scale in _SCALES:
        if scale >= 1.0:
            factor = min(1.0, MAX_LONG_EDGE / long_edge) if long_edge > MAX_LONG_EDGE else 1.0
        else:
            factor = scale if long_edge <= MAX_LONG_EDGE else (MAX_LONG_EDGE / long_edge) * scale
        target = (max(1, round(width * factor)), max(1, round(height * factor)))
        candidate = rgb if target == rgb.size else rgb.resize(target, Image.Resampling.LANCZOS)
        for quality in _QUALITIES:
            buffer = io.BytesIO()
            candidate.save(buffer, 'JPEG', quality=quality, optimize=True)
            encoded = buffer.getvalue()
            if len(encoded) <= MAX_ENCODED_BYTES:
                return encoded, candidate.width, candidate.height
    raise ValueError(ATTACHMENT_ENCODE_FAILED)


def _iter_reference_asset_ids(references: Iterable[Any]) -> list[tuple[str, dict[str, Any]]]:
    rows: list[tuple[str, dict[str, Any]]] = []
    seen: set[str] = set()
    for reference in references or ():
        if hasattr(reference, 'model_dump'):
            value = reference.model_dump(mode='json')
        elif isinstance(reference, Mapping):
            value = dict(reference)
        else:
            continue
        asset = value.get('asset') if isinstance(value.get('asset'), Mapping) else None
        asset_id = asset.get('assetId') if asset else None
        if asset_id is None:
            continue
        key = str(asset_id)
        if key in seen:
            continue
        seen.add(key)
        rows.append((key, value))
    return rows


def _reference_is_stale(ref: Mapping[str, Any], asset: Any) -> bool:
    ref_asset = ref.get('asset') if isinstance(ref.get('asset'), Mapping) else {}
    fingerprint = ref_asset.get('fingerprint')
    revision = ref_asset.get('revision')
    if fingerprint is not None and str(fingerprint) != str(getattr(asset, 'fingerprint', '')):
        return True
    if (isinstance(revision, int) and not isinstance(revision, bool)
            and int(getattr(asset, 'revision', revision)) != revision):
        return True
    return False


def select_attachments(
    references: Iterable[Any],
    assets: Mapping[str, Any],
    read_media: Any,
    capability: StructuredImageCapability,
    *,
    policy_enabled: bool,
) -> AttachmentPlan:
    """Choose at most two current-turn raster images when the capability allows it.

    ``read_media(asset_id) -> (stream, asset)`` must be the snapshot-pinned
    verified media reader; bytes are never read from a catalog path directly.
    """
    plan = AttachmentPlan(policy_enabled=policy_enabled, capability=capability)
    refs = _iter_reference_asset_ids(references)
    plan.total_candidates = len(refs)
    if not policy_enabled:
        plan.reason = capability.reason or ATTACHMENT_POLICY_OFF
        return plan
    if not capability.supported:
        plan.reason = capability.reason
        for _, ref in refs[:MAX_AUDIT_ENTRIES]:
            asset = assets.get(str((ref.get('asset') or {}).get('assetId')))
            entry = _attachment_metadata(ref, asset)
            entry.update({'status': 'omitted', 'reason': capability.reason})
            plan.candidates.append(entry)
            plan.omitted.append(entry)
        plan.truncated = len(refs) > MAX_AUDIT_ENTRIES
        return plan

    plan.reason = ATTACHMENT_READY
    selected_count = 0
    for asset_id, ref in refs:
        asset = assets.get(asset_id)
        entry = _attachment_metadata(ref, asset)
        reason = None
        if asset is not None:
            entry['mimeType'] = entry['sourceMimeType']
        if asset is None:
            reason = ATTACHMENT_MISSING_ASSET
        else:
            mime = _asset_mime(asset)
            if mime not in RASTER_IMAGE_MIMES:
                is_image = mime in IMAGE_MIMES or mime.startswith('image/')
                reason = ATTACHMENT_NON_RASTER if is_image else ATTACHMENT_NOT_IMAGE
            elif _reference_is_stale(ref, asset):
                reason = ATTACHMENT_STALE_REFERENCE
            elif selected_count >= MAX_ATTACHMENTS:
                reason = ATTACHMENT_LIMIT
        if reason is None:
            metadata = getattr(asset, 'metadata', None)
            expected_size = getattr(metadata, 'size', None)
            if not isinstance(expected_size, int) or isinstance(expected_size, bool) or expected_size < 0:
                reason = ATTACHMENT_VERIFY_FAILED
            elif expected_size > MAX_SOURCE_BYTES:
                reason = ATTACHMENT_SOURCE_TOO_LARGE
            else:
                try:
                    stream, _ = read_media(asset_id)
                except ProjectError as failure:
                    reason = (ATTACHMENT_MISSING_ASSET if failure.status == 404
                              else ATTACHMENT_VERIFY_FAILED)
                except OSError:
                    reason = ATTACHMENT_VERIFY_FAILED
                else:
                    try:
                        with stream:
                            source = stream.read(MAX_SOURCE_BYTES + 1)
                    except OSError:
                        reason = ATTACHMENT_VERIFY_FAILED
                    else:
                        if len(source) != expected_size:
                            reason = ATTACHMENT_VERIFY_FAILED
                        else:
                            try:
                                encoded, width, height = _encode_attachment(source)
                            except ValueError as failure:
                                reason = str(failure)
                            except OSError:
                                reason = ATTACHMENT_ENCODE_FAILED
                            else:
                                attachment = ImageAttachment(
                                    asset_id=asset_id,
                                    revision=int(getattr(asset, 'revision', 0) or 0),
                                    fingerprint=str(getattr(asset, 'fingerprint', '')),
                                    mime_type='image/jpeg',
                                    source_mime_type=_asset_mime(asset),
                                    width=width,
                                    height=height,
                                    bytes=len(encoded),
                                    data=encoded,
                                )
                                plan.selected.append(attachment)
                                selected_count += 1
                                entry.update({
                                    'status': 'selected',
                                    'reason': None,
                                    'mimeType': attachment.mime_type,
                                    'width': width,
                                    'height': height,
                                    'bytes': len(encoded),
                                    'fingerprint': attachment.fingerprint,
                                    'revision': attachment.revision,
                                })
                                if len(plan.candidates) < MAX_AUDIT_ENTRIES:
                                    plan.candidates.append(entry)
                                else:
                                    plan.truncated = True
                                continue
        entry.update({'status': 'omitted', 'reason': reason})
        plan.omitted.append(entry)
        if len(plan.candidates) < MAX_AUDIT_ENTRIES:
            plan.candidates.append(entry)
        else:
            plan.truncated = True
    return plan
