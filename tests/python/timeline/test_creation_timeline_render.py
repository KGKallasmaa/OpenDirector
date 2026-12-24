from test_creation_canvas_service import make_project_case
import json
import shutil
import subprocess
from pathlib import Path
from uuid import UUID, uuid4

import pytest
from opendirector.application.creation.creation_canvas import asset_ref
from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
from opendirector.domain.creation import editors
from opendirector.domain.creation.assets import AssetProvenance
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.projects import ProjectError
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from project_paths import project_dir
from pydantic import ValidationError
from test_creation_assembly import upload_source
from test_creation_canvas_service import project, send, ver

pytestmark = pytest.mark.cpu


# Creation timeline render

# Timeline render publication validates the saved source and real output files.


def clip(seconds=2, size='64x64', color='blue'):
    return subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i', f'color={color}:s={size}:r=24',
        '-t', str(seconds), '-threads', '1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-movflags', 'frag_keyframe+empty_moov', '-f', 'mp4', 'pipe:1'], check=True, capture_output=True).stdout


def prepared(project):
    store, pid, session = project
    assets = CreationToolAssets(store)
    def imported(name, data):
        record = assets.import_file(pid, uuid4(), name, data, session, provenance=AssetProvenance(source="upload"))
        return assets.assets.get(pid, record['id'])
    source, output = imported('source.mp4', clip(4)), imported('render.mp4', clip())
    doc_id, item_id = uuid4(), uuid4()
    document = dict(id=doc_id, projectId=pid, kind='timeline', data=dict(width=64, height=64, fps=24, tracks=[
        dict(id='visual', title='Visual', kind='visual', clips=[dict(id='clip', inPoint=0, outPoint=4, speed=2,
            resource=dict(asset=asset_ref(source), title='Source', durationSeconds=4))])]))
    # FFmpeg and background imports do not renew edit leases. The active UI
    # sends open heartbeats; establish that same precondition before editing.
    store.open(pid, session)
    assert send(store, pid, 'creation.batch', session=session, operations=[
        dict(type='editor.create', payload=dict(document=document)),
        dict(type='canvas.show', payload=dict(item=dict(id=item_id, projectId=pid, kind='timeline',
            binding=dict(role='editor', objectRef=dict(id=doc_id, kind='timeline'))))) ]).status == 'applied'
    snapshot = store.snapshot(pid)
    item, doc = snapshot.canvasItems[0], snapshot.editorDocuments[0]
    versions = [ver('canvas_item', item), ver('editor_document', doc), ver('asset', output)]
    payload = dict(itemId=item.id, editorId=doc.id, asset=asset_ref(output), outputId=uuid4(), title='Rendered')
    return source, output, versions, payload


@pytest.mark.parametrize('actor', ['ui', 'agent'])
def test_publish_replay_reopen_and_undo(project, actor):
    from opendirector.domain.creation.commands import parse_command
    store, pid, session = project
    source, output, versions, payload = prepared(project)
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='timeline.publishRender', expectedVersions=versions, payload=payload))
    receipt = store.execute(command, session=session, source=actor)
    assert receipt.status == 'applied', receipt
    assert store.execute(command, session=session, source=actor) == receipt
    snapshot = store.snapshot(pid)
    asset = next(a for a in snapshot.assets if a.id == output.id)
    assert asset.provenance.source == 'rendered'
    assert asset.provenance.editorDocumentId == snapshot.editorDocuments[0].id
    assert asset.provenance.editorRevision == snapshot.editorDocuments[0].revision == 1
    assert asset.provenance.sources == (asset_ref(source),)
    assert snapshot.canvasItems[-1].binding.objectRef.assetId == output.id
    assert not snapshot.jobs and not snapshot.results
    assert CreationProjects(LocalProjects(store.local.repository)).snapshot(pid) == snapshot
    current_versions = [*[ver('canvas_item', i) for i in snapshot.canvasItems], *[ver('asset', a) for a in snapshot.assets],
                        *[ver('editor_document', d) for d in snapshot.editorDocuments]]
    undo = send(store, pid, 'history.undo', session=session, versions=current_versions, targetCommandId=receipt.commandId)
    assert undo.status == 'applied', undo
    assert sum(i.visible for i in store.snapshot(pid).canvasItems) == 1
    assert next(a for a in store.snapshot(pid).assets if a.id == output.id).provenance.source == "rendered"


def test_rejected_render_does_not_publish_or_change_provenance(tmp_path_factory):
    for change in ['stale', 'locked', 'size', 'duration', 'missing', 'missing_source']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_rejected_render_does_not_publish_or_change_provenance(project, change)


