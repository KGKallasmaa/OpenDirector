import asyncio
import json
from email.parser import BytesParser
from email.policy import default
from types import SimpleNamespace
from uuid import uuid4

import httpx
import pytest
from opendirector.domain.creation.assets import AssetRef, MediaMetadata
from opendirector.domain.creation.generation import (
    ResolvedReference,
    VideoGenerationSpec,
    VideoParameters,
    validate_generation,
)
from opendirector.domain.creation.models import ModelConfigPublic
from opendirector.domain.generation import GenerationError
from opendirector.domain.input_rules import input_rules
from opendirector.domain.projects import ProjectError
from opendirector.domain.providers.capabilities import EditMask, MediaResult, VideoEditRequest
from opendirector.integrations.fasth3 import generation_fields, native_prompt, video_parameters
from opendirector.integrations.model_adapters import FastH3VideoEdit, VllmOmniVideo, adapter_for, capabilities_of
from opendirector.integrations.providers import GenerationProviders
from opendirector.integrations.vllm_omni import capability_parameters
from test_tool_tasks import png

pytestmark = pytest.mark.cpu


# Fasth3 inputs

def source(kind, name, **extra):
    return {'id': str(uuid4()), 'name': name, 'kind': kind, 'type': kind + '/mp4', **extra}


def test_native_tags_bind_exact_chip_positions_and_share_ordinals_on_repeat():
    video = source('video', '原视频.mp4', hasAudio=True)
    first, second = source('image', '角色A.png'), source('image', '角色B.png')
    sound = source('audio', '参考音频.wav')
    refs = [(video, 'video'), (first, 'image'), (sound, 'audio'), (second, 'image')]
    def ref(asset):
        return {'type': 'reference', 'assetId': asset['id'], 'name': asset['name']}
    content = [{'type': 'text', 'text': '将'}, ref(video), {'type': 'text', 'text': '的人物换成'},
               ref(second), ref(first), {'type': 'text', 'text': '；音色参考'}, ref(sound), ref(second)]
    task = {'promptContent': content, 'prompt': 'not authoritative'}
    before = json.dumps(content, ensure_ascii=False)
    assert native_prompt(task, refs) == '将<Video 1>的人物换成<Picture 2><Picture 1>；音色参考<Audio 2><Picture 2>'
    assert json.dumps(content, ensure_ascii=False) == before


def test_wide_and_tall_reference_sheets_are_letterboxed_on_the_wire():
    import asyncio
    from email.parser import BytesParser
    from email.policy import default
    from io import BytesIO

    import httpx
    from opendirector.integrations.providers import GenerationProviders
    from PIL import Image, ImageChops

    metadata = [source('image', name, width=width, height=height, type='image/png', fingerprint='fixture')
                for name, width, height in (('wide.png', 900, 300), ('tall.png', 300, 900))]
    images, inputs = {}, {}
    for meta in metadata:
        original = Image.new('RGBA', (meta['width'], meta['height']), (170, 160, 155, 255))
        original.putpixel((0, 0), (3, 30, 11, 255))
        original.putpixel((meta['width'] - 1, meta['height'] - 1), (255, 0, 50, 255))
        images[meta['name']] = original
        with BytesIO() as data:
            original.save(data, format='PNG')
            inputs[meta['id']] = (data.getvalue(), meta)
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1',
              'modelId': 'FastH3-Omni', 'videoAdapter': 'fasth3', 'apiKey': '', 'authMode': 'none'}
    video = source('video', 'source.mp4', durationMs=4000, fingerprint='fixture')
    inputs[video['id']] = (b'video', video)
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': '<Video 1> with <Picture 1> and <Picture 2>',
            'referenceIds': list(inputs), 'videoMode': 'reference', 'parameters': {'duration': 4}}

    def handle(request):
        if request.method == 'POST':
            envelope = ('Content-Type: ' + request.headers['content-type'] + '\r\n\r\n').encode()
            message = BytesParser(policy=default).parsebytes(envelope + request.content)
            uploads = [part for part in message.iter_parts() if part.get_content_maintype() == 'image']
            assert [part.get_filename() for part in uploads] == list(images)
            for part, expected in zip(uploads, ((900, 360), (360, 900)), strict=True):
                assert part.get_content_type() == 'image/png'
                original = images[part.get_filename()]
                with Image.open(BytesIO(part.get_payload(decode=True))) as padded:
                    assert padded.size == expected
                    dx = (padded.width - original.width) // 2
                    dy = (padded.height - original.height) // 2
                    interior = padded.crop((dx, dy, dx + original.width, dy + original.height))
                    assert ImageChops.difference(interior, original).convert('RGB').getbbox() is None
            return httpx.Response(200, json={'id': 'padded-reference-job'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})

    async def submitted(value):
        assert value == 'padded-reference-job'

    provider = GenerationProviders(SimpleNamespace(asset=lambda owner, key: inputs[key]), httpx.MockTransport(handle), poll_interval=0)
    assert asyncio.run(provider.generate(config, task, submitted)) == ('mp4', b'generated')


