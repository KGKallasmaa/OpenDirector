import base64
from io import BytesIO
import os
from pathlib import Path
from types import SimpleNamespace

from PIL import Image

from opendirector.agent import attachments
from opendirector.domain.agent_runtime import negotiate_structured_image
from opendirector.domain.projects import ProjectError


def _image_bytes(size=(13, 7), color='purple', format='PNG'):
    buffer = BytesIO()
    Image.new('RGB', size, color).save(buffer, format=format)
    return buffer.getvalue()


def _asset(root: Path, asset_id: str, data: bytes, mime='image/png', size=(13, 7), revision=1):
    path = root / 'assets' / asset_id
    path.parent.mkdir(parents=True, exist_ok=True)
    if data is not None:
        path.write_bytes(data)
    return SimpleNamespace(
        id=asset_id, path=f'assets/{asset_id}', kind='image',
        revision=revision, fingerprint=f'sha256:{asset_id}',
        name=f'{asset_id}.png',
        metadata=SimpleNamespace(mimeType=mime, width=size[0], height=size[1],
                                 size=len(data) if data is not None else 0),
    )


def _reader(root: Path, assets):
    def read(asset_id):
        asset = assets[asset_id]
        path = Path(root) / asset.path
        try:
            stream = path.open('rb')
        except FileNotFoundError:
            raise ProjectError('素材文件缺失，元信息与历史已保留，请恢复文件。', 409,
                               code='storage_unavailable') from None
        return stream, asset
    return read


def _ref(asset, fingerprint=None):
    return {
        'id': f'ref-{asset.id}',
        'name': asset.name,
        'asset': {
            'assetId': asset.id,
            'revision': asset.revision,
            'fingerprint': fingerprint or asset.fingerprint,
            'kind': asset.kind,
        },
    }


def _capability(supported=True, reason=None):
    capability = negotiate_structured_image(
        'default', ['text', 'image'] if supported else ['text'], policy_enabled=True,
    )
    if reason is not None:
        assert capability.reason == reason
    return capability


def test_three_references_select_two_deterministically_and_keep_the_third_as_card(tmp_path):
    data = _image_bytes()
    assets = {key: _asset(tmp_path, key, data) for key in ('a', 'b', 'c')}
    refs = [_ref(assets[key]) for key in ('a', 'b', 'c')]
    plan = attachments.select_attachments(
        refs, assets, _reader(tmp_path, assets), _capability(), policy_enabled=True,
    )
    assert [item.asset_id for item in plan.selected] == ['a', 'b']
    assert [(entry['assetId'], entry['status'], entry['reason']) for entry in plan.omitted] == [
        ('c', 'omitted', attachments.ATTACHMENT_LIMIT)]
    assert plan.reason == attachments.ATTACHMENT_READY
    assert all(item.bytes <= attachments.MAX_ENCODED_BYTES for item in plan.selected)
    audit = plan.as_dict()
    assert audit['selectedCount'] == 2 and audit['candidateCount'] == 3
    assert base64.b64encode(plan.selected[0].data).decode('ascii') not in str(audit)


def test_large_image_is_downscaled_to_512_and_50kb(tmp_path):
    raw = os.urandom(4096 * 2048 * 3)
    image = Image.frombytes('RGB', (4096, 2048), raw)
    buffer = BytesIO()
    image.save(buffer, format='PNG')
    data = buffer.getvalue()
    asset = _asset(tmp_path, 'large', data, size=(4096, 2048))
    plan = attachments.select_attachments(
        [_ref(asset)], {'large': asset}, _reader(tmp_path, {'large': asset}), _capability(),
        policy_enabled=True,
    )
    assert len(plan.selected) == 1
    selected = plan.selected[0]
    assert max(selected.width, selected.height) <= attachments.MAX_LONG_EDGE
    assert selected.bytes <= attachments.MAX_ENCODED_BYTES
    assert selected.mime_type == 'image/jpeg'
    assert Image.open(BytesIO(selected.data)).size == (selected.width, selected.height)


def test_invalid_or_non_raster_inputs_are_omitted_with_stable_reasons(tmp_path):
    corrupt = _asset(tmp_path, 'corrupt', b'not an image')
    audio = _asset(tmp_path, 'audio', b'ID3', mime='audio/mpeg', size=(0, 0))
    video = _asset(tmp_path, 'video', b'ftyp', mime='video/mp4', size=(0, 0))
    svg = _asset(tmp_path, 'svg', b'<svg/>', mime='image/svg+xml', size=(1, 1))
    stale = _asset(tmp_path, 'stale', _image_bytes())
    good = _asset(tmp_path, 'good', _image_bytes())
    assets = {item.id: item for item in (corrupt, audio, video, svg, stale, good)}
    refs = [
        _ref(corrupt), _ref(audio), _ref(video), _ref(svg),
        _ref(stale, fingerprint='sha256:old'), _ref(good),
        _ref(SimpleNamespace(id='missing', name='missing.png', revision=1,
                             fingerprint='sha256:missing', kind='image')),
    ]
    plan = attachments.select_attachments(
        refs, assets, _reader(tmp_path, assets), _capability(), policy_enabled=True,
    )
    assert [item.asset_id for item in plan.selected] == ['good']
    reasons = {entry['assetId']: entry['reason'] for entry in plan.omitted}
    assert reasons == {
        'corrupt': attachments.ATTACHMENT_DECODE_FAILED,
        'audio': attachments.ATTACHMENT_NOT_IMAGE,
        'video': attachments.ATTACHMENT_NOT_IMAGE,
        'svg': attachments.ATTACHMENT_NON_RASTER,
        'stale': attachments.ATTACHMENT_STALE_REFERENCE,
        'missing': attachments.ATTACHMENT_MISSING_ASSET,
    }


