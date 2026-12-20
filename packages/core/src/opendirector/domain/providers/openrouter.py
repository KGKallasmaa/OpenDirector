from opendirector.domain.projects import ProjectError

PROTOCOL = 'openrouter'
BASE = 'https://openrouter.ai/api/v1'
MUSE_IMAGE_MODEL = 'meta/muse-image-2'
MUSE_VIDEO_MODEL = 'meta/muse-video-2'
IMAGE_PROFILE = 'openrouter-image'
VIDEO_PROFILE = 'openrouter-video'
IMAGE_BYTES = 20 * 1024 * 1024
VIDEO_BYTES = 50 * 1024 * 1024
AUDIO_BYTES = 15 * 1024 * 1024
REQUEST_BYTES = 64 * 1024 * 1024
PROMPT_LIMIT = 20000
IMAGE_TYPES = frozenset({'image/png', 'image/jpeg', 'image/webp', 'image/gif'})
VIDEO_TYPES = frozenset({'video/mp4', 'video/quicktime', 'video/webm'})
AUDIO_TYPES = frozenset({'audio/mpeg', 'audio/wav', 'audio/x-wav', 'audio/mp4', 'audio/ogg', 'audio/flac'})
MUSE_VIDEO_RATIOS = ('16:9', '9:16', '1:1', '4:3', '3:4', '21:9')
VIDEO_RATIOS = ('16:9', '9:16', '1:1', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '2:1')
IMAGE_RATIOS = ('1:1', '16:9', '9:16', '4:3', '3:4', '3:2', '2:3', '21:9', '9:21', '4:5', '5:4')
IMAGE_OUTPUTS = tuple((ratio, 'auto') for ratio in IMAGE_RATIOS)


def validate_model(config):
    if config.get('kind') not in {'image', 'video'}:
        raise ProjectError('OpenRouter 协议仅支持图片和视频模型。', 422, code='openrouter_model')
    model_id = str(config.get('modelId') or '').strip()
    if not model_id or len(model_id) > 200 or any(ord(char) < 32 for char in model_id):
        raise ProjectError('请填写有效的 OpenRouter 模型 ID。', 422, code='openrouter_model')
    if config.get('connectionType', 'api') != 'api':
        raise ProjectError('OpenRouter 接口需使用服务商 API 连接。', 422, code='openrouter_model')


def supports_frame_images(model_id):
    return str(model_id or '').strip().lower() != MUSE_VIDEO_MODEL


def video_ratios(model_id=MUSE_VIDEO_MODEL):
    return MUSE_VIDEO_RATIOS if str(model_id or '').strip().lower() == MUSE_VIDEO_MODEL else VIDEO_RATIOS


def wire_resolution(resolution):
    text = str(resolution).strip()
    upper = text.upper()
    if upper.endswith('K'):
        return upper
    if upper.endswith('P'):
        return upper.lower()
    return text


def video_capabilities(model_id=MUSE_VIDEO_MODEL):
    if str(model_id or '').strip().lower() == MUSE_VIDEO_MODEL:
        return {
            'outputs': [{'resolution': '720P', 'durations': list(range(4, 31))}],
            'defaultResolution': '720P',
            'defaultDuration': 5,
            'dimensionStep': 2,
        }
    return {
        'outputs': [{'resolution': label, 'durations': list(range(4, 16))} for label in ('720P', '1080P')],
        'defaultResolution': 'auto',
        'defaultDuration': 5,
        'dimensionStep': 2,
    }


def capabilities_from_catalog(item):
    raw_resolutions = item.get('supported_resolutions') if isinstance(item, dict) else None
    resolutions = []
    for entry in raw_resolutions or ():
        if not isinstance(entry, str):
            continue
        label = entry.strip().upper()
        if not label or label in {'AUTO', '自动'} or len(label) > 24 or label in resolutions:
            continue
        if label[0].isalnum() and all(ch.isalnum() or ch in '_.-' for ch in label):
            resolutions.append(label)
    if not resolutions:
        resolutions = ['720P']
    raw_durations = item.get('supported_durations') if isinstance(item, dict) else None
    durations = sorted({
        value for value in (raw_durations or ())
        if isinstance(value, int) and not isinstance(value, bool) and 1 <= value <= 60
    })
    if not durations:
        durations = [5, 8, 10]
    default_duration = 5 if 5 in durations else durations[0]
    default_resolution = resolutions[0] if len(resolutions) == 1 else 'auto'
    return {
        'outputs': [{'resolution': label, 'durations': durations} for label in resolutions[:20]],
        'defaultResolution': default_resolution,
        'defaultDuration': default_duration,
        'dimensionStep': 2,
    }