def test_video_edit_duration_is_not_silently_five_seconds():
    for text, duration, seconds, frames in [
        ('替换视频人物，保持镜头不变', 15000, '15', 362),
        ('替换视频人物', 3000, '4', 107),
        ('替换视频人物，输出 5 秒', 15000, '5', 124),
        ('Replace the person; generate a 6-second clip', 15000, '6', 158),
        ('参考这个视频制作全新短片', 15000, '5', 124),
    ]:
        video = source('video', '原片.mp4', durationMs=duration, width=480, height=832)
        node = {'referenceIds': [video['id']], 'prompt': text}
        params = video_parameters(node, {video['id']: video})
        assert params['seconds'] == seconds and params['num_frames'] == frames
        assert params['size'] == '480x832'
        assert 'videoEdit' not in params


def test_explicit_audio_edit_is_not_overwritten_and_invalid_duration_is_rejected():
    video = source('video', '原片.mp4', durationMs=15000)
    node = {'referenceIds': [video['id']], 'prompt': '替换人物并更换背景音乐'}
    assert 'videoEdit' not in video_parameters(node, {video['id']: video})
    with pytest.raises(ProjectError, match='4—15 秒'):
        video_parameters({**node, 'prompt': '替换人物，输出 20 秒'}, {video['id']: video})


def test_panel_duration_overrides_default_and_conflicting_prompt():
    for seconds, frames in [(4, 107), (7, 175), (10, 243), (15, 362)]:
        for prompt in ('按参考图生成人物动作', '输出 5 秒的人物动作'):
            parameters = video_parameters({'referenceIds': [], 'prompt': prompt}, {}, duration_seconds=seconds)
            assert parameters['duration'] == seconds
            assert parameters['seconds'] == str(seconds)
            assert parameters['num_frames'] == frames


def test_panel_duration_overrides_source_edit_length_without_postprocessing():
    video = source('video', '原片.mp4', durationMs=5000, width=480, height=832)
    node = {'referenceIds': [video['id']], 'prompt': '替换视频中的人物'}
    parameters = video_parameters(node, {video['id']: video}, duration_seconds=7)
    assert parameters['duration'] == 7 and parameters['seconds'] == '7'
    assert 'videoEdit' not in parameters


def test_panel_duration_outside_supported_range_is_rejected():
    for seconds in [3, 16, float('nan'), float('inf')]:
        with pytest.raises(ProjectError, match='4—15 秒'):
            video_parameters({'referenceIds': [], 'prompt': '人物动作'}, {}, duration_seconds=seconds)


def test_native_prompt_and_full_duration_reach_actual_video_multipart(tmp_path_factory):
    for first_failure, expected_posts in [(None, 1), ('ConnectTimeout', 2),
                                                                  ('ReadError', 1), ('ReadTimeout', 1), ('WriteTimeout', 1)]:
        tmp_path = tmp_path_factory.mktemp('case')
        check_native_prompt_and_full_duration_reach_actual_video_multipart(tmp_path, first_failure, expected_posts)


def check_native_prompt_and_full_duration_reach_actual_video_multipart(tmp_path, first_failure, expected_posts):
    import asyncio
    from email.parser import BytesParser
    from email.policy import default

    import httpx
    from opendirector.domain.generation import GenerationError
    from opendirector.integrations.providers import GenerationProviders
    from opendirector.media import character_workshop as media
    path = tmp_path/'original.mp4'
    media.ffmpeg('-f','lavfi','-i','color=red:size=64x64:rate=24','-f','lavfi','-i','sine=frequency=440',
                 '-t',15,'-c:v','libx264','-c:a','aac',path)
    video = source('video', 'original.mp4', fingerprint='fixture', durationMs=15000, hasAudio=True)
    picture = source('image', 'person.png', fingerprint='fixture', width=256, height=256)
    picture['type'] = 'image/png'
    assets = {video['id']: (path.read_bytes(), video), picture['id']: (png((256, 256)), picture)}
    store = SimpleNamespace(asset=lambda owner, key: assets[key])
    content = [{'type': 'text', 'text': '替换'}, {'type': 'reference', 'assetId': video['id'], 'name': video['name']},
               {'type': 'text', 'text': '的人物为'}, {'type': 'reference', 'assetId': picture['id'], 'name': picture['name']}]
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': '替换原视频人物', 'promptContent': content,
            'referenceIds': list(assets), 'videoMode': 'reference'}
    task['parameters'] = video_parameters(task, {key: pair[1] for key, pair in assets.items()})
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1',
              'modelId': 'FastH3-Omni', 'apiKey': '', 'authMode': 'none'}
    posts, accepted, downloads = [], [], []
    def handle(request):
        if request.method == 'POST':
            message = BytesParser(policy=default).parsebytes(('Content-Type: ' + request.headers['content-type'] + '\r\n\r\n').encode() + request.content)
            fields = {part.get_param('name', header='content-disposition'): part.get_payload(decode=True)
                      for part in message.iter_parts() if part.get_filename() is None}
            assert fields['prompt'].decode() == '替换<Video 1>的人物为<Picture 1>'
            assert fields['num_frames'] == b'362'
            assert fields['fps'] == b'24' and 'seconds' not in fields
            assert 'duration' not in json.loads(fields['extra_params'])
            assert request.content.count(b'name="input_references"') == 2
            video_part = next(part for part in message.iter_parts() if part.get_content_type() == 'video/mp4')
            assert video_part.get_payload(decode=True) == path.read_bytes()
            posts.append(fields)
            if len(posts) == 1 and first_failure:
                raise getattr(httpx, first_failure)('simulated transport failure', request=request)
            return httpx.Response(200, json={'id': 'verified-wire'})
        if request.url.path.endswith('/content'):
            downloads.append(request.url.path)
            if len(downloads) == 1:
                raise httpx.RemoteProtocolError('simulated truncated response', request=request)
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})
    async def submitted(value):
        accepted.append(value)
    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0, retry_delays=(0,))
    if first_failure in {'ReadError', 'ReadTimeout', 'WriteTimeout'}:
        with pytest.raises(GenerationError) as raised:
            asyncio.run(provider.generate(config, task, submitted))
        assert raised.value.details.category == 'submission_unknown'
        assert not accepted and not downloads
    else:
        assert asyncio.run(provider.generate(config, task, submitted)) == ('mp4', b'generated')
        assert accepted == ['verified-wire']
        assert downloads == ['/v1/videos/verified-wire/content'] * 2
    assert len(posts) == expected_posts
    assert all(fields == posts[0] for fields in posts)