def check_rejected_render_does_not_publish_or_change_provenance(project, change):
    store, pid, session = project
    _, output, versions, payload = prepared(project)
    before = store.snapshot(pid)
    if change == 'stale':
        doc = before.editorDocuments[0].model_dump(mode='json')
        doc['data']['tracks'][0]['clips'][0]['speed'] = 1
        assert send(store, pid, 'editor.save', session=session, versions=versions, document=doc).status == 'applied'
    elif change == 'locked':
        item = before.canvasItems[0]
        assert send(store, pid, 'canvas.update', session=session, versions=versions, itemId=item.id, locked=True).status == 'applied'
        versions[0] = ver('canvas_item', store.snapshot(pid).canvasItems[0])
    elif change in {'size', 'duration'}:
        assets = CreationToolAssets(store)
        record = assets.import_file(pid, uuid4(), 'invalid.mp4', clip(3 if change == 'duration' else 2, '128x64' if change == 'size' else '64x64'), session, provenance=AssetProvenance(source='upload'))
        output = assets.assets.get(pid, record['id'])
        payload['asset'] = asset_ref(output)
        versions[-1] = ver('asset', output)
    else:
        missing = before.assets[0] if change == 'missing_source' else output
        (project_dir(store, pid) / missing.path).unlink()
    before = store.snapshot(pid)
    receipt = send(store, pid, 'timeline.publishRender', session=session, versions=versions, **payload)
    assert receipt.status == 'rejected', receipt
    assert store.snapshot(pid) == before


def test_timeline_rejects_clip_beyond_actual_duration_even_when_client_claims_longer(project):
    store, pid, session = project
    _, _, versions, _ = prepared(project)
    before = store.snapshot(pid)
    document = before.editorDocuments[0].model_dump(mode='json')
    document['data']['tracks'][0]['clips'][0].update(outPoint=5, resource={**document['data']['tracks'][0]['clips'][0]['resource'], 'durationSeconds': 9})
    receipt = send(store, pid, 'editor.save', session=session, versions=versions, document=document)
    assert receipt.status == 'rejected'
    assert store.snapshot(pid) == before


def test_timeline_accepts_a_clip_rounded_to_the_nearest_millisecond(project):
    """Durations also travel as whole milliseconds, so a clip seeded from that
    rounded value can sit up to half a millisecond past the measured one. A
    121-frame clip at 24 fps lasts 5.041667s and is announced as 5042ms, which is
    5.042s; re-probing the same file on import finds 5.041667 again. The shared
    tolerance has to cover the rounding, or every import of such a clip fails."""
    from opendirector.domain.rule_facts import TIMELINE_DURATION_EPSILON
    measured, rounded = 5.041667, 5.042
    assert rounded - measured <= TIMELINE_DURATION_EPSILON

    store, pid, session = project
    _, _, versions, _ = prepared(project)
    document = store.snapshot(pid).editorDocuments[0].model_dump(mode='json')
    source = document['data']['tracks'][0]['clips'][0]
    # The fixture imports a whole second of video, so shift the clip by the same
    # kind of rounding instead of inventing a new asset.
    source['outPoint'] = 4.000333
    source['resource']['durationSeconds'] = 4.000333
    receipt = send(store, pid, 'editor.save', session=session, versions=versions, document=document)
    assert receipt.status == 'applied', receipt


def test_timeline_skips_the_duration_check_when_the_asset_was_never_measured(project, monkeypatch):
    """A probe that cannot report a duration says nothing about overflow. The
    document boundary and the aggregate validation already skip the comparison
    in that case, so the timeline gate must agree instead of rejecting a
    document the client accepted."""
    from opendirector.application.library.creation_assets import CreationAssets

    store, pid, session = project
    _, _, versions, _ = prepared(project)
    document = store.snapshot(pid).editorDocuments[0].model_dump(mode='json')
    document['data']['tracks'][0]['clips'][0]['resource']['title'] = 'Source again'

    original = CreationAssets._reference.__func__

    def unmeasured(assets, snapshot, reference):
        asset = original(assets, snapshot, reference)
        return asset.model_copy(update={'metadata': asset.metadata.model_copy(
            update={'durationSeconds': None})})

    monkeypatch.setattr(CreationAssets, '_reference', classmethod(unmeasured))
    receipt = send(store, pid, 'editor.save', session=session, versions=versions, document=document)
    assert receipt.status == 'applied', receipt


def prepared_text(project, tmp_path, *, pure_text=False, output_seconds=3):
    from test_timeline_fonts import timeline_document, tiny_font
    store, pid, session = project
    media_source, _, _, _ = prepared(project)
    text_document, font, text_source = timeline_document(project, tmp_path)
    # A retained but unused font is not an input to this render.
    assets = CreationToolAssets(store)
    unused_path = tiny_font(tmp_path / 'unused.ttf', characters='B')
    unused_record = assets.import_file(pid, uuid4(), 'unused.ttf', unused_path.read_bytes(), session,
                                       provenance=AssetProvenance(source='upload'))
    unused = assets.assets.get(pid, unused_record['id'])
    text_document['data']['fonts'].append(dict(id='unused', title='Unused', asset=asset_ref(unused)))
    doc = store.snapshot(pid).editorDocuments[0]
    changed = doc.model_dump(mode='json')
    changed['data'].update(fonts=text_document['data']['fonts'], overlays=text_document['data']['overlays'])
    if pure_text:
        changed['data']['tracks'][0]['clips'] = []
    assert send(store, pid, 'editor.save', session=session,
                versions=[ver('editor_document', doc)], document=changed).status == 'applied'
    assets = CreationToolAssets(store)
    record = assets.import_file(pid, uuid4(), 'text-render.mp4', clip(output_seconds), session,
                                provenance=AssetProvenance(source='upload'))
    output = assets.assets.get(pid, record['id'])
    snapshot = store.snapshot(pid)
    item, doc = snapshot.canvasItems[0], snapshot.editorDocuments[0]
    versions = [ver('canvas_item', item), ver('editor_document', doc), ver('asset', output)]
    payload = dict(itemId=item.id, editorId=doc.id, asset=asset_ref(output), outputId=uuid4(), title='Text render')
    return media_source, font, text_source, output, versions, payload


