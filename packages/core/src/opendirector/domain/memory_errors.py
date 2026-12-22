"""Stable media-observation diagnostics shared by business and presentation boundaries."""
from opendirector.domain.projects import ProjectError

OBSERVATION_MESSAGES = {
    'observation_context_missing': (
        '缺少当前会话上下文，无法记录媒体观察。',
        'The current conversation context is unavailable, so the media observation was not recorded.',
    ),
    'observation_context_invalid': (
        '当前会话标识无效，无法记录媒体观察。',
        'The current conversation identity is invalid, so the media observation was not recorded.',
    ),
    'observation_config_unavailable': (
        '无法确定当前模型配置指纹，媒体观察未记录。',
        'The current model configuration fingerprint is unavailable, so the media observation was not recorded.',
    ),
    'observation_asset_mismatch': (
        '观察必须引用当前工程中精确匹配的素材版本（AssetRef 已过期、不存在或类型不符）。',
        'An observation must reference the exact asset revision in this project. The AssetRef is stale, missing, or has the wrong kind.',
    ),
}


def observation_error_message(code: str, language: str | None) -> str | None:
    messages = OBSERVATION_MESSAGES.get(code)
    if messages is None:
        return None
    english = (language or '').lower().startswith('en')
    return messages[1 if english else 0]


def observation_error(code: str, status: int = 409) -> ProjectError:
    return ProjectError(OBSERVATION_MESSAGES[code][0], status, code=code)
