from test_creation_canvas_service import make_project_case
import asyncio
from io import BytesIO
from uuid import UUID, uuid4

import pytest
from opendirector.application.creation.creation_canvas import asset_ref, current_asset
from opendirector.application.creation.creation_generation import CreationGeneration
from opendirector.application.creation.creation_history import CreationHistory
from opendirector.application.library.creation_assets import CreationAssets
from opendirector.domain.creation.commands import parse_command
from opendirector.domain.creation.editors import ImageCropOptions
from opendirector.infrastructure.creation_projects import CreationProjects
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector.infrastructure.model_configs import ModelConfigs
from PIL import Image
from project_paths import project_dir
from test_creation_canvas_service import media, project, send, ver
from test_creation_generation_service import Provider, anyio_backend
from test_creation_node_versions import versions

pytestmark = pytest.mark.cpu


# Creation image edits

# Generated image -> published layers -> reopen, selection and race protection.


def png(color):
    out = BytesIO()
    Image.new('RGB', (64, 64), color).save(out, 'PNG')
    return out.getvalue()


class ImageProvider(Provider):
    async def generate(self, config, task, submitted):
        self.calls.append(task)
        self.started.set()
        await self.finish.wait()
        return 'png', png('purple')


async def generated(project):
    store, pid, session = project
    provider = ImageProvider()
    configs = ModelConfigs(store.local.repository)
    config = configs.save('image', 'http://127.0.0.1:12345/v1', 'test-image', '',
        connection_type='self_hosted', protocol='openai', auth_mode='none')
    runner = CreationGeneration(store, configs, provider)
    item, spec = media(project, 'image')
    assert send(store, pid, 'generationSpec.update', session=session, versions=[ver('generation_spec', spec)],
        spec=spec.model_copy(update={'prompt': 'A purple square', 'modelConfigId': UUID(config['id'])})).status == 'applied'
    provider.finish.set()
    await submit(project, runner)
    await asyncio.gather(*(j.future for j in list(runner.jobs.values())))
    assert store.snapshot(pid).jobs[0].status == 'succeeded'
    return runner, provider


async def submit(project, runner):
    store, pid, session = project
    before = store.snapshot(pid)
    spec, item = before.generationSpecs[0], before.canvasItems[0]
    command = parse_command(dict(commandId=uuid4(), projectId=pid, type='generation.submit', expectedVersions=versions(before),
        payload=dict(specId=spec.id, expectedSpecRevision=spec.revision, originItemId=item.id)))
    assert (await runner.execute(command, session=session)).status == 'accepted'


def edit_command(project, *, color='red'):
    store, pid, session = project
    assets = CreationAssets(store)
    handle = uuid4()
    writer = assets.uploads.begin(pid, handle, session, 'edited.png')
    writer.write(png(color))
    writer.finish()
    assert send(store, pid, 'asset.import', session=session, uploadHandle=handle, name='edited.png', expectedKind='image').status == 'applied'
    before = store.snapshot(pid)
    item = before.canvasItems[0]
    source = current_asset(before, item)
    output = before.assets[-1]
    old = before.editorDocuments[0] if before.editorDocuments else None
    document = old.model_dump(mode='json') if old else dict(id=uuid4(), projectId=pid, kind='layers', data=dict(width=64, height=64, layers=[
        dict(id='original', name='Original', width=64, height=64,
            content=dict(kind='image', width=64, height=64, asset=asset_ref(source)))]))
    document['data']['background'] = '#ff0000' if color == 'red' else '#0000ff'
    operations = [dict(type='editor.save' if old else 'editor.create', payload=dict(document=document))]
    if not item.editors:
        operations.append(dict(type='canvas.attachEditor', payload=dict(itemId=item.id, editorId=document['id'])))
    operations.append(dict(type='canvas.applyEdit', payload=dict(itemId=item.id, editorId=document['id'], source=asset_ref(source), asset=asset_ref(output))))
    return parse_command(dict(commandId=uuid4(), projectId=pid, type='creation.batch', expectedVersions=versions(before), payload=dict(operations=operations)))