def test_text_tail_publication_keeps_exact_input_revision_and_immutable_outputs(tmp_path_factory):
    for pure_text in [False, True]:
        for actor in ['ui', 'agent']:
            tmp_path = tmp_path_factory.mktemp('case')
            project = make_project_case(tmp_path)
            check_text_tail_publication_keeps_exact_input_revision_and_immutable_outputs(project, tmp_path, actor, pure_text)


def check_text_tail_publication_keeps_exact_input_revision_and_immutable_outputs(project, tmp_path, actor, pure_text):
    from opendirector.application.creation.creation_canvas import CreationCanvas
    from opendirector.domain.creation.commands import ObjectQuery, parse_command
    store, pid, session = project
    media_source, font, text_source, output, versions, payload = prepared_text(project, tmp_path, pure_text=pure_text)
    original = store.snapshot(pid).editorDocuments[0]
    original_bytes = (project_dir(store, pid) / output.path).read_bytes()
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='timeline.publishRender',
                                 expectedVersions=versions, payload=payload))
    receipt = store.execute(command, session=session, source=actor)
    assert receipt.status == 'applied', receipt
    assert store.execute(command, session=session, source=actor) == receipt
    published = next(a for a in store.snapshot(pid).assets if a.id == output.id)
    expected_sources = (() if pure_text else (asset_ref(media_source),)) + (asset_ref(font), asset_ref(text_source))
    assert published.provenance.sources == expected_sources
    assert published.provenance.editorRevision == original.revision
    changed = original.model_dump(mode='json')
    changed['data']['overlays'][0]['text'] = 'B中'
    assert send(store, pid, 'editor.save', session=session, versions=[ver('editor_document', original)],
                document=changed).status == 'applied'
    current = store.snapshot(pid).editorDocuments[0]
    assets = CreationToolAssets(store)
    record = assets.import_file(pid, uuid4(), 'text-render-B.mp4', clip(3), session,
                                provenance=AssetProvenance(source='upload'))
    output_b = assets.assets.get(pid, record['id'])
    item = store.snapshot(pid).canvasItems[0]
    second = {**payload, 'outputId': uuid4(), 'asset': asset_ref(output_b)}
    assert send(store, pid, 'timeline.publishRender', session=session,
                versions=[ver('canvas_item', item), ver('editor_document', current), ver('asset', output_b)], **second).status == 'applied'
    reopened = CreationProjects(LocalProjects(store.local.repository))
    snapshot = reopened.snapshot(pid)
    assert next(a for a in snapshot.assets if a.id == output.id) == published
    assert output_b.id != output.id
    assert next(a for a in snapshot.assets if a.id == output_b.id).provenance.editorRevision == current.revision
    query = ObjectQuery(queryId=uuid4(), type='object.get', projectId=pid, objectId=original.id, revision=original.revision)
    assert CreationCanvas(reopened).query_snapshot(query) == original
    assert CreationCanvas(reopened).query_snapshot(ObjectQuery(queryId=uuid4(), type='object.get', projectId=pid, objectId=current.id)) == current
    assert (project_dir(store, pid) / published.path).read_bytes() == original_bytes
    # Even after the accepted basis changes, an identical delivery replays its
    # first receipt; changing the input under that command ID is rejected.
    assert reopened.execute(command, session=session, source=actor) == receipt
    altered = command.model_copy(update={'payload': command.payload.model_copy(update={'title': 'Different'})})
    with pytest.raises(ProjectError) as conflict:
        reopened.execute(altered, session=session, source=actor)
    assert conflict.value.code == 'command_conflict'


def test_text_render_publish_rechecks_resources_versions_and_parent_lock(tmp_path_factory):
    for change in ['duration', 'missing_font', 'missing_text_source', 'stale', 'parent_locked']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_text_render_publish_rechecks_resources_versions_and_parent_lock(project, tmp_path, change)


