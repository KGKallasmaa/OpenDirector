"""Turn-level capability negotiation for structured image input."""
from __future__ import annotations

import os
from collections.abc import Mapping

from opendirector.domain.agent_runtime import (
    StructuredImageCapability,
    negotiate_structured_image,
)

IMAGE_ATTACHMENTS_ENV = 'OPENDIRECTOR_IMAGE_ATTACHMENTS'
IMAGE_ATTACHMENT_MODE_ENV = IMAGE_ATTACHMENTS_ENV
_ENABLED_VALUES = frozenset({'1', 'true', 'yes', 'on', 'enabled'})


def image_attachments_enabled() -> bool:
    """Image attachments are an explicit opt-in and stay off by default."""
    value = os.environ.get(IMAGE_ATTACHMENTS_ENV, 'off').strip().lower()
    return value in _ENABLED_VALUES


def turn_capability(
    runtime: str,
    config: Mapping | None = None,
    *,
    input_modalities=None,
    policy_enabled: bool | None = None,
) -> StructuredImageCapability:
    """Recompute the effective image capability for one turn."""
    if input_modalities is None:
        modalities = tuple((config or {}).get('inputModalities') or ())
    else:
        modalities = tuple(input_modalities or ())
    runtime_name = '' if runtime is None else str(runtime)
    return negotiate_structured_image(
        runtime_name,
        modalities,
        policy_enabled=image_attachments_enabled() if policy_enabled is None else bool(policy_enabled),
    )


def declared_model_input_modalities(runtime: str, config: Mapping | None) -> list[str]:
    """Modalities advertised to a native runtime for the selected model.

    Image input is advertised only when both the model declaration and the
    runtime/transport declaration agree. The attachment policy switch is not
    applied here: native tool-based reading is existing runtime behavior, while
    policy gates one-turn inline attachments.
    """
    modalities = [str(item) for item in ((config or {}).get('inputModalities') or ())]
    if not modalities:
        return ['text']
    capability = negotiate_structured_image('default' if runtime == 'default' else runtime,
                                            modalities, policy_enabled=True)
    if capability.model_supports_image and not capability.supported:
        modalities = [item for item in modalities if item != 'image'] or ['text']
    return modalities