def _forbidden_reader(asset_id):
    raise AssertionError(f'attachment bytes must not be read for {asset_id}')


def test_policy_off_and_capability_rejection_never_touch_bytes(tmp_path):
    asset = _asset(tmp_path, 'image', None)
    missing_path = tmp_path / 'assets' / 'image'
    assert not missing_path.exists()
    disabled = negotiate_structured_image('default', ['text', 'image'], policy_enabled=False)
    plan = attachments.select_attachments(
        [_ref(asset)], {'image': asset}, _forbidden_reader, disabled, policy_enabled=False,
    )
    assert plan.selected == [] and plan.reason == attachments.ATTACHMENT_POLICY_OFF
    assert plan.as_dict()['enabled'] is False
    rejected = negotiate_structured_image('default', ['text'], policy_enabled=True)
    plan = attachments.select_attachments(
        [_ref(asset)], {'image': asset}, _forbidden_reader, rejected, policy_enabled=True,
    )
    assert plan.selected == []
    assert plan.reason == 'image_input_model_unsupported'
    assert plan.omitted[0]['reason'] == 'image_input_model_unsupported'
    assert not missing_path.exists()


def test_wire_parts_attach_only_to_last_user_message_without_mutating_input(tmp_path):
    asset = _asset(tmp_path, 'image', _image_bytes())
    plan = attachments.select_attachments(
        [_ref(asset)], {'image': asset}, _reader(tmp_path, {'image': asset}), _capability(),
        policy_enabled=True,
    )
    messages = [
        {'role': 'user', 'content': 'first'},
        {'role': 'assistant', 'content': 'reply'},
        {'role': 'user', 'content': 'current'},
    ]
    updated = attachments.attach_openai_images(messages, plan.selected)
    assert messages[2]['content'] == 'current'
    parts = updated[2]['content']
    assert parts[0] == {'type': 'text', 'text': 'current'}
    assert parts[1]['type'] == 'image_url'
    assert parts[1]['image_url']['url'].startswith('data:image/jpeg;base64,')
    assert updated[0] is messages[0]
    assert attachments.attach_openai_images(messages, ()) is messages


def test_verified_reader_rejection_omits_asset_without_emitting_attachment(tmp_path):
    good = _asset(tmp_path, 'good', _image_bytes())
    tampered = _asset(tmp_path, 'tampered', _image_bytes(color='red'))

    def read(asset_id):
        if asset_id == 'tampered':
            raise ProjectError('素材文件内容已变化，已阻止返回错误媒体。', 409,
                               code='storage_unavailable')
        return _reader(tmp_path, {'good': good})(asset_id)

    plan = attachments.select_attachments(
        [_ref(tampered), _ref(good)], {'tampered': tampered, 'good': good}, read,
        _capability(), policy_enabled=True,
    )
    assert [item.asset_id for item in plan.selected] == ['good']
    assert [(entry['assetId'], entry['reason']) for entry in plan.omitted] == [
        ('tampered', attachments.ATTACHMENT_VERIFY_FAILED)]
    audit = plan.as_dict()
    assert audit['selectedCount'] == 1 and audit['omitted'][0]['reason'] == 'image_attachment_verify_failed'
    rejected = attachments.select_attachments(
        [_ref(tampered)], {'tampered': tampered}, read, _capability(), policy_enabled=True,
    )
    messages = [{'role': 'user', 'content': 'hi'}]
    assert rejected.selected == []
    assert attachments.attach_openai_images(messages, rejected.selected) is messages
    assert 'image_url' not in str(messages)


def test_oversized_source_is_omitted_before_reading_bytes(tmp_path):
    asset = _asset(tmp_path, 'huge', None)
    asset.metadata.size = attachments.MAX_SOURCE_BYTES + 1
    plan = attachments.select_attachments(
        [_ref(asset)], {'huge': asset}, _forbidden_reader, _capability(), policy_enabled=True,
    )
    assert plan.selected == []
    assert [(entry['assetId'], entry['reason']) for entry in plan.omitted] == [
        ('huge', attachments.ATTACHMENT_SOURCE_TOO_LARGE)]


def test_reader_size_mismatch_omits_asset(tmp_path):
    asset = _asset(tmp_path, 'short', _image_bytes())
    asset.metadata.size = asset.metadata.size + 1
    plan = attachments.select_attachments(
        [_ref(asset)], {'short': asset}, _reader(tmp_path, {'short': asset}),
        _capability(), policy_enabled=True,
    )
    assert plan.selected == []
    assert plan.omitted[0]['reason'] == attachments.ATTACHMENT_VERIFY_FAILED