def check_text_render_publish_rechecks_resources_versions_and_parent_lock(project, tmp_path, change):
    store, pid, session = project
    _, font, text_source, output, versions, payload = prepared_text(project, tmp_path,
        output_seconds=2 if change == 'duration' else 3)
    if change in {'missing_font', 'missing_text_source'}:
        missing = font if change == 'missing_font' else text_source
        (project_dir(store, pid) / missing.path).unlink()
    elif change == 'stale':
        doc = store.snapshot(pid).editorDocuments[0]
        changed = doc.model_dump(mode='json'); changed['data']['overlays'][0]['text'] = 'B'
        assert send(store, pid, 'editor.save', session=session,
                    versions=[ver('editor_document', doc)], document=changed).status == 'applied'
    elif change == 'parent_locked':
        parent_id = uuid4()
        item = store.snapshot(pid).canvasItems[0]
        assert send(store, pid, 'creation.batch', session=session, versions=[ver('canvas_item', item)], operations=[
            dict(type='canvas.show', payload=dict(item=dict(id=parent_id, projectId=pid, kind='group'))),
            dict(type='canvas.update', payload=dict(itemId=item.id, parentId=parent_id)),
        ]).status == 'applied'
        snapshot = store.snapshot(pid)
        versions[0] = ver('canvas_item', snapshot.canvasItems[0])
        parent = next(i for i in snapshot.canvasItems if i.id == parent_id)
        assert send(store, pid, 'canvas.update', session=session, versions=[ver('canvas_item', parent)],
                    itemId=parent.id, locked=True).status == 'applied'
    before = store.snapshot(pid)
    receipt = send(store, pid, 'timeline.publishRender', session=session, versions=versions, **payload)
    assert receipt.status == 'rejected', receipt
    assert store.snapshot(pid) == before
    assert next(a for a in before.assets if a.id == output.id).provenance.source == 'upload'
    stream, _ = CreationToolAssets(store).assets.open_media(pid, output.id)
    with stream:
        assert stream.read() == clip(2 if change == 'duration' else 3)


def test_publication_requires_captured_source_versions_for_every_actor(tmp_path_factory):
    for omitted in ['editor_document', 'canvas_item']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        from pydantic import ValidationError
        store, pid, session = project
        _, _, versions, payload = prepared(project)
        before = store.snapshot(pid)
        with pytest.raises(ValidationError, match='expectedVersions missing current versions'):
            send(store, pid, 'timeline.publishRender', session=session,
                 versions=[value for value in versions if value['objectType'] != omitted], **payload)
        assert store.snapshot(pid) == before


def test_atomic_text_save_and_publication_is_rejected_before_it_can_change_render_basis(project, tmp_path):
    from pydantic import ValidationError
    store, pid, session = project
    _, _, _, output, versions, payload = prepared_text(project, tmp_path)
    original = store.snapshot(pid).editorDocuments[0]
    changed = original.model_dump(mode='json'); changed['data']['overlays'][0]['text'] = 'B'
    before = store.snapshot(pid)
    with pytest.raises(ValidationError, match='union_tag_invalid'):
        send(store, pid, 'creation.batch', session=session, versions=versions, operations=[
            dict(type='timeline.publishRender', payload=payload),
            dict(type='editor.save', payload=dict(document=changed)),
        ])
    assert store.snapshot(pid) == before
    assert next(a for a in before.assets if a.id == output.id).provenance.source == 'upload'


def test_repeat_render_keeps_output_identity_and_versions(tmp_path_factory):
    for actor in ['ui', 'agent']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        check_repeat_render_keeps_output_identity_and_versions(project, actor)


def check_repeat_render_keeps_output_identity_and_versions(project, actor):
    from opendirector.application.creation.creation_history import CreationHistory
    from opendirector.domain.creation.commands import parse_command
    store, pid, session = project
    _, first, versions, payload = prepared(project)
    assert send(store, pid, 'timeline.publishRender', session=session, versions=versions, **payload).status == 'applied'
    before = store.snapshot(pid)
    target = before.canvasItems[-1]
    record = CreationToolAssets(store).import_file(pid, uuid4(), 'second-render.mp4', clip(color='red'), session,
                                                  provenance=AssetProvenance(source='upload'))
    second = CreationToolAssets(store).assets.get(pid, record['id'])
    source, editor = before.canvasItems[0], before.editorDocuments[0]
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='timeline.publishRender',
        expectedVersions=[ver('canvas_item', source), ver('editor_document', editor), ver('asset', second), ver('canvas_item', target)],
        payload={**payload, 'asset': asset_ref(second), 'expectedOutputRevision': target.revision}))
    receipt = store.execute(command, session=session, source=actor)
    assert receipt.status == 'applied', receipt
    snapshot = store.snapshot(pid)
    outputs = [item for item in snapshot.canvasItems if item.kind == 'video']
    assert len(outputs) == 1
    assert outputs[0].id == target.id
    assert outputs[0].binding.objectRef.assetId == second.id
    assert outputs[0].revision == target.revision + 1
    assert outputs[0].position == target.position
    assert snapshot.assets[-1].provenance.sourceItemId == source.id
    history = CreationHistory(store)
    listing = history.node_versions(pid, target.id)
    assert {row['asset'].id for row in listing['versions']} == {first.id, second.id}
    assert CreationProjects(LocalProjects(store.local.repository)).snapshot(pid) == snapshot
    assert store.execute(command, session=session, source=actor) == receipt

    restored = send(store, pid, 'canvas.applyVersion', session=session,
                    versions=listing['expectedVersions'], itemId=target.id, asset=asset_ref(first))
    assert restored.status == 'applied', restored
    assert store.snapshot(pid).canvasItems[-1].binding.objectRef.assetId == first.id