def test_dual_h3_frame_slots_bind_actual_multipart():
    for slots, indices in [
        (('first_frame',), [0]),
        (('last_frame',), [-1]),
        (('last_frame', 'first_frame'), [0, -1]),
    ]:
        check_dual_h3_frame_slots_bind_actual_multipart(slots, indices)


def check_dual_h3_frame_slots_bind_actual_multipart(slots, indices):
    import asyncio
    from email.parser import BytesParser
    from email.policy import default

    import httpx
    from opendirector.integrations.providers import GenerationProviders

    images = {role: source('image', role + '.png', fingerprint='fixture') for role in slots}
    data = {image['id']: (b'\x89PNG\r\n\x1a\n' + role.encode(), image) for role, image in images.items()}
    store = SimpleNamespace(asset=lambda owner, key: data[key])
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': 'Animate the transition',
            'referenceIds': list(data), 'videoMode': 'first_frame', 'parameters': {'duration': 4},
            'referenceRoles': [{'assetId': image['id'], 'role': role} for role, image in images.items()]}
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1',
              'modelId': 'FastH3-Omni-INT8', 'videoAdapter': 'fasth3_dual', 'apiKey': '', 'authMode': 'none'}

    def handle(request):
        if request.method == 'POST':
            prefix = 'Content-Type: ' + request.headers['content-type'] + '\r\n\r\n'
            message = BytesParser(policy=default).parsebytes(prefix.encode() + request.content)
            fields, uploads = {}, []
            for part in message.iter_parts():
                field = part.get_param('name', header='content-disposition')
                payload = part.get_payload(decode=True)
                if part.get_filename():
                    assert field == 'input_references'
                    uploads.append((part.get_filename(), payload.split(b'\n')[-1].decode()))
                else:
                    fields[field] = payload
            # The uploaded filename states the slot, so it must agree with the
            # frame index recorded in extra_params, including a lone tail anchor.
            assert uploads == [(role + '.png', role) for role in ('first_frame', 'last_frame') if role in slots]
            assert fields['prompt'] == b'Animate the transition'
            assert fields['num_inference_steps'] == b'20'
            extra = json.loads(fields['extra_params'])
            assert (extra['task'], extra['frame_indices'], extra['sampler']) == ('fl2va', indices, 'res_multistep')
            return httpx.Response(200, json={'id': 'verified-frame-job'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})

    async def submitted(value):
        assert value == 'verified-frame-job'

    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0)
    assert asyncio.run(provider.generate(config, task, submitted)) == ('mp4', b'generated')


def test_dual_h3_same_asset_fills_both_frame_slots():
    import asyncio
    from email.parser import BytesParser
    from email.policy import default

    import httpx
    from opendirector.integrations.providers import GenerationProviders

    asset_id = str(uuid4())
    image = source('image', 'anchor.png', fingerprint='fixture')
    image['id'] = asset_id
    store = SimpleNamespace(asset=lambda owner, key: (b'\x89PNG\r\n\x1a\n', image))
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': 'Loop the still',
            'referenceIds': [asset_id], 'videoMode': 'first_frame', 'parameters': {'duration': 4},
            'referenceRoles': [{'assetId': asset_id, 'role': 'first_frame'},
                               {'assetId': asset_id, 'role': 'last_frame'}]}
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1',
              'modelId': 'FastH3-Omni-INT8', 'videoAdapter': 'fasth3_dual', 'apiKey': '', 'authMode': 'none'}

    def handle(request):
        if request.method == 'POST':
            prefix = 'Content-Type: ' + request.headers['content-type'] + '\r\n\r\n'
            message = BytesParser(policy=default).parsebytes(prefix.encode() + request.content)
            fields, uploads = {}, []
            for part in message.iter_parts():
                if part.get_filename():
                    assert part.get_param('name', header='content-disposition') == 'input_references'
                    uploads.append(part.get_filename())
                else:
                    fields[part.get_param('name', header='content-disposition')] = part.get_payload(decode=True)
            # One asset may fill both slots; both roles still reach the wire.
            assert uploads == ['first_frame.png', 'last_frame.png']
            extra = json.loads(fields['extra_params'])
            assert (extra['task'], extra['frame_indices'], extra['sampler']) == ('fl2va', [0, -1], 'res_multistep')
            return httpx.Response(200, json={'id': 'verified-same-asset-job'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})

    async def submitted(value):
        assert value == 'verified-same-asset-job'

    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0)
    assert asyncio.run(provider.generate(config, task, submitted)) == ('mp4', b'generated')


