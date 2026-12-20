from test_creation_canvas_service import make_project_case
import importlib.util
import shutil
import subprocess
import time
import wave
from io import BytesIO
from itertools import combinations
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import Mock
from uuid import uuid4

import pytest
from fastapi.testclient import TestClient
from opendirector.agent.context import RunContext
from opendirector.agent.gateway import ToolGateway
from opendirector.agent.tools import AgentTools
from opendirector.application.creation.creation_canvas import DOWNSTREAM, asset_ref, resolved_inputs
from opendirector.application.creation.creation_workflow_assembly import CreationWorkflowAssembly
from opendirector.application.library.creation_assets import CreationAssets
from opendirector.domain.creation.canvas import GroupCanvasItem, TextCanvasItem
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.creation.generation import InputSnapshot, Job, ResultVersion, VideoGenerationSpec
from opendirector.domain.creation.project import Project, ProjectSnapshot
from opendirector.domain.creation.run_layout import layout_storyboard
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure import creation_projects, local_projects
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from opendirector.media.workflow_assembly import assemble_clips, prepare_clip
from opendirector_api.main import create_app
from PIL import Image
from pydantic import TypeAdapter
from test_creation_canvas_service import media, project, send, ver
from test_creation_contracts import asset, model, model_snapshot

# Creation assembly

# Connection policy reaches retained editor content and survives project reopen.


def upload_source(project, tmp_path, kind, seconds=1, color='blue'):
    store, pid, session = project
    if kind == 'image':
        buffer = BytesIO()
        Image.new('RGB', (16, 16), color).save(buffer, 'PNG')
        content, name = buffer.getvalue(), 'source.png'
    elif kind == 'audio':
        buffer = BytesIO()
        with wave.open(buffer, 'wb') as output:
            output.setparams((1, 2, 8000, 0, 'NONE', 'not compressed'))
            output.writeframes(b'\0\0' * int(seconds * 8000))
        content, name = buffer.getvalue(), 'source.wav'
    else:
        if not shutil.which('ffmpeg') or not shutil.which('ffprobe'):
            pytest.skip('requires local FFmpeg')
        path = tmp_path / f'{uuid4()}.mp4'
        subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
            'color=c=blue:s=16x16:r=1', '-t', str(seconds), '-pix_fmt', 'yuv420p', str(path)], check=True)
        content, name = path.read_bytes(), 'source.mp4'
    handle = uuid4()
    writer = CreationAssets(store).uploads.begin(pid, handle, session, name, expected_kind=kind)
    writer.write(content)
    writer.finish()
    receipt = send(store, pid, 'asset.import', session=session, uploadHandle=handle, name=name, expectedKind=kind)
    assert receipt.status == 'applied', receipt
    asset = store.snapshot(pid).assets[-1]
    item_id = uuid4()
    assert send(store, pid, 'canvas.show', session=session, item=dict(id=item_id, projectId=pid,
        kind=kind, binding=dict(role='material', objectRef=asset_ref(asset)))).status == 'applied'
    return store.snapshot(pid).canvasItems[-1], asset


def editor(project, kind, asset, source, **changes):
    _, pid, _ = project
    if kind == 'subject':
        data, slot = dict(main=asset_ref(asset)), 'main'
    else:
        slot = 'clip'
        clip = dict(id=slot, resource=dict(asset=asset_ref(asset), title=asset.name), inPoint=0,
            outPoint=asset.metadata.durationSeconds or 5)
        audio = asset.kind == 'audio'
        if audio:
            clip['start'] = 0
        tracks = [dict(id='visual', kind='visual', title='Visual', clips=[] if audio else [clip])]
        if audio:
            tracks.append(dict(id='audio', kind='audio', title='Audio', clips=[clip]))
        data = dict(fps=30, width=1920, height=1080, tracks=tracks)
    return dict(id=uuid4(), projectId=pid, kind=kind, data=data,
        inputConnections=[dict(id=uuid4(), sourceId=source.id, slotId=slot, asset=asset_ref(asset))], **changes)


@pytest.mark.cpu
@pytest.mark.anyio
async def test_agent_creates_visible_timeline_and_replays_after_reopen(tmp_path_factory):
    for with_clip in [False, True]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        await check_agent_creates_visible_timeline_and_replays_after_reopen(project, tmp_path, with_clip)