def test_repeat_render_respects_output_lock_and_revision(tmp_path_factory):
    for change in ['locked', 'stale']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        store, pid, session = project
        _, _, versions, payload = prepared(project)
        assert send(store, pid, 'timeline.publishRender', session=session, versions=versions, **payload).status == 'applied'
        target = store.snapshot(pid).canvasItems[-1]
        record = CreationToolAssets(store).import_file(pid, uuid4(), 'next-render.mp4', clip(color='red'), session,
                                                      provenance=AssetProvenance(source='upload'))
        output = CreationToolAssets(store).assets.get(pid, record['id'])
        assert send(store, pid, 'canvas.update', session=session, versions=[ver('canvas_item', target)],
                    itemId=target.id, **({'locked': True} if change == 'locked' else {'title': 'Renamed'})).status == 'applied'
        snapshot = store.snapshot(pid)
        expected = snapshot.canvasItems[-1] if change == 'locked' else target
        receipt = send(store, pid, 'timeline.publishRender', session=session,
            versions=[ver('canvas_item', snapshot.canvasItems[0]), ver('editor_document', snapshot.editorDocuments[0]),
                      ver('asset', output), ver('canvas_item', expected)],
            **{**payload, 'asset': asset_ref(output), 'expectedOutputRevision': expected.revision})
        assert receipt.status == 'rejected'
        assert store.snapshot(pid) == snapshot


# Creation timeline text

# Timed text contracts preserve frame timing and actual saved project history.


FIXTURES = Path(__file__).resolve().parents[2] / 'fixtures/timeline-text'
FONT = dict(assetId=str(UUID(int=87101)), revision=1, kind='file', fingerprint='sha256:'+'a'*64)


def data():
    return dict(fps=24,width=640,height=360,tracks=[dict(id='visual',kind='visual',title='',clips=[])],
        fonts=[dict(id='font',title='Fixture font',asset=FONT)],overlays=[dict(id='a',start=1,end=3,text='第一行\r\n第二行',x=.1,y=.82,maxWidth=.8,fontId='font',
        style=dict(fontSize=18,color='#FFFFFF',align='center',lineHeight=1.2,background=dict(color='#000000',opacity=.5,padding=4),stroke=dict(color='#000000',width=1)))])


def test_text_normalizes_line_endings_and_uses_half_open_frames_and_seconds():
    value=editors.TimelineData.model_validate(data())
    assert value.overlays[0].text == '第一行\n第二行'
    assert editors.timeline_text_frame_range(1,3,24) == (24,72)
    assert editors.timeline_text_frame_range(1/24,2/24,24) == (1,2)
    assert editors.timeline_duration(value) == 3
    changed=editors.TimelineData.model_validate({**data(),'fps':30})
    assert changed.overlays[0].start == 1 and changed.overlays[0].end == 3
    assert editors.timeline_duration(editors.TimelineData.model_validate({**data(),'overlays':[{**data()['overlays'][0],'start':2,'end':4}]})) == 4


def test_invalid_text_is_rejected_at_the_shared_contract():
    for change in ['duplicate','unknown_font','time','empty_frame','nan','color','bounds','blank','control','length','total','font_kind']:
        value=data(); overlay=value['overlays'][0]
        if change=='duplicate': value['overlays'] *= 2
        elif change=='unknown_font': overlay['fontId']='missing'
        elif change=='time': overlay['end']=1
        elif change=='empty_frame': overlay.update(start=.001,end=.002)
        elif change=='nan': overlay['x']=float('nan')
        elif change=='color': overlay['style']['color']='red'
        elif change=='bounds': overlay['maxWidth']=1
        elif change=='blank': overlay['text']=' \n '
        elif change=='control': overlay['text']='a\0b'
        elif change=='length': overlay['text']='字'*4097
        elif change=='total': value['overlays']=[{**overlay,'id':str(i),'text':'字'*4096} for i in range(49)]
        elif change=='font_kind': value['fonts'][0]['asset']={**FONT,'kind':'image'}
        with pytest.raises(ValidationError): editors.TimelineData.model_validate(value)


def test_unicode_limits_count_codepoints_and_empty_new_fields_are_omitted():
    value=data();value['overlays'][0]['text']='😀'*4096
    assert len(editors.TimelineData.model_validate(value).overlays[0].text)==4096
    old={k:v for k,v in value.items() if k not in ('fonts','overlays')}
    saved=editors.TimelineData.model_validate(old).model_dump(mode='json')
    assert 'fonts' not in saved and 'overlays' not in saved
    schema=editors.TimelineData.model_json_schema(mode='serialization')
    assert 'fonts' not in schema['required'] and 'overlays' not in schema['required']


