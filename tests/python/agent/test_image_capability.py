"""Capability negotiation for structured image input in memory/attachment turns."""
import os

import pytest

from opendirector.agent.capabilities import (
    IMAGE_ATTACHMENTS_ENV,
    declared_model_input_modalities,
    image_attachments_enabled,
    turn_capability,
)
from opendirector.agent.memory import turn_config_fingerprint
from opendirector.domain.memory import config_fingerprint
from opendirector.agent.runtime import RUNTIMES, runtime_catalog
from opendirector.domain.agent_runtime import (
    IMAGE_INPUT_MODEL_UNSUPPORTED,
    IMAGE_INPUT_POLICY_OFF,
    IMAGE_INPUT_READY,
    IMAGE_INPUT_REASONS,
    IMAGE_INPUT_RUNTIME_UNKNOWN,
    IMAGE_INPUT_TRANSPORT_UNSUPPORTED,
    IMAGE_PROMPT_HARNESSES,
    IMAGE_INPUT_REASON_TEXT,
    STRUCTURED_IMAGE_CAPABILITY_VERSION,
    image_input_reason_text,
    negotiate_structured_image,
    runtime_supports_structured_image,
)


pytestmark = pytest.mark.cpu


@pytest.mark.parametrize(
    ('runtime', 'modalities', 'policy', 'reason', 'supported'),
    [
        ('default', ('text', 'image'), True, IMAGE_INPUT_READY, True),
        ('default', ('text', 'image'), False, IMAGE_INPUT_POLICY_OFF, False),
        ('default', ('text',), True, IMAGE_INPUT_MODEL_UNSUPPORTED, False),
        ('default', ('text',), False, IMAGE_INPUT_MODEL_UNSUPPORTED, False),
        ('opencode', ('text', 'image'), True, IMAGE_INPUT_TRANSPORT_UNSUPPORTED, False),
        ('opencode', ('text',), True, IMAGE_INPUT_TRANSPORT_UNSUPPORTED, False),
        ('codex', ('text', 'image'), True, IMAGE_INPUT_TRANSPORT_UNSUPPORTED, False),
        ('claude', ('text', 'image'), True, IMAGE_INPUT_TRANSPORT_UNSUPPORTED, False),
        ('pi', ('text', 'image'), True, IMAGE_INPUT_TRANSPORT_UNSUPPORTED, False),
        ('unverified-runtime', ('text', 'image'), True, IMAGE_INPUT_RUNTIME_UNKNOWN, False),
        ('', ('text', 'image'), True, IMAGE_INPUT_RUNTIME_UNKNOWN, False),
    ],
)
def test_structured_image_capability_matrix(runtime, modalities, policy, reason, supported):
    capability = negotiate_structured_image(runtime, modalities, policy_enabled=policy)
    assert capability.supported is supported
    assert capability.reason == reason
    assert capability.model_supports_image is ('image' in modalities)
    assert capability.runtime_supports_image is (runtime == 'default')
    assert capability.capability_version == STRUCTURED_IMAGE_CAPABILITY_VERSION
    payload = capability.as_dict()
    assert payload['reason'] == reason
    assert payload['supported'] is supported
    if supported:
        assert capability.transport != 'none' and capability.transport_version != 'none'


def test_runtime_catalog_declares_versioned_transport_and_unknown_is_unsupported():
    assert RUNTIMES['default'].supportsStructuredImage is True
    assert RUNTIMES['default'].structuredImageTransport == 'model-gateway'
    assert RUNTIMES['codex'].supportsStructuredImage is False
    assert RUNTIMES['codex'].structuredImageTransport is None
    assert RUNTIMES['claude'].supportsStructuredImage is False
    assert RUNTIMES['claude'].structuredImageTransport is None
    assert RUNTIMES['opencode'].supportsStructuredImage is False
    assert RUNTIMES['opencode'].structuredImageTransport is None
    assert RUNTIMES['opencode'].structuredImageTransportVersion == 'none'
    catalog = {item['id']: item for item in runtime_catalog()}
    assert catalog['default']['supportsStructuredImage'] is True
    assert catalog['default']['structuredImageTransportVersion'] == 'inline-chat-v1'
    assert catalog['pi']['supportsStructuredImage'] is False
    assert runtime_supports_structured_image('codex') is False
    assert runtime_supports_structured_image('claude') is False
    assert runtime_supports_structured_image('unverified-runtime') is False
    assert IMAGE_PROMPT_HARNESSES == frozenset({'codex', 'claude'})