async def check_agent_creates_visible_timeline_and_replays_after_reopen(project, tmp_path, with_clip):
    store, pid, session = project
    document = dict(id=uuid4(), projectId=pid, kind='timeline', data=dict(fps=30, width=1920, height=1080,
        tracks=[dict(id='visual', kind='visual', title='Visual', clips=[])]))
    if with_clip:
        source, asset = upload_source(project, tmp_path, 'image')
        document = editor(project, 'timeline', asset, source)
    item_id = uuid4()
    request = dict(type='timeline.create', payload=dict(document=document, itemId=item_id,
        title='Editable timeline', position=dict(x=180, y=240)))
    arguments = TypeAdapter(dict).dump_python(request, mode='json')
    run = RunContext(runtime='codex', project_id=pid, turn_id=uuid4(), session=session, directory=tmp_path,
        config=None, messages=[], selected_skills=[])
    gateway = ToolGateway(AgentTools(store, None, ModelConfigs(tmp_path)), run)
    try:
        help_result = await gateway.call('help', 'command_schema', {'type': 'timeline.create'})
        assert help_result.error is None, help_result.value
        result = await gateway.call('create-timeline', 'execute_command', arguments)
        assert result.error is None, result.value
        assert result.value['status'] == 'applied'
        assert {(obj['objectType'], obj['id']) for obj in result.value['changed']} == {
            ('editor_document', str(document['id'])), ('canvas_item', str(item_id)),
        }
    finally:
        await gateway.close()

    reopened = CreationProjects(LocalProjects(store.local.repository))
    before_retry = reopened.snapshot(pid)
    saved, = before_retry.editorDocuments
    item, = (item for item in before_retry.canvasItems if item.kind == 'timeline')
    assert (item.id, item.title, item.position.x, item.position.y) == (item_id, 'Editable timeline', 180, 240)
    assert item.visible and item.binding.objectRef.id == saved.id == document['id']
    assert len(saved.data.tracks[0].clips) == int(with_clip)
    if with_clip:
        assert saved.data.tracks[0].clips[0].resource.asset.assetId == asset.id
        assert saved.inputConnections[0].sourceId == source.id
    assert not before_retry.jobs
    gateway = ToolGateway(AgentTools(reopened, None, ModelConfigs(tmp_path)), run)
    try:
        replay = await gateway.call('create-timeline', 'execute_command', arguments)
        assert replay.value == result.value
    finally:
        await gateway.close()
    assert reopened.snapshot(pid) == before_retry


@pytest.mark.cpu
def test_timeline_create_rolls_back_when_the_canvas_identity_is_already_used(project, tmp_path):
    store, pid, session = project
    source, asset = upload_source(project, tmp_path, 'image')
    document = editor(project, 'timeline', asset, source)
    before = store.snapshot(pid)
    receipt = send(store, pid, 'timeline.create', session=session, document=document, itemId=source.id)
    assert receipt.status == 'rejected'
    assert not receipt.changed and not receipt.jobIds
    assert CreationProjects(LocalProjects(store.local.repository)).snapshot(pid) == before