def dual_model():
    config = {'kind': 'video', 'url': 'http://model.test/v1', 'modelId': 'FastH3-Omni-INT8',
              'connectionType': 'self_hosted', 'protocol': 'vllm_omni', 'authMode': 'none',
              'videoAdapter': 'fasth3_dual'}
    return ModelConfigPublic(id=uuid4(), inputRules=input_rules(config), **config)


def dual_spec(model, mode='first_frame'):
    return VideoGenerationSpec(id=uuid4(), projectId=uuid4(), kind='video', purpose='generation',
        modelConfigId=model.id, prompt='Animate the transition',
        parameters=VideoParameters(videoMode=mode, durationSeconds=4))


def frame_reference(role, kind='image', duration=None):
    return ResolvedReference(referenceId=uuid4(), role=role,
        asset=AssetRef(assetId=uuid4(), revision=1, fingerprint='sha256:' + '0' * 64, kind=kind),
        metadata=MediaMetadata(mimeType='image/png', size=10, width=32, height=24, durationSeconds=duration))


def test_dual_h3_requires_both_anchors_at_submission():
    check_dual_h3_requires_both_anchors_at_submission()
    check_dual_h3_rejects_auxiliary_media_at_submission()


def check_dual_h3_requires_both_anchors_at_submission():
    model = dual_model()
    spec = dual_spec(model)
    anchors = (frame_reference('first_frame'), frame_reference('last_frame'))
    validate_generation(spec, model, anchors, submitting=True)
    for references in ((), (frame_reference('first_frame'),), (frame_reference('last_frame'),)):
        with pytest.raises(ValueError, match='首帧和尾帧'):
            validate_generation(spec, model, references, submitting=True)
    # Editing a draft still allows the mode before both anchors exist.
    validate_generation(spec, model, (), submitting=False)


def check_dual_h3_rejects_auxiliary_media_at_submission():
    model = dual_model()
    spec = dual_spec(model)
    references = (frame_reference('first_frame'), frame_reference('last_frame'),
                  frame_reference('reference', kind='audio'))
    with pytest.raises(ValueError, match='不接受音频或视频参考'):
        validate_generation(spec, model, references, submitting=True)
    # Reference mode keeps its existing omnimodal semantics.
    validate_generation(dual_spec(model, 'reference'), model,
                        (frame_reference('reference'), frame_reference('reference', kind='audio', duration=3)),
                        submitting=True)


def test_structure_control_follows_the_control_video():
    check_structure_control_follows_the_control_video()
    check_structure_control_reaches_the_multipart_as_control_reference()


def check_structure_control_follows_the_control_video():
    from opendirector.integrations.fasth3 import control_parameters
    control = source('video', '人物深度.mp4', durationMs=25541, width=1080, height=1920)
    node = {'referenceIds': [control['id']], 'videoMode': 'control'}
    params = control_parameters(node, {control['id']: control})
    # The hand-tuned Dunhuang request: 600 frames on the portrait 768P bucket, depth control.
    assert (params['num_frames'], params['size'], params['control_type']) == (600, '768x1344', 'depth')
    assert params['duration'] == 25.0 and params['num_inference_steps'] == 8
    assert control_parameters(node, {control['id']: control}, resolution='480P')['size'] == '480x832'
    wide = source('video', 'wide.mp4', durationMs=10000, width=1920, height=1080)
    params = control_parameters({'referenceIds': [wide['id']]}, {wide['id']: wide})
    assert (params['num_frames'], params['size']) == (226, '1344x768')