def validate_video_outputs(capabilities):
    outputs = capabilities.get('outputs') if isinstance(capabilities, dict) else None
    if not outputs or any(
        item.get('width') is not None
        or item.get('height') is not None
        or not item.get('durations')
        or any(isinstance(second, bool) or not isinstance(second, int) or not 1 <= second <= 60 for second in item['durations'])
        for item in outputs
    ):
        raise ProjectError('OpenRouter 视频输出规格无效，请选择分辨率和 1–60 秒整数时长。', 422, code='openrouter_output')


def validate_image_output(aspect_ratio, size='auto'):
    if size not in {None, 'auto'}:
        raise ProjectError('OpenRouter 图片仅支持自动尺寸和画幅比例，不支持固定像素尺寸，请将尺寸设为自动。', 422, code='openrouter_output')
    if aspect_ratio is not None and aspect_ratio not in IMAGE_RATIOS:
        raise ProjectError('OpenRouter 图片不支持所选画幅比例，请重新选择。', 422, code='openrouter_output')
    return 'auto'


def image_parameters(config, intent):
    validate_model({**config, 'kind': 'image'})
    ratio = intent.get('aspectRatio')
    size = validate_image_output(ratio, intent.get('size', 'auto'))
    params = {
        'size': size,
        'output_format': 'png',
        'response_format': 'url',
    }
    if ratio is not None:
        params['aspect_ratio'] = ratio
    return params


def video_parameters(config, intent):
    validate_model({**config, 'kind': 'video'})
    caps = config.get('videoCapabilities') or video_capabilities(config['modelId'])
    validate_video_outputs(caps)
    mode = intent.get('videoMode', 'first_frame')
    if mode not in {'first_frame', 'reference'}:
        raise ProjectError('OpenRouter 视频支持文生视频、首尾帧和参考模式。', 422, code='openrouter_parameters')
    seconds = intent.get('durationSeconds')
    seconds = caps['defaultDuration'] if seconds is None else seconds
    if isinstance(seconds, bool) or not isinstance(seconds, (int, float)) or not float(seconds).is_integer():
        raise ProjectError('OpenRouter 视频输出规格无效，请选择分辨率和 1–60 秒整数时长。', 422, code='openrouter_output')
    seconds = int(seconds)
    resolution = intent.get('resolution', 'auto')
    if resolution in (None, 'auto'):
        eligible = [item['resolution'] for item in caps['outputs'] if seconds in item['durations']]
        if not eligible:
            raise ProjectError('OpenRouter 视频输出规格无效，请选择分辨率和 1–60 秒整数时长。', 422, code='openrouter_output')
        resolution = caps['defaultResolution'] if caps['defaultResolution'] in eligible else eligible[0]
    else:
        resolution = str(resolution).upper()
        if not any(item['resolution'] == resolution and seconds in item['durations'] for item in caps['outputs']):
            raise ProjectError('OpenRouter 视频输出规格无效，请选择分辨率和 1–60 秒整数时长。', 422, code='openrouter_output')
    ratio = intent.get('aspectRatio')
    if ratio not in (None, 'adaptive') and ratio not in video_ratios(config['modelId']):
        raise ProjectError('请选择 OpenRouter 视频模型支持的画幅比例。', 422, code='openrouter_parameters')
    generate_audio = intent.get('generateAudio', True)
    if not isinstance(generate_audio, bool):
        raise ProjectError('请选择 OpenRouter 视频模型支持的音频选项。', 422, code='openrouter_parameters')
    return {
        'duration': seconds,
        'resolution': resolution,
        'ratio': ratio or 'adaptive',
        'generate_audio': generate_audio,
    }