def test_capability_reason_copy_covers_zh_cn_and_en_us():
    assert IMAGE_INPUT_REASONS == frozenset(IMAGE_INPUT_REASON_TEXT)
    for reason in IMAGE_INPUT_REASONS:
        chinese = image_input_reason_text(reason, 'zh-CN')
        english = image_input_reason_text(reason, 'en-US')
        assert any('一' <= char <= '鿿' for char in chinese)
        assert chinese != english and chinese and english
        assert image_input_reason_text(reason, 'zh') == chinese
        assert image_input_reason_text(reason, 'en') == english
    assert image_input_reason_text('unknown_code', 'en-US') == IMAGE_INPUT_REASON_TEXT[IMAGE_INPUT_RUNTIME_UNKNOWN]['en-US']


def test_image_attachments_policy_switch_defaults_off(monkeypatch):
    monkeypatch.delenv(IMAGE_ATTACHMENTS_ENV, raising=False)
    assert image_attachments_enabled() is False
    assert turn_capability('default', {'inputModalities': ['text', 'image']}).reason == IMAGE_INPUT_POLICY_OFF
    for value in ('1', 'true', 'yes', 'on', 'enabled', ' ON '):
        monkeypatch.setenv(IMAGE_ATTACHMENTS_ENV, value)
        assert image_attachments_enabled() is True
        capability = turn_capability('default', {'inputModalities': ['text', 'image']})
        assert capability.supported is True and capability.reason == IMAGE_INPUT_READY
    for value in ('0', 'false', 'no', 'off', 'unexpected', ''):
        monkeypatch.setenv(IMAGE_ATTACHMENTS_ENV, value)
        assert image_attachments_enabled() is False


def test_fingerprint_changes_with_capability_inputs_and_transport_version():
    vision = {'inputModalities': ['text', 'image'], 'modelId': 'vision', 'id': 'cfg'}
    text = {'inputModalities': ['text'], 'modelId': 'text', 'id': 'cfg'}
    first = turn_config_fingerprint('default', vision, policy_enabled=True)
    same = turn_config_fingerprint('default', {'modelId': 'vision', 'id': 'cfg',
                                               'inputModalities': ('image', 'text')}, policy_enabled=True)
    policy_off = turn_config_fingerprint('default', vision, policy_enabled=False)
    text_only = turn_config_fingerprint('default', text, policy_enabled=True)
    transport_unsupported = turn_config_fingerprint('opencode', vision, policy_enabled=True)
    assert first == same
    assert len({first, policy_off, text_only, transport_unsupported}) == 4
    base = dict(runtime='default', input_modalities=('text', 'image'))
    assert config_fingerprint(**base, capability_version=STRUCTURED_IMAGE_CAPABILITY_VERSION,
                              image_input=True, image_input_reason=IMAGE_INPUT_READY,
                              image_transport='model-gateway', image_transport_version='inline-chat-v1') \
        != config_fingerprint(**base, capability_version=STRUCTURED_IMAGE_CAPABILITY_VERSION,
                              image_input=True, image_input_reason=IMAGE_INPUT_READY,
                              image_transport='model-gateway', image_transport_version='inline-chat-v2')


def test_declared_model_modalities_do_not_advertise_image_when_transport_rejects_it():
    assert declared_model_input_modalities('default', {'inputModalities': ['text', 'image']}) == ['text', 'image']
    assert declared_model_input_modalities('default', {'inputModalities': ['text']}) == ['text']
    assert declared_model_input_modalities('default', None) == ['text']
    assert turn_capability('default', None, policy_enabled=True).reason == IMAGE_INPUT_MODEL_UNSUPPORTED
    assert declared_model_input_modalities('opencode', {'inputModalities': ['text', 'image']}) == ['text']
    assert declared_model_input_modalities('default', {'inputModalities': ['text', 'audio']}) == ['text', 'audio']