@pytest.mark.cpu
def test_assembly_persists_real_content_and_relation_without_generation(tmp_path_factory):
    for source_kind, target_kind in [
        ('image', 'subject'), ('video', 'subject'),
        ('image', 'timeline'), ('video', 'timeline'), ('audio', 'timeline'),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        store, pid, session = project
        source, asset = upload_source(project, tmp_path, source_kind)
        document = editor(project, target_kind, asset, source)
        item_id = uuid4()
        receipt = send(store, pid, 'creation.batch', session=session, versions=[ver('canvas_item', source)], operations=[
            dict(type='editor.create', payload=dict(document=document)),
            dict(type='canvas.show', payload=dict(item=dict(id=item_id, projectId=pid, kind=target_kind,
                binding=dict(role='editor', objectRef=dict(id=document['id'], kind=target_kind))))),
        ])
        assert receipt.status == 'applied', receipt
        current = CreationProjects(LocalProjects(store.local.repository)).snapshot(pid)
        assert not current.references and not current.generationSpecs and not current.jobs
        connection = current.editorDocuments[-1].inputConnections[0]
        assert connection.id == document['inputConnections'][0]['id']
        assert connection.sourceId == source.id and connection.asset.assetId == asset.id
        assert current.canvasItems[-1].binding.role == 'editor'
        # Layout edits do not re-read, import, or reapply the source.
        assert send(store, pid, 'canvas.move', session=session, versions=[ver('canvas_item', source)],
            items=[dict(itemId=source.id, position=dict(x=4, y=9))]).status == 'applied'


@pytest.mark.cpu
def test_audio_cannot_assemble_into_subject_and_rejection_keeps_project_unchanged(project, tmp_path):
    store, pid, session = project
    source, image = upload_source(project, tmp_path, 'image')
    audio_source, audio = upload_source(project, tmp_path, 'audio', 3)
    document = editor(project, 'subject', image, source)
    document['data']['voice'] = asset_ref(audio)
    document['inputConnections'][0] = dict(id=uuid4(), sourceId=audio_source.id, slotId='voice', asset=asset_ref(audio))
    before = store.snapshot(pid)
    with pytest.raises(ValueError):
        send(store, pid, 'editor.create', session=session, document=document)
    assert store.snapshot(pid) == before


@pytest.mark.cpu
def test_subject_downstream_depends_on_main_media_on_backend(tmp_path_factory):
    for target_kind in ['image', 'video', 'audio']:
        for main_kind in ['image', 'video']:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            store, pid, session = project
            source, asset = upload_source(project, tmp_path, main_kind)
            document = editor(project, 'subject', asset, source)
            item_id = uuid4()
            assert send(store, pid, 'creation.batch', session=session, operations=[
                dict(type='editor.create', payload=dict(document=document)),
                dict(type='canvas.show', payload=dict(item=dict(id=item_id, projectId=pid, kind='subject',
                    binding=dict(role='editor', objectRef=dict(id=document['id'], kind='subject'))))),
            ]).status == 'applied'
            target, spec = media(project, target_kind)
            before = store.snapshot(pid)
            receipt = send(store, pid, 'reference.add', session=session,
                versions=[ver('canvas_item', target), ver('generation_spec', spec)],
                reference=dict(id=uuid4(), projectId=pid, targetSpecId=spec.id, binding='follow_current', source=dict(id=item_id)))
            if main_kind == 'video' and target_kind != 'video':
                assert receipt.status == 'rejected'
                assert store.snapshot(pid) == before
            else:
                assert receipt.status == 'applied', receipt
                assert resolved_inputs(store.snapshot(pid), spec.id)[0].asset.assetId == asset.id


@pytest.mark.cpu
def test_typescript_and_python_publish_the_same_type_matrix():
    import json
    import re
    from pathlib import Path
    code = (Path(__file__).resolve().parents[3] / 'apps/web/src/features/canvas/connectionPolicy.ts').read_text(encoding='utf-8')
    table = code.split('> = {', 1)[1].split('};', 1)[0]
    pairs = re.findall(r'(\w+):\s*(\[[^\]]*\])', table)
    assert {kind: set(json.loads(values)) for kind, values in pairs} == DOWNSTREAM
    assert 'subject' not in DOWNSTREAM['audio']
    assert 'timeline' not in DOWNSTREAM


@pytest.mark.cpu
def test_assembled_snapshot_survives_source_replacement_but_stale_new_assembly_is_rejected(project, tmp_path):
    store, pid, session = project
    source, original = upload_source(project, tmp_path, 'image')
    document = editor(project, 'subject', original, source)
    assert send(store, pid, 'editor.create', session=session, document=document).status == 'applied'
    _, replacement = upload_source(project, tmp_path, 'image', color='red')
    assert send(store, pid, 'canvas.materialize', session=session, versions=[ver('canvas_item', source)],
        itemId=source.id, asset=asset_ref(replacement)).status == 'applied'
    current = store.snapshot(pid)
    retained = current.editorDocuments[-1]
    assert retained.data.main.assetId == original.id
    assert retained.inputConnections[0].asset.assetId == original.id
    changed = retained.model_dump(mode='json')
    changed['data']['description'] = 'Keep the original visual identity'
    assert send(store, pid, 'editor.save', session=session, versions=[ver('editor_document', retained)],
        document=changed).status == 'applied'
    before = store.snapshot(pid)
    stale = editor(project, 'subject', original, source)
    receipt = send(store, pid, 'editor.create', session=session, document=stale)
    assert receipt.status == 'rejected'
    assert store.snapshot(pid) == before


# Workflow assembly

FORMAT = {'fps': 24, 'width': 32, 'height': 32}


def _ffmpeg(*arguments, data=None):
    return subprocess.run(
        ['ffmpeg', '-nostdin', '-v', 'error', '-xerror', *arguments],
        input=data,
        capture_output=True,
        check=True,
    ).stdout


def _source(path):
    levels = [30, 60, 90, 120, 150, 180]
    pixels = 32 * 32
    video = b''.join(bytes([level]) * pixels + bytes([128]) * (pixels // 2) for level in levels)
    _ffmpeg('-f', 'rawvideo', '-pixel_format', 'yuv420p', '-video_size', '32x32',
            '-framerate', '24', '-i', 'pipe:0', '-c:v', 'ffv1', str(path), data=video)
    return levels


def _levels(path):
    data = _ffmpeg('-i', str(path), '-map', '0:v:0', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', 'pipe:1')
    return list(data[::32 * 32 * 3 // 2])


def _audio(path):
    return _ffmpeg('-i', str(path), '-map', '0:a:0', '-f', 's16le', 'pipe:1')


def test_frame_windows_publish_exact_order_and_original_audio(tmp_path):
    source = tmp_path / 'raw.mkv'
    levels = _source(source)
    original = source.read_bytes()
    reverse, forward = tmp_path / "reverse's clip.mp4", tmp_path / 'forward.mp4'
    prepare_clip(source, reverse, **FORMAT, in_frame=1, out_frame=4, reverse=True, frame_limit=5)
    prepare_clip(source, forward, **FORMAT, in_frame=1, out_frame=3)
    expected_reverse = [levels[i] for i in (3, 2, 1)]
    assert _levels(reverse) == pytest.approx(expected_reverse, abs=2)
    assert _levels(forward) == pytest.approx(levels[1:3], abs=2)
    assert source.read_bytes() == original

    soundtrack = tmp_path / 'original.m4a'
    _ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=48000',
            '-af', 'atrim=end_sample=10000', '-c:a', 'aac', str(soundtrack))
    output = tmp_path / 'output.mp4'
    assemble_clips([reverse, forward], soundtrack, output, **FORMAT, frames=5)
    assert _levels(output) == pytest.approx(expected_reverse + levels[1:3], abs=2)
    assert _audio(output) == _audio(soundtrack)


def test_assembly_rejects_missing_frames_and_short_soundtrack(tmp_path):
    source = tmp_path / 'raw.mkv'
    _source(source)
    output = tmp_path / 'output.mp4'
    with pytest.raises(ProjectError, match='有效帧数') as error:
        prepare_clip(source, output, **FORMAT, in_frame=1, out_frame=5, reverse=True, frame_limit=4)
    assert error.value.code == 'workflow_media_invalid'
    assert not output.exists()

    clip = tmp_path / 'retained.mp4'
    prepare_clip(source, clip, **FORMAT, in_frame=1, out_frame=5)
    soundtrack = tmp_path / 'short.m4a'
    _ffmpeg('-f', 'lavfi', '-i', 'sine=frequency=523:sample_rate=48000',
            '-af', 'atrim=end_sample=1000', '-c:a', 'aac', str(soundtrack))
    with pytest.raises(ProjectError, match='原声音轨未覆盖') as error:
        assemble_clips([clip], soundtrack, output, **FORMAT, frames=4)
    assert error.value.code == 'workflow_media_invalid'
    assert not output.exists()


def test_assembly_reports_where_legacy_job_lacks_an_origin(tmp_path_factory):
    for title, recipe_matches in [
        ('Segment B', 1), ('', 1), ('Segment B', 0), ('Segment B', 2),
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_assembly_reports_where_legacy_job_lacks_an_origin(project, title, recipe_matches)


def check_assembly_reports_where_legacy_job_lacks_an_origin(project, title, recipe_matches):
    store, pid, session = project
    config = model('video')
    spec = VideoGenerationSpec(id=uuid4(), projectId=pid, kind='video',
        purpose='generation', modelConfigId=config.id)
    inputs = InputSnapshot(spec=spec, model=model_snapshot(config))
    video = asset(10, 'video').model_copy(update={'projectId': pid})
    audio = asset(11, 'audio').model_copy(update={'projectId': pid})
    job = Job(id=uuid4(), projectId=pid, inputSnapshot=inputs, inputFingerprint=inputs.fingerprint(),
        execution=dict(kind='video'), status='succeeded', phase='complete', recovery='done',
        asset=asset_ref(video), adopted=True)
    result = ResultVersion(id=uuid4(), projectId=pid, specId=spec.id, jobId=job.id,
        inputFingerprint=job.inputFingerprint, asset=job.asset)
    specs = [spec.model_copy(update={'currentResultId': result.id})]
    if not recipe_matches:
        specs.append(spec.model_copy(update={'id': uuid4()}))
    group_id, timeline_id, document_id = uuid4(), uuid4(), uuid4()
    segments = [dict(id=uuid4(), projectId=pid, kind='video', parentId=group_id, title=title,
        binding=dict(role='generation', objectRef=dict(id=specs[-1].id)))]
    if recipe_matches == 2:
        segments.append({**segments[0], 'id': uuid4(), 'title': 'Segment C'})
    outside = dict(id=uuid4(), projectId=pid, kind='video', title='Outside recipe',
        binding=dict(role='generation', objectRef=dict(id=spec.id)))
    group = dict(id=group_id, projectId=pid, kind='group',
        assembly=dict(timelineItemId=timeline_id, outputItemId=uuid4(),
            clips=[dict(itemId=item['id'], inFrame=0, outFrame=24) for item in segments]))
    timeline = dict(id=timeline_id, projectId=pid, kind='timeline',
        binding=dict(role='editor', objectRef=dict(id=document_id, kind='timeline')))
    document = dict(id=document_id, projectId=pid, kind='timeline', data=dict(**FORMAT, tracks=[
        dict(id='visual', kind='visual', title='Visual'),
        dict(id='audio', kind='audio', title='Audio', clips=[
            dict(id='soundtrack', resource=dict(asset=asset_ref(audio), title=audio.name, durationSeconds=4),
                start=0, inPoint=0, outPoint=len(segments))]),
    ]))
    setup = parse_command(dict(commandId=uuid4(), projectId=pid, type='canvas.show', payload=dict(item=group)))
    assert store.commit(setup, lambda before: ProjectSnapshot.model_validate({**before.model_dump(),
        'assets': [video, audio], 'generationSpecs': specs, 'jobs': [job], 'results': [result],
        'canvasItems': [group, timeline, outside, *segments], 'editorDocuments': [document],
    }), session=session).status == 'applied'
    before = store.snapshot(pid)
    items = {item.id: item for item in before.canvasItems}
    receipt = send(store, pid, 'group.assemble', session=session, groupId=group_id, jobIds=[job.id],
        versions=[ver('canvas_item', items[group_id]), ver('canvas_item', items[timeline_id]),
            ver('editor_document', before.editorDocuments[0])])
    assert receipt.status == 'rejected'
    issue, = receipt.issues
    assert issue.code == 'reference_invalid'
    if recipe_matches == 1:
        segment_id = segments[0]['id']
        assert issue.objectId == segment_id
        assert issue.message == f'组装片段「{title or segment_id}」的生成任务缺少来源画布节点（originItemId）。'
    else:
        assert issue.objectId == job.id
        assert issue.message == f'生成任务「{job.id}」（规格 {spec.id}）缺少来源画布节点（originItemId），无法确定对应的组装片段。'
    assert store.snapshot(pid) == before
    if title and recipe_matches == 1:
        client = TestClient(create_app(store.local), headers={'X-OpenDirector-Request': '1'})
        path = f'/api/creation/projects/{pid}/receipts/{receipt.commandId}'
        for language, message in [
            ('zh-CN', issue.message),
            ('en-US', f'The generation job for assembly segment “{title}” is missing its source canvas node (originItemId).'),
        ]:
            response = client.get(path, headers={'Accept-Language': language})
            assert response.status_code == 200, response.text
            displayed, = response.json()['issues']
            assert (displayed['code'], displayed['objectId'], displayed['message']) == (
                'reference_invalid', str(segment_id), message)


def test_workflow_assembly_checks_guide_in_the_adopted_job_not_the_current_spec(tmp_path_factory):
    for guide_state in [
        'legacy', 'unguided', 'unresolved', 'context-only', 'pinned', 'exempt', 'exempt-unresolved',
    ]:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_workflow_assembly_checks_guide_in_the_adopted_job_not_the_current_spec(project, guide_state)


def check_workflow_assembly_checks_guide_in_the_adopted_job_not_the_current_spec(project, guide_state):
    store, pid, session = project
    config = model('video', modelId='MiniMaxAI/MiniMax-H3', connectionType='self_hosted', videoAdapter='minimax_h3')
    group_id, timeline_id, document_id, item_id, guide_id = (uuid4() for _ in range(5))
    video, audio, guide_asset = [asset(number, kind).model_copy(update={'projectId': pid})
                                for number, kind in [(10, 'video'), (11, 'audio'), (12, 'video')]]
    guide_plan = {'guideReferenceId': guide_id, 'sourceFrames': [0, 21]}
    spec_payload = dict(id=uuid4(), projectId=pid, kind='video', purpose='generation', modelConfigId=config.id)
    current_params = dict(videoMode='reference')
    frozen_params = dict(videoMode='reference')
    if guide_state != 'legacy':
        current_params['h3Segment'] = guide_plan
        frozen_params['h3Segment'] = {} if guide_state in {'unguided', 'exempt'} else guide_plan
    current_spec = VideoGenerationSpec(**spec_payload, parameters=current_params)
    frozen_spec = VideoGenerationSpec(**spec_payload, parameters=frozen_params)
    guide_reference = dict(referenceId=guide_id, role='reference', asset=asset_ref(guide_asset), metadata=guide_asset.metadata,
        transmission='context_only' if guide_state == 'context-only' else 'content')
    inputs = InputSnapshot(spec=frozen_spec, model=model_snapshot(config),
        references=[guide_reference] if guide_state in {'context-only', 'pinned'} else [])
    job = Job(id=uuid4(), projectId=pid, originItemId=item_id, inputSnapshot=inputs, inputFingerprint=inputs.fingerprint(),
        execution=dict(kind='video'), status='succeeded', phase='complete', recovery='done',
        asset=asset_ref(video), adopted=True)
    result = ResultVersion(id=uuid4(), projectId=pid, specId=frozen_spec.id, jobId=job.id,
        inputFingerprint=job.inputFingerprint, asset=job.asset)
    group = dict(id=group_id, projectId=pid, kind='group', assembly=dict(timelineItemId=timeline_id,
        outputItemId=uuid4(), clips=[dict(itemId=item_id, inFrame=0, outFrame=24)],
        requireTimelineGuides=guide_state != 'legacy',
        guideExemptItemId=item_id if guide_state in {'exempt', 'exempt-unresolved'} else None))
    item = dict(id=item_id, projectId=pid, kind='video', parentId=group_id, title='Segment B · Anchor',
        binding=dict(role='generation', objectRef=dict(id=current_spec.id)))
    timeline = dict(id=timeline_id, projectId=pid, kind='timeline',
        binding=dict(role='editor', objectRef=dict(id=document_id, kind='timeline')))
    document = dict(id=document_id, projectId=pid, kind='timeline', data=dict(**FORMAT, tracks=[
        dict(id='visual', kind='visual', title='Visual'),
        dict(id='audio', kind='audio', title='Audio', clips=[
            dict(id='soundtrack', resource=dict(asset=asset_ref(audio), title=audio.name, durationSeconds=4),
                start=0, inPoint=0, outPoint=1)]),
    ]))
    setup = parse_command(dict(commandId=uuid4(), projectId=pid, type='canvas.show', payload=dict(item=group)))
    assert store.commit(setup, lambda before: ProjectSnapshot.model_validate({**before.model_dump(),
        'assets': [video, audio, guide_asset], 'jobs': [job], 'results': [result],
        'generationSpecs': [current_spec.model_copy(update={'currentResultId': result.id})],
        'references': [] if guide_state == 'legacy' else [dict(id=guide_id, projectId=pid, targetSpecId=current_spec.id,
            binding='pinned', source=asset_ref(guide_asset))],
        'canvasItems': [group, timeline, item], 'editorDocuments': [document],
    }), session=session).status == 'applied'
    before = store.snapshot(pid)
    items = {item.id: item for item in before.canvasItems}
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='group.assemble',
        payload=dict(groupId=group_id, jobIds=[job.id]),
        expectedVersions=[ver('canvas_item', items[group_id]), ver('canvas_item', items[timeline_id]),
                          ver('editor_document', before.editorDocuments[0])]))
    if guide_state in {'legacy', 'pinned', 'exempt'}:
        inputs = CreationWorkflowAssembly(store)._inputs(command, before)
        assert inputs.sources == ((items[group_id].assembly.clips[0], video),)
    else:
        receipt = store.execute(command, session=session)
        assert receipt.status == 'rejected'
        issue, = receipt.issues
        assert (issue.code, issue.objectId, issue.message) == (
            'reference_invalid', item_id, '片段「Segment B · Anchor」必须使用有效的 H3 时间线导帧。')
        assert store.snapshot(pid) == before


# Storyboard layout

PROJECT = Project(id=uuid4(), name='Storyboard')


def group(title, **kwargs):
    return GroupCanvasItem(id=uuid4(), projectId=PROJECT.id, kind='group', title=title, **kwargs)


def card(title, parent=None, **kwargs):
    return TextCanvasItem(id=uuid4(), projectId=PROJECT.id, kind='text', title=title,
                          binding={'role': 'empty', 'manualText': title}, parentId=parent, **kwargs)


@pytest.mark.cpu
def test_scene_columns_avoid_locked_descendant_overflow_without_mutating_inputs():
    locked = group('Existing', locked=True, position={'x': 120, 'y': 30})
    nested = group('Nested', parentId=locked.id, position={'x': 380, 'y': 10})
    overflow = card('Outside', nested.id, position={'x': 500, 'y': 0})
    project = ProjectSnapshot(project=PROJECT, canvasItems=(locked, nested, overflow))
    draft = [card('来源'), card('概览', width=480)]
    for index, seconds in enumerate((16, 24, 20)):
        scene = group(f'场 {index + 1} · {seconds} 秒', width=1600)
        draft.append(scene)
        draft.extend(card(f'{index * 4 + i:02}', scene.id) for i in range(1, 5))
    draft = tuple(draft)
    before = project.model_dump(), [item.model_dump() for item in draft]

    result = layout_storyboard(project, draft)
    assert result == layout_storyboard(project, draft)
    assert before == (project.model_dump(), [item.model_dump() for item in draft])
    assert [(n.id, n.title, n.binding, n.parentId) for n in result] == [
        (n.id, n.title, n.binding, n.parentId) for n in draft]
    source, overview, *scenes = [n for n in result if n.parentId is None]
    assert source.position.x == overview.position.x >= 120 + 380 + 500 + overflow.width
    assert overview.position.y >= source.position.y + source.height
    assert len(scenes) == 3
    for scene in scenes:
        assert scene.autoLayout is None
        assert scene.position.x >= overview.position.x + overview.width
        shots = [n for n in result if n.parentId == scene.id]
        assert len(shots) == 4 and len({s.position.y for s in shots}) == 1
        assert shots[-1].position.x + shots[-1].width <= scene.width
        assert all(s.position.y + s.height <= scene.height for s in shots)
        for a, b in zip(shots, shots[1:]):
            assert a.position.x + a.width <= b.position.x
    for a, b in zip(scenes, scenes[1:]):
        assert a.position.y + a.height <= b.position.y


@pytest.mark.cpu
def test_wrapped_rows_keep_both_037_shots_and_clear_the_tallest_card():
    scene = group('粗剪', width=830)
    cards = tuple(card(f'{37 if i == 38 else i:03}', scene.id, height=420 if i == 1 else 180)
                  for i in range(1, 61))
    draft = (card('来源'), card('概览'), scene, *cards)
    _, _, packed, *shots = layout_storyboard(ProjectSnapshot(project=PROJECT), draft)
    assert [s.id for s in shots] == [c.id for c in cards]
    assert [s.title for s in shots[36:38]] == ['037', '037']
    assert shots[0].position.y == shots[1].position.y < shots[2].position.y
    positions = [(s.position.y, s.position.x) for s in shots]
    assert positions == sorted(positions)
    assert all(0 <= s.position.x <= packed.width - s.width for s in shots)
    for a, b in combinations(shots, 2):
        assert a.position.y + a.height <= b.position.y or a.position.x + a.width <= b.position.x
    assert shots[-1].position.y + shots[-1].height <= packed.height


@pytest.mark.cpu
def test_rejects_conflicting_ids_and_membership_in_an_existing_group():
    existing = group('Existing')
    project = ProjectSnapshot(project=PROJECT, canvasItems=(existing,))
    scene = group('New')
    draft = (card('Source'), card('Summary'), scene, card('01', scene.id))
    for invalid in (existing, draft[-1], card('02', existing.id), group('Nested', parentId=scene.id),
                    card('Hidden', visible=False), card('Locked', locked=True), group('Run', autoLayout='run')):
        with pytest.raises(ValueError):
            layout_storyboard(project, (*draft, invalid))


# Bench creation projects

# Fixture preparation must outlive the edit lease it holds while building.
#
# The nightly storage lane aborted before measuring anything because preparing a
# fixture at the configured 600-commit / 200-node scale took longer than
# ``LocalProjects.LEASE_SECONDS`` (#260).


ROOT = Path(__file__).resolve().parents[3]
SCRIPT = ROOT / 'scripts/bench_creation_projects.py'

spec = importlib.util.spec_from_file_location('bench_creation_projects', SCRIPT)
bench = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bench)


class FakeProjects:
    """Records renewal calls so the schedule can be checked without a store."""

    def __init__(self, lease):
        self.local = type('Local', (), {'LEASE_SECONDS': lease})()
        self.renewals = []

    def heartbeat(self, session, project_id):
        self.renewals.append((session, project_id))


@pytest.mark.cpu
def test_keep_alive_renews_immediately_then_on_the_half_lease(monkeypatch):
    clock = [0.0]
    monkeypatch.setattr(bench.time, 'monotonic', lambda: clock[0])
    projects = FakeProjects(lease=60)
    renew = bench.keep_alive(projects, 'project', 'session')

    # A fixture can already be partway into its lease when its loop starts, so the
    # first call must renew instead of assuming a fresh window.
    renew()
    assert projects.renewals == [('session', 'project')]

    clock[0] = 29.0
    renew()
    assert len(projects.renewals) == 1, 'half the lease has not passed yet'

    clock[0] = 31.0
    renew()
    assert len(projects.renewals) == 2, 'renewed after the interval passed'

    clock[0] = 60.0
    renew()
    assert len(projects.renewals) == 2, 'the window restarts at the last renewal'

    clock[0] = 62.0
    renew()
    assert len(projects.renewals) == 3


@pytest.mark.cpu
def test_cold_open_fixture_outlives_the_edit_lease(tmp_path, monkeypatch):
    elapsed = 0.0
    clock = Mock(wraps=time)
    clock.time.side_effect = lambda: elapsed
    monkeypatch.setattr(creation_projects, "time", clock)
    monkeypatch.setattr(local_projects, "time", clock)
    monkeypatch.setattr(bench, "time", SimpleNamespace(monotonic=clock.time, perf_counter=time.perf_counter))

    execute = bench.CreationProjects.execute

    def timed_write(*args, **kwargs):
        nonlocal elapsed
        receipt = execute(*args, **kwargs)
        elapsed += LocalProjects.LEASE_SECONDS / 8
        return receipt

    monkeypatch.setattr(bench.CreationProjects, "execute", timed_write)
    result = bench.scenario_cold_open(tmp_path, commits=40, nodes=5, projects_count=0)
    assert elapsed >= 5 * LocalProjects.LEASE_SECONDS
    assert result['commits'] == 40
    assert isinstance(result['snapshot'], float)
    assert isinstance(result['open'], float)