@pytest.mark.anyio
async def test_generated_image_edit_roundtrip_replay_selection_and_undo(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_generated_image_edit_roundtrip_replay_selection_and_undo(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_pending_generation_cannot_replace_a_later_image_edit(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_stale_locked_or_reused_edit_is_rejected_atomically(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_direct_edit_requires_document_version_and_available_output(project)


async def check_generated_image_edit_roundtrip_replay_selection_and_undo(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        original = store.snapshot(pid)
        command = edit_command(project)
        receipt = store.execute(command, session=session)
        assert receipt.status == 'applied', receipt
        assert store.execute(command, session=session) == receipt
        after = store.snapshot(pid)
        item = after.canvasItems[0]
        output = current_asset(after, item)
        assert item.binding.role == 'generation'
        assert after.jobs == original.jobs and after.results == original.results
        assert after.generationSpecs == original.generationSpecs
        assert output.provenance.source == 'edited'
        assert output.provenance.sources[0].assetId == original.assets[0].id
        assert output.provenance.editorRevision == after.editorDocuments[0].revision == 1
        restarted = CreationProjects(LocalProjects(store.local.repository))
        assert restarted.snapshot(pid) == after
        second = edit_command(project, color='blue')
        assert store.execute(second, session=session).status == 'applied'
        again = store.snapshot(pid)
        assert current_asset(again, again.canvasItems[0]).provenance.editorRevision == 2
        assert again.editorDocuments[0].id == after.editorDocuments[0].id
        selected = send(store, pid, 'result.select', session=session, versions=versions(again), specId=again.generationSpecs[0].id, resultId=original.results[0].id)
        assert selected.status == 'applied', selected
        chosen = store.snapshot(pid)
        assert current_asset(chosen, chosen.canvasItems[0]).id == original.assets[0].id
        assert not chosen.canvasItems[0].editors
        assert send(store, pid, 'history.undo', session=session, versions=versions(chosen), targetCommandId=selected.commandId).status == 'applied'
        undone = store.snapshot(pid)
        assert undone.canvasItems[0].editors == again.canvasItems[0].editors
        assert current_asset(undone, undone.canvasItems[0]).id == current_asset(again, again.canvasItems[0]).id
        # Explicit historical adoption restores the matching editable structure.
        restored = send(store, pid, 'canvas.applyVersion', session=session, versions=versions(undone),
            itemId=item.id, asset=asset_ref(output))
        assert restored.status == 'applied', restored
        historical = store.snapshot(pid)
        assert current_asset(historical, historical.canvasItems[0]).id == output.id
        assert historical.editorDocuments[0].data == after.editorDocuments[0].data
        assert historical.jobs == original.jobs and historical.results == original.results
    finally:
        await runner.close()


async def check_pending_generation_cannot_replace_a_later_image_edit(project):
    store, pid, session = project
    runner, provider = await generated(project)
    try:
        provider.finish.clear()
        provider.started.clear()
        await submit(project, runner)
        await provider.started.wait()
        command = edit_command(project)
        receipt = store.execute(command, session=session)
        assert receipt.status == 'applied', receipt
        edited = store.snapshot(pid)
        provider.finish.set()
        await asyncio.gather(*(j.future for j in list(runner.jobs.values())))
        after = store.snapshot(pid)
        assert after.jobs[-1].status == 'succeeded' and not after.jobs[-1].adopted
        assert current_asset(after, after.canvasItems[0]).id == current_asset(edited, edited.canvasItems[0]).id
        assert after.canvasItems[0].editors == edited.canvasItems[0].editors
    finally:
        provider.finish.set()
        await runner.close()


async def check_stale_locked_or_reused_edit_is_rejected_atomically(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        command = edit_command(project)
        before = store.snapshot(pid)
        item = before.canvasItems[0]
        # Plain replacement remains forbidden for generation nodes.
        assert send(store, pid, 'canvas.materialize', session=session, versions=versions(before), itemId=item.id,
            asset=asset_ref(before.assets[-1]), discardGenerationDraft=True).status == 'rejected'
        assert send(store, pid, 'canvas.update', session=session, versions=versions(before), itemId=item.id, locked=True).status == 'applied'
        locked = store.snapshot(pid)
        assert store.execute(command, session=session).status == 'rejected'
        fresh = parse_command({**command.model_dump(), 'commandId': uuid4(), 'expectedVersions': versions(locked)})
        assert store.execute(fresh, session=session).status == 'rejected'
        assert store.snapshot(pid) == locked
        assert send(store, pid, 'canvas.update', session=session, versions=versions(locked), itemId=item.id, locked=False).status == 'applied'
        fresh = parse_command({**command.model_dump(), 'commandId': uuid4(), 'expectedVersions': versions(store.snapshot(pid))})
        assert store.execute(fresh, session=session).status == 'applied'
        published = store.snapshot(pid)
        reused = parse_command({**fresh.model_dump(), 'commandId': uuid4(), 'expectedVersions': versions(published)})
        assert store.execute(reused, session=session).status == 'rejected'
        assert store.snapshot(pid) == published
    finally:
        await runner.close()


async def check_direct_edit_requires_document_version_and_available_output(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        batch = edit_command(project)
        operations = batch.payload.operations
        assert send(store, pid, 'creation.batch', session=session, versions=versions(store.snapshot(pid)),
            operations=[op.model_dump() for op in operations[:-1]]).status == 'applied'
        before = store.snapshot(pid)
        payload = operations[-1].payload
        with pytest.raises(ValueError):
            parse_command(dict(commandId=uuid4(), projectId=pid, type='canvas.applyEdit',
                expectedVersions=[v for v in versions(before) if v['objectType'] != 'editor_document'],
                payload=payload.model_dump()))
        wrong_source = {**payload.model_dump(), 'source': payload.asset}
        assert send(store, pid, 'canvas.applyEdit', session=session, versions=versions(before), **wrong_source).status == 'rejected'
        assert store.snapshot(pid) == before
        # Missing output files are rejected without publishing or changing provenance.
        asset = next(a for a in before.assets if a.id == payload.asset.assetId)
        stream, _ = CreationAssets(store).open_media(pid, asset.id)
        path = project_dir(store, pid) / asset.path
        stream.close()
        content = path.read_bytes()
        path.unlink()
        rejected = send(store, pid, 'canvas.applyEdit', session=session, versions=versions(before), **payload.model_dump())
        assert rejected.status == 'rejected'
        assert store.snapshot(pid) == before
        path.write_bytes(content)
        applied = send(store, pid, 'canvas.applyEdit', session=session, versions=versions(before), **payload.model_dump())
        assert applied.status == 'applied', applied
    finally:
        await runner.close()

@pytest.mark.anyio
async def test_hidden_result_edit_rechecks_original_version_and_current_parent_lock_on_save(tmp_path_factory):
    for changed in ['parent_lock', 'item_revision']:
        tmp_path = tmp_path_factory.mktemp('case')
        project = make_project_case(tmp_path)
        await check_hidden_result_edit_rechecks_original_version_and_current_parent_lock_on_save(project, changed)


async def check_hidden_result_edit_rechecks_original_version_and_current_parent_lock_on_save(project, changed):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        item_id = store.snapshot(pid).canvasItems[0].id
        parent_id = uuid4()
        assert send(store, pid, 'creation.batch', session=session, versions=versions(store.snapshot(pid)), operations=[
            dict(type='canvas.show', payload=dict(item=dict(id=parent_id, kind='group', projectId=pid))),
            dict(type='canvas.update', payload=dict(itemId=item_id, parentId=parent_id)),
            dict(type='canvas.hide', payload=dict(itemId=item_id)),
            dict(type='canvas.hide', payload=dict(itemId=parent_id)),
        ]).status == 'applied'
        edit = edit_command(project)
        # The modal pins its item and asset versions; the ancestor is checked by
        # the service at commit even though its version is absent from the draft.
        edit = parse_command({**edit.model_dump(), 'expectedVersions':
                              [v for v in edit.expectedVersions if v.id != parent_id]})
        patch = dict(itemId=parent_id, locked=True) if changed == 'parent_lock' else dict(itemId=item_id, title='Renamed')
        assert send(store, pid, 'canvas.update', session=session, versions=versions(store.snapshot(pid)), **patch).status == 'applied'
        before = store.snapshot(pid)
        receipt = store.execute(edit, session=session)
        assert receipt.status == 'rejected'
        assert receipt.issues[0].code == ('role_restricted' if changed == 'parent_lock' else 'revision_conflict')
        assert store.snapshot(pid) == before
        assert all(not item.visible for item in before.canvasItems)
        assert not before.editorDocuments
    finally:
        await runner.close()


# Creation crop

# Crop documents and copies preserve source identities and independent edits.


def crop_command(project, item_id, *, brightness=125):
    store, pid, session = project
    assets = CreationAssets(store)
    handle = uuid4()
    writer = assets.uploads.begin(pid, handle, session, 'crop.png')
    writer.write(png('red' if brightness == 125 else 'blue'))
    writer.finish()
    assert send(store, pid, 'asset.import', session=session, uploadHandle=handle, name='crop.png', expectedKind='image').status == 'applied'
    snapshot = store.snapshot(pid)
    item = next(i for i in snapshot.canvasItems if i.id == item_id)
    source = current_asset(snapshot, item)
    attached = next((r for r in item.editors if r.kind == 'image_crop'), None)
    old = next((d for d in snapshot.editorDocuments if attached and d.id == attached.id), None)
    doc = dict(id=old.id if old else uuid4(), revision=old.revision if old else 1, projectId=pid, kind='image_crop',
        data=dict(source=old.data.source if old else asset_ref(source), width=64, height=64,
            options=ImageCropOptions(rotation=90, brightness=brightness).model_dump()))
    operations = [dict(type='editor.save' if old else 'editor.create', payload=dict(document=doc))]
    if not attached:
        operations.append(dict(type='canvas.attachEditor', payload=dict(itemId=item.id, editorId=doc['id'])))
    operations.append(dict(type='canvas.applyEdit', payload=dict(itemId=item.id, editorId=doc['id'], source=asset_ref(source), asset=asset_ref(snapshot.assets[-1]))))
    return parse_command(dict(commandId=uuid4(), projectId=pid, type='creation.batch', expectedVersions=versions(snapshot), payload=dict(operations=operations)))


@pytest.mark.anyio
async def test_crop_reopen_recrop_history_and_result_selection(tmp_path_factory):
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_crop_reopen_recrop_history_and_result_selection(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_copied_generation_and_crop_documents_are_independent(project)
    tmp_path = tmp_path_factory.mktemp('case')
    project = make_project_case(tmp_path)
    await check_crop_rejects_unrelated_source_and_false_geometry_atomically(project)


async def check_crop_reopen_recrop_history_and_result_selection(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        original = store.snapshot(pid)
        item = original.canvasItems[0]
        command = crop_command(project, item.id)
        receipt = store.execute(command, session=session)
        assert receipt.status == 'applied', receipt
        assert store.execute(command, session=session) == receipt
        first = store.snapshot(pid)
        assert first.editorDocuments[0].data.source.assetId == original.assets[0].id
        assert first.editorDocuments[0].data.options.brightness == 125
        restarted = CreationProjects(LocalProjects(store.local.repository))
        assert restarted.snapshot(pid) == first
        again = crop_command(project, item.id, brightness=150)
        assert store.execute(again, session=session).status == 'applied'
        second = store.snapshot(pid)
        assert second.editorDocuments[0].id == first.editorDocuments[0].id
        assert second.editorDocuments[0].revision == 2
        assert second.editorDocuments[0].data.source == first.editorDocuments[0].data.source
        assert second.jobs == original.jobs and second.results == original.results
        assert not CreationHistory(store).delete_preview(pid, [original.assets[0].id])['canDelete']
        first_output = current_asset(first, first.canvasItems[0])
        restored = send(store, pid, 'canvas.applyVersion', session=session, versions=versions(second), itemId=item.id, asset=asset_ref(first_output))
        assert restored.status == 'applied', restored
        historical = store.snapshot(pid)
        assert historical.editorDocuments[0].data.options.brightness == 125
        assert historical.canvasItems[0].editors[0].kind == 'image_crop'
        assert send(store, pid, 'result.select', session=session, versions=versions(historical), specId=original.generationSpecs[0].id, resultId=original.results[0].id).status == 'applied'
        selected = store.snapshot(pid)
        assert not selected.canvasItems[0].editors
        assert current_asset(selected, selected.canvasItems[0]).id == original.assets[0].id
    finally:
        await runner.close()


async def check_copied_generation_and_crop_documents_are_independent(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        before = store.snapshot(pid)
        spec_id, copy_id = uuid4(), uuid4()
        spec = before.generationSpecs[0].model_dump(mode='json')
        spec.update(id=str(spec_id), revision=1, currentResultId=None)
        image = before.canvasItems[0].model_dump(mode='json')
        image.update(id=str(copy_id), revision=1,
            binding=dict(role='generation', objectRef=dict(objectType='generation_spec', id=spec_id), materialOverride=asset_ref(before.assets[0])))
        assert send(store, pid, 'creation.batch', session=session, operations=[
            dict(type='generationSpec.create', payload=dict(spec=spec)),
            dict(type='canvas.show', payload=dict(item=image))]).status == 'applied'
        copied = store.snapshot(pid)
        assert current_asset(copied, copied.canvasItems[-1]).id == before.assets[0].id
        assert copied.jobs == before.jobs and copied.results == before.results
        assert store.execute(crop_command(project, copy_id), session=session).status == 'applied'
        edited = store.snapshot(pid)
        assert edited.canvasItems[0] == before.canvasItems[0]
        assert edited.generationSpecs[0] == before.generationSpecs[0]
        assert current_asset(edited, edited.canvasItems[-1]).id != before.assets[0].id
        assert edited.generationSpecs[-1].currentResultId is None
        # A copy may submit its own future generation; it does not borrow a Job.
        copied_spec = next(s for s in edited.generationSpecs if s.id == spec_id)
        submitted = parse_command(dict(commandId=uuid4(), projectId=pid, type='generation.submit',
            expectedVersions=versions(edited), payload=dict(specId=spec_id,
                expectedSpecRevision=copied_spec.revision, originItemId=copy_id)))
        assert (await runner.execute(submitted, session=session)).status == 'accepted'
        await asyncio.gather(*(j.future for j in list(runner.jobs.values())))
        completed = store.snapshot(pid)
        new_job = next(j for j in completed.jobs if j.originItemId == copy_id)
        assert new_job.status == 'succeeded' and new_job.adopted
        assert completed.canvasItems[0] == before.canvasItems[0]
        assert completed.jobs[0] == before.jobs[0]
        assert not next(i for i in completed.canvasItems if i.id == copy_id).editors
    finally:
        await runner.close()


async def check_crop_rejects_unrelated_source_and_false_geometry_atomically(project):
    store, pid, session = project
    runner, _ = await generated(project)
    try:
        command = crop_command(project, store.snapshot(pid).canvasItems[0].id)
        before = store.snapshot(pid)
        for invalid in ('source', 'width'):
            raw = command.model_dump(mode='json')
            raw['commandId'] = str(uuid4())
            doc = raw['payload']['operations'][0]['payload']['document']['data']
            doc[invalid] = asset_ref(before.assets[-1]).model_dump(mode='json') if invalid == 'source' else 63
            receipt = store.execute(parse_command(raw), session=session)
            assert receipt.status == 'rejected', receipt
            assert store.snapshot(pid) == before
    finally:
        await runner.close()


def test_crop_dimensions_follow_rotation_ratio_and_zoom():
    for options, expected in [
        (dict(rotation=90, aspect='4:3'), (240, 180)),
        (dict(rotation=90, aspect='9:16'), (180, 320)),
        (dict(aspect='free', freeWidth=25, freeHeight=50), (80, 120)),
        (dict(aspect='1:1', zoom=200), (120, 120)),
    ]:
        assert ImageCropOptions(**options).output_size(320, 240) == expected
