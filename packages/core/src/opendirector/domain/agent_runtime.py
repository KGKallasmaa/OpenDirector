"""Stable identifiers and capability negotiation for Agent runtimes shared across layers."""

from dataclasses import dataclass
from typing import Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field

RuntimeId = Literal['default', 'opencode', 'codex', 'claude', 'jiuwenswarm', 'deepseek', 'pi', 'antigravity', 'workbuddy']
RUNTIME_IDS = frozenset({'default', 'opencode', 'codex', 'claude', 'jiuwenswarm', 'deepseek', 'pi', 'antigravity', 'workbuddy'})

ASK_SUPPORTED_RUNTIMES = frozenset({'default', 'opencode', 'claude', 'codex', 'deepseek', 'pi'})

STRUCTURED_IMAGE_CAPABILITY_VERSION = 'structured-image:v1'
STRUCTURED_IMAGE_TRANSPORTS: dict[str, tuple[str, str]] = {
    'default': ('model-gateway', 'inline-chat-v1'),
}
IMAGE_PROMPT_HARNESSES = frozenset({'codex', 'claude'})

IMAGE_INPUT_READY = 'image_input_ready'
IMAGE_INPUT_POLICY_OFF = 'image_input_policy_off'
IMAGE_INPUT_MODEL_UNSUPPORTED = 'image_input_model_unsupported'
IMAGE_INPUT_TRANSPORT_UNSUPPORTED = 'image_input_transport_unsupported'
IMAGE_INPUT_RUNTIME_UNKNOWN = 'image_input_runtime_unknown'
IMAGE_INPUT_REASONS = frozenset({
    IMAGE_INPUT_READY,
    IMAGE_INPUT_POLICY_OFF,
    IMAGE_INPUT_MODEL_UNSUPPORTED,
    IMAGE_INPUT_TRANSPORT_UNSUPPORTED,
    IMAGE_INPUT_RUNTIME_UNKNOWN,
})
IMAGE_INPUT_REASON_TEXT = {
    IMAGE_INPUT_READY: {
        'zh-CN': '当前模型与运行时支持结构化图片输入。',
        'en-US': 'The selected model and runtime accept structured image input.',
    },
    IMAGE_INPUT_POLICY_OFF: {
        'zh-CN': '图片附件开关已关闭，本次不发送图片。',
        'en-US': 'Image attachments are turned off; no image bytes will be sent.',
    },
    IMAGE_INPUT_MODEL_UNSUPPORTED: {
        'zh-CN': '所选模型未声明图片输入能力，本次不发送图片。',
        'en-US': 'The selected model does not declare image input; no image bytes will be sent.',
    },
    IMAGE_INPUT_TRANSPORT_UNSUPPORTED: {
        'zh-CN': '所选运行时或传输层不支持结构化图片输入。',
        'en-US': 'The selected runtime or transport does not support structured image input.',
    },
    IMAGE_INPUT_RUNTIME_UNKNOWN: {
        'zh-CN': '未知的运行时，按不支持图片输入处理。',
        'en-US': 'Unknown runtime; treated as not supporting image input.',
    },
}


class AssistantModel(BaseModel):
    model_config = ConfigDict(extra='forbid', frozen=True)
    runtime: RuntimeId = Field(description='Agent runtime that runs the selected model.')
    modelId: UUID | None = Field(default=None, description='Identifier of the saved model configuration, if selected.')
    runtimeModel: str | None = Field(default=None, max_length=200, description='Model name recognized by the selected runtime.')
    thinking: Literal['auto', 'low', 'medium', 'high'] = Field(
        default='auto', description='Reasoning effort requested from the runtime. Use auto for its default.')


def supports_ask(runtime: str) -> bool:
    """Only runtimes with a verified pause/resume protocol may admit Ask mode."""
    return runtime in ASK_SUPPORTED_RUNTIMES


def structured_image_transport(runtime: str) -> tuple[str, str] | None:
    """(transport id, transport version) for inline structured image input."""
    return STRUCTURED_IMAGE_TRANSPORTS.get(runtime)


def runtime_supports_structured_image(runtime: str) -> bool:
    return runtime in STRUCTURED_IMAGE_TRANSPORTS


def image_input_reason_text(reason: str, language: str = 'en-US') -> str:
    """Localized copy for one stable capability reason code."""
    texts = IMAGE_INPUT_REASON_TEXT.get(reason, IMAGE_INPUT_REASON_TEXT[IMAGE_INPUT_RUNTIME_UNKNOWN])
    return texts['zh-CN'] if str(language or '').lower().startswith('zh') else texts['en-US']


@dataclass(frozen=True)
class StructuredImageCapability:
    runtime: str
    supported: bool
    reason: str
    model_supports_image: bool
    runtime_supports_image: bool
    policy_enabled: bool
    input_modalities: tuple[str, ...]
    transport: str
    transport_version: str
    capability_version: str = STRUCTURED_IMAGE_CAPABILITY_VERSION

    def as_dict(self) -> dict:
        return {
            'runtime': self.runtime,
            'supported': self.supported,
            'reason': self.reason,
            'modelSupportsImage': self.model_supports_image,
            'runtimeSupportsImage': self.runtime_supports_image,
            'policyEnabled': self.policy_enabled,
            'inputModalities': list(self.input_modalities),
            'transport': self.transport,
            'transportVersion': self.transport_version,
            'capabilityVersion': self.capability_version,
        }


def negotiate_structured_image(
    runtime: str,
    input_modalities=(),
    *,
    policy_enabled: bool,
) -> StructuredImageCapability:
    """Effective structured-image ability for one turn.

    Effective capability is the intersection of the selected model's declared
    modalities, the runtime/transport declaration, and the policy switch.
    Unknown runtimes are unsupported. Precedence is deterministic: unknown
    runtime, unsupported transport, unsupported model, policy off, ready.
    """
    modalities = tuple(str(item) for item in (input_modalities or ()))
    known = runtime in RUNTIME_IDS
    declaration = structured_image_transport(runtime)
    transport, transport_version = declaration or ('none', 'none')
    runtime_supports = declaration is not None
    model_supports = 'image' in modalities
    if not known:
        reason = IMAGE_INPUT_RUNTIME_UNKNOWN
    elif not runtime_supports:
        reason = IMAGE_INPUT_TRANSPORT_UNSUPPORTED
    elif not model_supports:
        reason = IMAGE_INPUT_MODEL_UNSUPPORTED
    elif not policy_enabled:
        reason = IMAGE_INPUT_POLICY_OFF
    else:
        reason = IMAGE_INPUT_READY
    return StructuredImageCapability(
        runtime=str(runtime or ''),
        supported=reason == IMAGE_INPUT_READY,
        reason=reason,
        model_supports_image=model_supports,
        runtime_supports_image=runtime_supports,
        policy_enabled=bool(policy_enabled),
        input_modalities=modalities,
        transport=transport,
        transport_version=transport_version,
    )