def check_structure_control_reaches_the_multipart_as_control_reference():
    import asyncio
    from email.parser import BytesParser
    from email.policy import default

    import httpx
    from opendirector.integrations.fasth3 import control_parameters
    from opendirector.integrations.providers import GenerationProviders
    control = source('video', 'depth.mp4', fingerprint='fixture', durationMs=25000, width=1080, height=1920)
    picture = source('image', 'costume.png', fingerprint='fixture')
    picture['type'] = 'image/png'
    assets = {control['id']: (b'control-bytes', control), picture['id']: (png((256, 256)), picture)}
    store = SimpleNamespace(asset=lambda owner, key: assets[key])
    content = [{'type': 'text', 'text': 'A dancer wearing '}, {'type': 'reference', 'assetId': picture['id'], 'name': picture['name']}]
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': 'A dancer', 'promptContent': content,
            'referenceIds': list(assets), 'videoMode': 'control'}
    task['parameters'] = control_parameters(task, {key: pair[1] for key, pair in assets.items()})
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1',
              'modelId': 'FastH3-Omni', 'apiKey': '', 'authMode': 'none'}
    seen = {}
    def handle(request):
        if request.method == 'POST':
            message = BytesParser(policy=default).parsebytes(('Content-Type: ' + request.headers['content-type'] + '\r\n\r\n').encode() + request.content)
            for part in message.iter_parts():
                name = part.get_param('name', header='content-disposition')
                seen.setdefault(name, []).append(part.get_payload(decode=True))
            return httpx.Response(200, json={'id': 'control-wire'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})
    async def submitted(value):
        assert value == 'control-wire'
    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0)
    assert asyncio.run(provider.generate(config, task, submitted)) == ('mp4', b'generated')
    assert seen['control_reference'] == [b'control-bytes'] and len(seen['input_references']) == 1
    assert seen['control_type'] == [b'depth'] and seen['num_frames'] == [b'600'] and seen['size'] == [b'768x1344']
    extra = json.loads(seen['extra_params'][0])
    assert extra['task'] == 'ref2va' and extra['depth'] == {'control_context_scale': 1.0}
    assert extra['long_video'] is True and extra['long_video_mode'] == 'full'
    # The control clip is not a <Video N> reference; the picture keeps its ordinal.
    assert seen['prompt'][0].decode() == 'A dancer wearing <Picture 1>'


def control_model():
    config = {'kind': 'video', 'url': 'http://model.test/v1', 'modelId': 'FastH3-Omni',
              'connectionType': 'self_hosted', 'protocol': 'vllm_omni', 'authMode': 'none', 'videoAdapter': 'fasth3'}
    return ModelConfigPublic(id=uuid4(), inputRules=input_rules(config), **config)


def test_structure_control_needs_one_control_video_of_4_to_30_seconds():
    model = control_model()
    spec = dual_spec(model, 'control')
    def video(role, seconds):
        return ResolvedReference(referenceId=uuid4(), role=role,
            asset=AssetRef(assetId=uuid4(), revision=1, fingerprint='sha256:' + '0' * 64, kind='video'),
            metadata=MediaMetadata(mimeType='video/mp4', size=10, width=32, height=24, durationSeconds=seconds))
    image = frame_reference('reference')
    # 25 s exceeds the 15 s reference-clip budget, but a control video is the output's own timeline.
    validate_generation(spec, model, (video('control', 25), image), submitting=True)
    for references, message in [((image,), '控制视频'), ((video('control', 31), image), '4–30'),
                                ((video('control', 10), video('control', 10)), '控制视频'),
                                ((video('control', 10), frame_reference('reference', kind='audio', duration=3)), '音频')]:
        with pytest.raises(ValueError, match=message):
            validate_generation(spec, model, references, submitting=True)
    with pytest.raises(ValueError, match='结构控制模式'):
        validate_generation(dual_spec(model, 'reference'), model, (video('control', 10),), submitting=True)


# Fasth3 continuation

CONFIG = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1', 'modelId': 'Pika-H3',
          'videoAdapter': 'fasth3', 'apiKey': '', 'authMode': 'none'}


def test_every_fasth3_shaped_model_offers_continuation():
    for adapter in ['fasth3', 'fasth3_dual']:
        assert 'continuation' in input_rules({**CONFIG, 'videoAdapter': adapter})['videoModes']


def test_fields_name_the_source_job_and_keep_its_canvas():
    fields, extra = generation_fields({'duration': 5, 'size': '832x480'}, continue_from='video_gen_1', continue_size=(768, 1344))
    assert extra['continue_from'] == 'video_gen_1' and extra['task'] == 'ref2va'
    assert fields['size'] == '768x1344' and fields['num_inference_steps'] == 8
    assert 'continue_from' not in generation_fields({'duration': 5})[1]


def test_the_capability_check_sees_the_size_the_continuation_sends():
    from opendirector.integrations.generation_capability_parameters import generation_capability_parameters
    config = {'kind': 'video', 'protocol': 'vllm_omni', 'url': 'http://localhost:18091/v1', 'modelId': 'Pika-H3', 'videoAdapter': 'fasth3'}
    parameters = {'duration': 5, 'size': '832x480'}
    checked = generation_capability_parameters(config, 'video', parameters, video_mode='continuation', continue_size=(768, 1344))
    sent, _ = generation_fields(parameters, continue_from='video_gen_1', continue_size=(768, 1344))
    assert checked['size'] == sent['size'] == '768x1344'


