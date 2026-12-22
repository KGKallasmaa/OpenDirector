import re

from opendirector.domain.projects import ProjectError
from opendirector.domain.rule_facts import (
    BAILIAN_CANONICAL_HOSTS, SERVICE_VOICE_PATTERN, bailian_url_parts,
)

CANONICAL_URL = f'https://{BAILIAN_CANONICAL_HOSTS[0]}/compatible-mode/v1'
IMAGE_MODELS = ('qwen-image-3.0-pro', 'qwen-image-3.0', 'qwen-image-2.1-pro', 'qwen-image-2.1-turbo')
AUDIO_MODELS = ('qwen3-tts-flash',)
DEFAULT_VOICE = 'Cherry'
IMAGE_PROMPT_LIMIT = 8000
AUDIO_TEXT_LIMIT = 600


def _api_base(url, suffix):
    parts = bailian_url_parts(url)
    if parts is None:
        raise ProjectError('请填写阿里云百炼兼容模式 Base URL，并使用 API Key 鉴权。', 422, code='bailian_connection')
    return f'https://{parts["host"]}/{suffix}'


def native_api_base(url):
    return _api_base(url, 'api/v1')


def compatible_api_base(url):
    parts = bailian_url_parts(url)
    return f'https://{parts["host"]}/compatible-mode/v1' if parts else url


def is_bailian_url(url):
    return bailian_url_parts(url) is not None


def validate_image_input(prompt, *, has_images=False):
    if has_images:
        raise ProjectError('阿里云百炼图片生成仅支持文本提示词，请移除参考图片。', 422,
                           code='bailian_image_reference')
    if not isinstance(prompt, str) or not prompt.strip():
        raise ProjectError('请填写阿里云百炼图片生成提示词。', 422, code='bailian_image_prompt')
    if len(prompt) > IMAGE_PROMPT_LIMIT:
        raise ProjectError(f'阿里云百炼图片生成提示词不能超过 {IMAGE_PROMPT_LIMIT} 个字符。', 422,
                           code='bailian_image_prompt')


def validate_speech_input(text, voice=None, *, has_references=False):
    if has_references:
        raise ProjectError('阿里云百炼语音合成不支持参考素材，请填写朗读文本并选择音色。', 422,
                           code='bailian_speech_reference')
    if not isinstance(text, str) or not text.strip():
        raise ProjectError('请填写阿里云百炼语音合成文本。', 422, code='bailian_speech_text')
    if len(text) > AUDIO_TEXT_LIMIT:
        raise ProjectError(f'阿里云百炼单次语音合成文本不能超过 {AUDIO_TEXT_LIMIT} 个字符。', 422,
                           code='bailian_speech_text')
    if voice not in (None, '') and (not isinstance(voice, str) or not re.fullmatch(SERVICE_VOICE_PATTERN, voice)):
        raise ProjectError('请填写有效的阿里云百炼音色名称。', 422, code='bailian_speech_voice')


def validate_connection(kind, config):
    native_api_base(config.get('url'))
    if config.get('authMode', 'bearer') != 'bearer':
        raise ProjectError('阿里云百炼需要使用 API Key 鉴权。', 422, code='bailian_connection')
    model = config.get('modelId')
    if kind == 'image' and model not in IMAGE_MODELS:
        raise ProjectError('请选择支持图片生成的百炼模型。', 422, code='bailian_model')
    if kind == 'audio' and model not in AUDIO_MODELS:
        raise ProjectError('请选择支持语音合成的百炼模型。', 422, code='bailian_model')


def matches(capability, model):
    if capability == 'IG':
        return model in IMAGE_MODELS
    if capability == 'TTS':
        return model in AUDIO_MODELS
    if capability == 'TG':
        return True
    return False