def test_pre_text_commits_reopen_and_replay_without_rewriting_fingerprints(tmp_path):
    store=CreationProjects(LocalProjects(tmp_path)); target=store.root/'Timeline baseline'
    shutil.copytree(FIXTURES/'legacy-project',target)
    pid=UUID(int=87001)
    before={p.name:p.read_bytes() for p in (target/'commits').glob('*.json')}
    assert store.snapshot(pid).editorDocuments[0].data.fps==30
    for path in sorted((target/'commits').glob('*.json')):
        bundle=json.loads(path.read_text()); command=parse_command(bundle['command'])
        assert store.execute(command).model_dump(mode='json')==bundle['receipt']
    assert before=={p.name:p.read_bytes() for p in (target/'commits').glob('*.json')}

def test_saved_text_fonts_order_and_source_survive_restart_and_shared_editor_save(tmp_path_factory):
    for actor in ['ui', 'agent']:
        tmp_path = tmp_path_factory.mktemp('case')
        check_saved_text_fonts_order_and_source_survive_restart_and_shared_editor_save(tmp_path, actor)


def check_saved_text_fonts_order_and_source_survive_restart_and_shared_editor_save(tmp_path, actor):
    from uuid import uuid4

    from opendirector.application.creation.creation_canvas import asset_ref
    from opendirector.application.media_tools.creation_tool_assets import CreationToolAssets
    from opendirector.domain.creation.assets import AssetProvenance
    store=CreationProjects(LocalProjects(tmp_path));pid=uuid4();session=str(uuid4())
    def send(kind,payload,versions=()):
        return store.execute(parse_command(dict(commandId=uuid4(),projectId=pid,type=kind,payload=payload,expectedVersions=versions)),session=session if kind!='project.create' else None,source=actor)
    assert send('project.create',dict(name='Saved text')).status=='applied';store.open(pid,session)
    font=CreationToolAssets(store).import_file(pid,uuid4(),'Fixture.otf',(Path(__file__).parents[3]/'apps/web/public/fonts/NotoSansCJKsc-Regular.otf').read_bytes(),session,provenance=AssetProvenance(source='upload'))
    assert send('asset.writeText',dict(name='source.txt',text='原始正文')).status=='applied'
    snapshot=store.snapshot(pid);font_asset=next(a for a in snapshot.assets if str(a.id)==font['id']);source=snapshot.assets[-1]
    value=data();value['fonts'][0]['asset']=asset_ref(font_asset);value['overlays'][0]['sourceAsset']=asset_ref(source)
    value['overlays'].append({**value['overlays'][0],'id':'b','start':2,'end':4,'text':'Mixed 中英'})
    eid=uuid4();document=dict(id=eid,projectId=pid,kind='timeline',data=value)
    assert send('editor.create',dict(document=document)).status=='applied'
    doc=store.snapshot(pid).editorDocuments[0];document=doc.model_dump(mode='json');document['data']['overlays'][0]['text']='用户与 Agent 接续'
    receipt=send('editor.save',dict(document=document),[dict(objectType='editor_document',id=eid,revision=doc.revision)])
    assert receipt.status=='applied',receipt
    reopened=CreationProjects(LocalProjects(tmp_path));saved=reopened.snapshot(pid).editorDocuments[0]
    assert saved.revision==2
    assert [o.id for o in saved.data.overlays]==['a','b']
    assert saved.data.overlays[0].text=='用户与 Agent 接续'
    assert saved.data.overlays[0].sourceAsset==asset_ref(source)
    assert saved.data.fonts[0].asset==asset_ref(font_asset)
    assert saved.data.overlays[0].style.background.padding==4
    assert editors.timeline_duration(saved.data)==4
    assert reopened.receipt(pid,receipt.commandId)==receipt

def test_document_ids_counts_and_source_roles_are_bounded():
    for change in ['track_collision','clip_collision','font_duplicate','font_limit','overlay_limit','style_limit','source_kind']:
        value=data(); overlay=value['overlays'][0]
        if change=='track_collision': overlay['id']='visual'
        elif change=='clip_collision':
            image={**FONT,'kind':'image'}
            value['tracks'][0]['clips']=[dict(id='a',inPoint=0,outPoint=1,resource=dict(asset=image,title='Image'))]
        elif change=='font_duplicate':value['fonts']*=2
        elif change=='font_limit':value['fonts']=[{**value['fonts'][0],'id':f'font-{i}'} for i in range(17)]
        elif change=='overlay_limit':value['overlays']=[{**overlay,'id':f'text-{i}'} for i in range(2001)]
        elif change=='style_limit':overlay['style']['background']['padding']=129
        elif change=='source_kind':overlay['sourceAsset']=FONT
        with pytest.raises(ValidationError):editors.TimelineData.model_validate(value)


# Timeline source connections

# Agent timeline creates retain unique canvas-node provenance (issue #117).


def _clip(asset, clip_id, *, start=None):
    clip = dict(id=clip_id, resource=dict(asset=asset_ref(asset), title=asset.name),
                inPoint=0, outPoint=asset.metadata.durationSeconds or 5)
    if asset.kind == 'audio' or start is not None:
        clip['start'] = 0 if start is None else start
    return clip