def fixture(source_job, **source_meta):
    video = {'id': str(uuid4()), 'name': 'part1.mp4', 'kind': 'video', 'type': 'video/mp4', 'fingerprint': 'fixture',
             'durationMs': 5167, 'width': 768, 'height': 1344, 'generationTaskId': 'task-1', **source_meta}
    picture = {'id': str(uuid4()), 'name': 'costume.png', 'kind': 'image', 'type': 'image/png', 'fingerprint': 'fixture'}
    assets = {video['id']: (b'source-video-bytes', video), picture['id']: (b'\x89PNG\r\n\x1a\nfixture', picture)}
    store = SimpleNamespace(asset=lambda owner, key: assets[key], generation_task=lambda owner, key: source_job)
    task = {'kind': 'video', 'projectId': 'owner', 'prompt': '她缓缓落地', 'referenceIds': list(assets), 'videoMode': 'continuation'}
    task['parameters'] = video_parameters(task, {key: pair[1] for key, pair in assets.items()}, duration_seconds=5)
    return store, task


def run(store, task, handle):
    async def submitted(value):
        assert value == 'video_gen_2'
    provider = GenerationProviders(store, httpx.MockTransport(handle), poll_interval=0)
    return asyncio.run(provider.generate(CONFIG, task, submitted))


SOURCE_JOB = {'kind': 'video', 'status': 'succeeded', 'externalTaskId': 'video_gen_1', 'baseURL': CONFIG['url'], 'model': CONFIG['modelId']}


def test_the_wire_carries_the_job_id_and_not_the_source_video():
    store, task = fixture(SOURCE_JOB)
    seen = {}

    def handle(request):
        if request.method == 'POST':
            prefix = 'Content-Type: ' + request.headers['content-type'] + '\r\n\r\n'
            message = BytesParser(policy=default).parsebytes(prefix.encode() + request.content)
            for part in message.iter_parts():
                seen.setdefault(part.get_param('name', header='content-disposition'), []).append(part.get_payload(decode=True))
            return httpx.Response(200, json={'id': 'video_gen_2'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'generated')
        return httpx.Response(200, json={'status': 'completed'})

    assert run(store, task, handle) == ('mp4', b'generated')
    extra = json.loads(seen['extra_params'][0])
    assert extra['continue_from'] == 'video_gen_1' and extra['task'] == 'ref2va'
    assert seen['size'] == [b'768x1344'] and seen['num_inference_steps'] == [b'8']
    assert len(seen['input_references']) == 1 and b'source-video-bytes' not in b''.join(seen['input_references'])


def test_an_uploaded_or_foreign_clip_cannot_be_continued():
    for job in ({**SOURCE_JOB, 'model': 'another-model'}, {**SOURCE_JOB, 'status': 'failed'}):
        store, task = fixture(job)
        with pytest.raises(ProjectError, match='不能接续'):
            run(store, task, lambda request: pytest.fail('nothing may be sent'))
    store, task = fixture(SOURCE_JOB, generationTaskId=None)
    with pytest.raises(ProjectError, match='不能接续'):
        run(store, task, lambda request: pytest.fail('nothing may be sent'))


def test_a_clip_the_service_no_longer_holds_is_explained():
    for answer in [
        httpx.Response(400, json={'error': {'message': 'continue_from job video_gen_1 has no cached latents'}}),
        None,
    ]:
        check_a_clip_the_service_no_longer_holds_is_explained(answer)


def check_a_clip_the_service_no_longer_holds_is_explained(answer):
    store, task = fixture(SOURCE_JOB)

    def handle(request):
        if request.method == 'POST':
            return answer or httpx.Response(200, json={'id': 'video_gen_2'})
        return httpx.Response(200, json={'status': 'failed', 'error': {'message': 'continue_from: cached latents were evicted'}})

    with pytest.raises(GenerationError, match='接续缓存'):
        run(store, task, handle)


# Fasth3 video edit

def test_fasth3_shaped_models_provide_local_redraw_only():
    for adapter in ['fasth3', 'fasth3_dual']:
        config = {**CONFIG, 'videoAdapter': adapter}
        assert isinstance(adapter_for(config), FastH3VideoEdit)
        assert capabilities_of(config) == {'video.edit'}
        assert capabilities_of({**CONFIG, 'videoAdapter': 'minimax_h3'}) == VllmOmniVideo.capabilities


def test_edit_admission_declares_the_reference_picture_the_request_uploads():
    from opendirector.application.providers.model_availability import tool_request
    from opendirector.domain.providers.omni_capabilities import RequestConstraints
    from opendirector.domain.providers.request_constraints import constraint_failure
    edit = tool_request(CONFIG, 'video.edit', actual=True)
    assert {'image', 'reference_image', 'source_video', 'video_noise_mask', 'audio_noise_mask'} <= edit.inputs
    assert 'reference_image' in edit.required_roles and dict(edit.input_counts)['reference_image'] == 1
    native = tool_request({**CONFIG, 'videoAdapter': 'minimax_h3'}, 'video.edit', actual=True)
    assert 'image' not in native.inputs and 'reference_image' not in native.required_roles
    refusing = RequestConstraints.model_validate({'inputs': {'reference_image': {'support': 'unsupported'}}})
    assert constraint_failure(refusing, dict(edit.input_counts), {}) == ('input_unsupported', {'input': 'reference_image'})
    assert constraint_failure(refusing, dict(native.input_counts), {}) is None


def recorded(monkeypatch, adapter):
    calls, reported = [], []

    async def job(config, fields, files, submitted):
        calls.append((fields, files))
        if submitted:
            await submitted(f'job-{len(calls)}')
        return MediaResult(f'draft-{len(calls)}'.encode(), 'mp4')

    async def remote_job(run):
        ids = []
        reported.append(ids)

        async def submitted(external_id):
            ids.append(external_id)
        return await run(submitted)

    monkeypatch.setattr(adapter, '_job', job)
    monkeypatch.setattr(adapter, '_conformed', lambda source, *_: source)
    monkeypatch.setattr(adapter, '_source_still', lambda source, mask: b'source-still-of-' + source)
    monkeypatch.setattr(adapter, '_last_edited_frame', lambda clip, end: b'last-frame-before-%r-of-' % end + clip)
    return calls, reported, remote_job


def test_edit_request_is_ref2va_on_the_fixed_schedule_with_a_source_frame_as_reference():
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_edit_request_is_ref2va_on_the_fixed_schedule_with_a_source_frame_as_reference(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_a_boxed_redraw_runs_again_with_its_own_last_edited_frame_as_reference(monkeypatch)
    with pytest.MonkeyPatch.context() as monkeypatch:
        check_a_boxed_redraw_that_stops_early_takes_the_last_frame_it_covers(monkeypatch)


def check_edit_request_is_ref2va_on_the_fixed_schedule_with_a_source_frame_as_reference(monkeypatch):
    adapter = FastH3VideoEdit()
    calls, _, remote_job = recorded(monkeypatch, adapter)
    checked = capability_parameters(*adapter.edit_parameters(5, 768, 1344))
    asyncio.run(adapter.edit_video(CONFIG, VideoEditRequest(prompt='把背景换成月夜', source=b'video', seconds=5, width=768, height=1344,
                                                         picture=EditMask(1.0, region=((0.0, 1.0),)), avoid='凳子'), remote_job=remote_job))
    fields, files = calls[0]
    extra = json.loads(fields['extra_params'])
    assert extra == {'task': 'ref2va', 'audio_flow_shift': 3}
    assert (fields['num_inference_steps'], fields['guidance_scale'], fields['num_frames'], fields['size']) == ('8', '1', '124', '768x1344')
    sent = {key: value for key, value in fields.items() if key not in {'model', 'prompt', 'extra_params'}} | extra
    assert {key: str(value) for key, value in checked.items() if key not in {'width', 'height'}} == {key: str(value) for key, value in sent.items()}
    assert fields['prompt'] == '<Picture 1> 把背景换成月夜' and 'negative_prompt' not in fields
    assert [name for name, _ in files] == ['input_references', 'source_video', 'video_noise_mask', 'audio_noise_mask']
    assert files[0][1][1] == b'source-still-of-video'
    assert json.loads(files[2][1][1]) == [[0.0, 1.0]] and json.loads(files[3][1][1]) == 0.0


def check_a_boxed_redraw_runs_again_with_its_own_last_edited_frame_as_reference(monkeypatch):
    adapter = FastH3VideoEdit()
    calls, reported, remote_job = recorded(monkeypatch, adapter)
    result = asyncio.run(adapter.edit_video(CONFIG, VideoEditRequest(prompt='moon', source=b'video', seconds=5, width=768, height=1344,
                                                                    picture=EditMask(1.0, region=((1.0, 0.0),))), remote_job=remote_job))
    assert [files[0][1][1] for _, files in calls] == [b'source-still-of-video', b'last-frame-before-None-of-draft-1']
    assert calls[0][0] == calls[1][0] and calls[0][1][1:] == calls[1][1][1:]
    assert result.data == b'draft-2'
    assert reported == [['job-1'], ['job-2']]


def check_a_boxed_redraw_that_stops_early_takes_the_last_frame_it_covers(monkeypatch):
    adapter = FastH3VideoEdit()
    calls, _, remote_job = recorded(monkeypatch, adapter)
    asyncio.run(adapter.edit_video(CONFIG, VideoEditRequest(prompt='moon', source=b'video', seconds=5, width=768, height=1344,
                                                           picture=EditMask(1.0, region=((1.0, 0.0),), start=1.0, end=3.0)), remote_job=remote_job))
    assert calls[1][1][0][1][1] == b'last-frame-before-3.0-of-draft-1'


def test_a_whole_frame_redraw_runs_once():
    for mask in [EditMask(1.0, None, 1.0, 3.0), EditMask(1.0, None, 0.0, 2.5), EditMask(1.0, None), None]:
        with pytest.MonkeyPatch.context() as monkeypatch:
            adapter = FastH3VideoEdit()
            calls, _, remote_job = recorded(monkeypatch, adapter)
            result = asyncio.run(adapter.edit_video(CONFIG, VideoEditRequest(prompt='green dress', source=b'video', seconds=5, width=768, height=1344,
                                                                            picture=mask, sound=EditMask(1.0)), remote_job=remote_job))
            assert len(calls) == 1 and result.data == b'draft-1'
            assert calls[0][1][0][1][1] == b'source-still-of-video'


@pytest.fixture(scope='module')
def two_tone(tmp_path_factory):
    import shutil
    import subprocess
    if not shutil.which('ffmpeg'):
        pytest.skip('FFmpeg is required to build the clip')
    clip = tmp_path_factory.mktemp('edit') / 'clip.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=24:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=64x48:r=24:d=1',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-filter_complex', '[0:v][1:v]concat=n=2:v=1:a=0[v]',
                    '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(clip)], check=True)
    return clip.read_bytes()


def colour(still):
    from io import BytesIO

    from PIL import Image
    red, _, blue = Image.open(BytesIO(still)).convert('RGB').getpixel((32, 24))
    return 'red' if red > 200 and blue < 60 else 'blue' if blue > 200 and red < 60 else (red, blue)


def test_the_source_still_is_a_frame_the_edit_keeps(two_tone):
    for mask, expected in [
        (None, 'red'),
        (EditMask(1.0, ((1.0, 0.0),)), 'red'),
        (EditMask(1.0, None, 1.0, 1.5), 'red'),
        (EditMask(1.0, None, 0.0, 1.0), 'blue'),
        (EditMask(1.0, None, None, 0.5), 'red'),
        (EditMask(1.0, None, 0.0, 2.0), 'red'),
        (EditMask(1.0, None, 0.0, 2.9), 'red'),
        (EditMask(1.0, None, 0.0, 47 / 24), 'blue'),
    ]:
        assert colour(FastH3VideoEdit._source_still(two_tone, mask)) == expected


def test_the_final_picture_is_found_when_the_sound_runs_longer(tmp_path):
    import shutil
    import subprocess

    from opendirector.media import processing as media
    if not shutil.which('ffmpeg'):
        pytest.skip('FFmpeg is required to build the clip')
    clip = tmp_path / 'clip.mp4'
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=64x48:r=24:d=1', '-f', 'lavfi', '-i', 'color=c=blue:s=64x48:r=24',
                    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', '-filter_complex', '[1:v]trim=end_frame=23[b];[0:v][b]concat=n=2:v=1:a=0[v]',
                    '-map', '[v]', '-map', '2:a', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', str(clip)], check=True)
    assert media.video_info(clip)['duration'] == pytest.approx(3, abs=0.1)
    assert media.last_frame_time(clip) == pytest.approx(46 / 24)
    from io import BytesIO

    from PIL import Image
    red, green, blue = Image.open(BytesIO(FastH3VideoEdit._last_edited_frame(clip.read_bytes(), None))).convert('RGB').getpixel((32, 24))
    assert blue > 200 and red < 60
    red, green, blue = Image.open(BytesIO(FastH3VideoEdit._last_edited_frame(clip.read_bytes(), 0.5))).convert('RGB').getpixel((32, 24))
    assert red > 200 and blue < 60


def test_vllm_omni_video_poll_retries_transient_500_without_resubmitting():
    from opendirector.domain.generation import GenerationError
    from opendirector.domain.providers.capabilities import VideoRequest

    calls, accepted = [], []
    def handle(request):
        calls.append((request.method, request.url.path))
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 'remote-adapter-1', 'status': 'queued'})
        if request.url.path.endswith('/content'):
            return httpx.Response(200, content=b'mp4-bytes')
        polls = [p for m, p in calls if m == 'GET' and p == '/v1/videos/remote-adapter-1']
        if len(polls) == 1:
            return httpx.Response(500, json={'error': {'message': 'temporary outage'}})
        if len(polls) == 2:
            raise httpx.ReadTimeout('poll timeout', request=request)
        return httpx.Response(200, json={'id': 'remote-adapter-1', 'object': 'video', 'status': 'completed'})

    adapter = VllmOmniVideo(httpx.MockTransport(handle), poll_interval=0, retry_delays=(0, 0))
    async def on_submitted(external_id):
        accepted.append(external_id)
    result = asyncio.run(adapter.video(CONFIG, VideoRequest(prompt='test', seconds=5), submitted=on_submitted))
    assert result.data == b'mp4-bytes' and result.suffix == 'mp4'
    assert accepted == ['remote-adapter-1']
    assert sum(method == 'POST' for method, _ in calls) == 1
    assert sum(method == 'GET' and path == '/v1/videos/remote-adapter-1' for method, path in calls) == 3

    terminal_calls = []
    def terminal(request):
        terminal_calls.append(request.method)
        if request.method == 'POST':
            return httpx.Response(200, json={'id': 'remote-adapter-2', 'status': 'queued'})
        return httpx.Response(500, json={'id': 'remote-adapter-2', 'object': 'video', 'status': 'failed',
            'error': {'code': 500, 'message': 'fatal'}})
    terminal_adapter = VllmOmniVideo(httpx.MockTransport(terminal), poll_interval=0, retry_delays=(0, 0))
    with pytest.raises(GenerationError) as caught:
        asyncio.run(terminal_adapter.video(CONFIG, VideoRequest(prompt='test', seconds=5)))
    assert caught.value.details.providerStatus == 'failed'
    assert terminal_calls == ['POST', 'GET']