def _timeline(pid, clips, *, audio=False, connections=None):
    visual = [] if audio else clips
    tracks = [dict(id='visual', kind='visual', title='Visual', clips=visual)]
    if audio:
        tracks.append(dict(id='audio', kind='audio', title='Audio', clips=clips))
    document = dict(id=uuid4(), projectId=pid, kind='timeline',
                    data=dict(fps=30, width=1920, height=1080, tracks=tracks))
    if connections is not None:
        document['inputConnections'] = connections
    return document


def _create(store, pid, session, document, sources=()):
    item_id = uuid4()
    receipt = send(store, pid, 'creation.batch', session=session,
                   versions=[ver('canvas_item', source) for source in sources],
                   operations=[
                       dict(type='editor.create', payload=dict(document=document)),
                       dict(type='canvas.show', payload=dict(item=dict(
                           id=item_id, projectId=pid, kind='timeline',
                           binding=dict(role='editor', objectRef=dict(
                               id=document['id'], kind='timeline'))))),
                   ])
    assert receipt.status == 'applied', receipt
    return item_id


def _reopen(store, pid):
    return CreationProjects(LocalProjects(store.local.repository)).snapshot(pid)


def _connections(snapshot, document_id):
    doc = next(doc for doc in snapshot.editorDocuments if doc.id == document_id)
    return doc, list(doc.inputConnections)


def test_agent_create_with_clip_assets_keeps_unique_visible_source_connections(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_agent_create_with_clip_assets_keeps_unique_visible_source_connections(project, tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_same_asset_on_two_visible_nodes_is_not_guessed(project, tmp_path)


def check_agent_create_with_clip_assets_keeps_unique_visible_source_connections(project, tmp_path):
    store, pid, session = project
    first_source, first = upload_source(project, tmp_path, 'video', seconds=1)
    second_source, second = upload_source(project, tmp_path, 'video', seconds=2, color='red')
    document = _timeline(pid, [_clip(first, 'shot-a'), _clip(second, 'shot-b')])
    assert document.get('inputConnections', []) in ([], None)
    _create(store, pid, session, document, [first_source, second_source])

    restored, connections = _connections(_reopen(store, pid), document['id'])
    assert [(c.slotId, c.sourceId, c.asset.assetId) for c in connections] == [
        ('shot-a', first_source.id, first.id),
        ('shot-b', second_source.id, second.id),
    ]
    clips = [clip for track in restored.data.tracks for clip in track.clips]
    assert [clip.id for clip in clips] == ['shot-a', 'shot-b']
    assert [clip.inPoint for clip in clips] == [0, 0]
    assert [clip.outPoint for clip in clips] == [first.metadata.durationSeconds, second.metadata.durationSeconds]
    assert [clip.resource.asset.assetId for clip in clips] == [first.id, second.id]


def test_dubbed_video_shared_with_a_video_node_is_not_auto_connected(project):
    store, pid, session = project
    assets = CreationToolAssets(store)
    record = assets.import_file(pid, uuid4(), 'dubbed.mp4', clip(), session,
                                provenance=AssetProvenance(source='imported', importedFrom='generated'))
    asset = assets.assets.get(pid, record['id'])
    spec_id = uuid4()
    receipt = send(store, pid, 'creation.batch', session=session, operations=[
        dict(type='generationSpec.create', payload=dict(spec=dict(
            id=spec_id, projectId=pid, kind='audio', purpose='generation',
            parameters=dict(taskType='dubbing', targetLanguage='en')))),
        dict(type='canvas.show', payload=dict(item=dict(id=uuid4(), projectId=pid, kind='audio',
            binding=dict(role='generation', objectRef=dict(id=spec_id), materialOverride=asset_ref(asset))))),
        dict(type='canvas.show', payload=dict(item=dict(id=uuid4(), projectId=pid, kind='video',
            binding=dict(role='material', objectRef=asset_ref(asset))))),
    ])
    assert receipt.status == 'applied', receipt
    document = _timeline(pid, [_clip(asset, 'shot')])
    _create(store, pid, session, document, store.snapshot(pid).canvasItems)
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert connections == []


def check_same_asset_on_two_visible_nodes_is_not_guessed(project, tmp_path):
    store, pid, session = project
    source, asset = upload_source(project, tmp_path, 'video')
    duplicate_id = uuid4()
    assert send(store, pid, 'canvas.show', session=session, item=dict(
        id=duplicate_id, projectId=pid, kind='video',
        binding=dict(role='material', objectRef=asset_ref(asset)))).status == 'applied'
    document = _timeline(pid, [_clip(asset, 'shot')])
    _create(store, pid, session, document, [source])
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert connections == []


def _import_video(project, tmp_path, name, color='green', seconds=1):
    import subprocess

    from test_creation_assets import import_asset
    path = tmp_path / name
    subprocess.run(['ffmpeg', '-v', 'error', '-f', 'lavfi', '-i',
                    f'color=c={color}:s=16x16:r=1', '-t', str(seconds),
                    '-pix_fmt', 'yuv420p', str(path)], check=True)
    asset, _, _ = import_asset(project, name, path.read_bytes())
    return asset


def test_imported_asset_without_canvas_node_stays_unconnected(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_imported_asset_without_canvas_node_stays_unconnected(project, tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_mixed_unique_source_and_external_asset_only_binds_the_unique_node(project, tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_hidden_only_source_is_not_bound(project, tmp_path)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    check_same_batch_can_show_unique_source_after_editor_create(project, tmp_path)


def check_imported_asset_without_canvas_node_stays_unconnected(project, tmp_path):
    store, pid, session = project
    source, _ = upload_source(project, tmp_path, 'video', seconds=1)
    orphan = _import_video(project, tmp_path, 'imported.mp4')
    document = _timeline(pid, [_clip(orphan, 'imported')])
    _create(store, pid, session, document, [source])
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert connections == []


def check_mixed_unique_source_and_external_asset_only_binds_the_unique_node(project, tmp_path):
    store, pid, session = project
    source, visible = upload_source(project, tmp_path, 'video', seconds=1)
    external = _import_video(project, tmp_path, 'external.mp4', color='green', seconds=2)
    document = _timeline(pid, [_clip(visible, 'from-node'), _clip(external, 'external')])
    _create(store, pid, session, document, [source])
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert [(c.slotId, c.sourceId, c.asset.assetId) for c in connections] == [
        ('from-node', source.id, visible.id),
    ]


def test_explicit_input_connections_keep_ids_and_are_not_replaced(project, tmp_path):
    store, pid, session = project
    source, asset = upload_source(project, tmp_path, 'video')
    connection_id = uuid4()
    document = _timeline(pid, [_clip(asset, 'shot')], connections=[
        dict(id=connection_id, sourceId=source.id, slotId='shot', asset=asset_ref(asset)),
    ])
    _create(store, pid, session, document, [source])
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert len(connections) == 1
    assert connections[0].id == connection_id
    assert connections[0].sourceId == source.id


def test_save_binds_only_newly_added_clips(project, tmp_path):
    store, pid, session = project
    first_source, first = upload_source(project, tmp_path, 'video', seconds=1, color='blue')
    second_source, second = upload_source(project, tmp_path, 'video', seconds=2, color='red')
    document = _timeline(pid, [_clip(first, 'existing')])
    # Create without auto-binding by also showing a duplicate of the first asset,
    # then hide the duplicate so a later unique match exists for the new clip only.
    duplicate_id = uuid4()
    assert send(store, pid, 'canvas.show', session=session, item=dict(
        id=duplicate_id, projectId=pid, kind='video',
        binding=dict(role='material', objectRef=asset_ref(first)))).status == 'applied'
    _create(store, pid, session, document, [first_source])
    _, initial = _connections(store.snapshot(pid), document['id'])
    assert initial == []
    duplicate = next(item for item in store.snapshot(pid).canvasItems if item.id == duplicate_id)
    assert send(store, pid, 'canvas.hide', session=session,
                versions=[ver('canvas_item', duplicate)], itemId=duplicate_id).status == 'applied'

    current = store.snapshot(pid).editorDocuments[-1]
    changed = current.model_dump(mode='json')
    changed['data']['tracks'][0]['clips'].append(_clip(second, 'added'))
    receipt = send(store, pid, 'editor.save', session=session,
                   versions=[ver('editor_document', current)], document=changed)
    assert receipt.status == 'applied', receipt
    restored, connections = _connections(_reopen(store, pid), document['id'])
    assert [(c.slotId, c.sourceId) for c in connections] == [('added', second_source.id)]
    assert [clip.id for track in restored.data.tracks for clip in track.clips] == ['existing', 'added']


def check_hidden_only_source_is_not_bound(project, tmp_path):
    store, pid, session = project
    source, asset = upload_source(project, tmp_path, 'video')
    assert send(store, pid, 'canvas.hide', session=session,
                versions=[ver('canvas_item', source)], itemId=source.id).status == 'applied'
    document = _timeline(pid, [_clip(asset, 'shot')])
    hidden = next(item for item in store.snapshot(pid).canvasItems if item.id == source.id)
    _create(store, pid, session, document, [hidden])
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert connections == []


def check_same_batch_can_show_unique_source_after_editor_create(project, tmp_path):
    store, pid, session = project
    asset = _import_video(project, tmp_path, 'batch.mp4')
    source_id = uuid4()
    document = _timeline(pid, [_clip(asset, 'shot')])
    timeline_item = uuid4()
    receipt = send(store, pid, 'creation.batch', session=session, operations=[
        dict(type='editor.create', payload=dict(document=document)),
        dict(type='canvas.show', payload=dict(item=dict(
            id=timeline_item, projectId=pid, kind='timeline',
            binding=dict(role='editor', objectRef=dict(id=document['id'], kind='timeline'))))),
        dict(type='canvas.show', payload=dict(item=dict(
            id=source_id, projectId=pid, kind='video',
            binding=dict(role='material', objectRef=asset_ref(asset))))),
    ])
    assert receipt.status == 'applied', receipt
    _, connections = _connections(_reopen(store, pid), document['id'])
    assert [(c.slotId, c.sourceId, c.asset.assetId) for c in connections] == [
        ('shot', source_id, asset.id),
    ]
