import json
from pathlib import Path
from types import SimpleNamespace as NS
from uuid import UUID, uuid4, uuid5

from fastapi.testclient import TestClient
import pytest

from opendirector.agent.canvas_links import (
    canvas_link_guide,
    canvas_link_rule,
    canvas_links_for_text,
    format_canvas_link,
    link_targets,
    resolve_canvas_link,
    with_canvas_links,
)
from opendirector.infrastructure.local_projects import LocalProjects
from opendirector_api.main import create_app
from opendirector_api import agent


def asset(asset_id, name, *, kind='text', run=None):
    return NS(id=asset_id, name=name, kind=kind, path=f'assets/{asset_id}',
              provenance=NS(source='generated', agentRunId=run))


def node(node_id, *, kind='text', title='', visible=True, asset_id=None,
         parent_id=None):
    binding = NS(role='material', objectRef=NS(assetId=asset_id)) if asset_id else NS(role='empty')
    return NS(id=node_id, kind=kind, title=title, visible=visible,
              parentId=parent_id, position=NS(x=0, y=0), binding=binding)


def snapshot(*, project_id=None, assets=(), nodes=()):
    return NS(project=NS(id=project_id or uuid4()), assets=tuple(assets), canvasItems=tuple(nodes))


def test_relative_link_uses_the_turn_provenance_and_never_picks_an_unrelated_duplicate():
    turn, other = uuid4(), uuid4()
    current = asset(uuid4(), 'notes.md', run=turn)
    unrelated = asset(uuid4(), 'notes.md', run=other)
    item = node(uuid4(), title='Finished note', asset_id=current.id)
    project = snapshot(assets=[current, unrelated], nodes=[item])

    resolved = resolve_canvas_link('notes.md', project, turn)
    assert resolved == {'target': 'notes.md', 'status': 'focused',
                        'nodeId': str(item.id), 'kind': 'text'}


    assert resolve_canvas_link('notes.md', project)['status'] == 'ambiguous'


def test_directory_qualified_link_focuses_its_directory_and_never_a_basename_duplicate():
    turn, other = uuid4(), uuid4()
    first_asset = asset(uuid4(), 'folder1/notes.md', run=other)
    second_asset = asset(uuid4(), 'folder2/notes.md', run=turn)
    first = node(uuid4(), title='Folder 1 note', asset_id=first_asset.id)
    second = node(uuid4(), title='Folder 2 note', asset_id=second_asset.id)
    project = snapshot(assets=[first_asset, second_asset], nodes=[first, second])


    resolved = resolve_canvas_link('folder1/notes.md', project, turn)
    assert resolved['nodeId'] == str(first.id)


    assert resolve_canvas_link('folder3/notes.md', project, turn)['status'] == 'missing'


def test_unique_asset_resolves_by_name_regardless_of_turn_provenance():
    turn = uuid4()

    imported = asset(uuid4(), 'notes.md')
    imported_item = node(uuid4(), title='Imported note', asset_id=imported.id)
    project = snapshot(assets=[imported], nodes=[imported_item])
    assert resolve_canvas_link('notes.md', project, turn)['nodeId'] == str(imported_item.id)


    earlier = asset(uuid4(), 'notes.md', run=uuid4())
    earlier_item = node(uuid4(), title='Earlier note', asset_id=earlier.id)
    project = snapshot(assets=[earlier], nodes=[earlier_item])
    assert resolve_canvas_link('notes.md', project, turn)['nodeId'] == str(earlier_item.id)


def test_missing_malformed_and_external_targets_are_typed_and_never_raise():
    project = snapshot()
    for target in ('', '   ', 'unknown.mp4', 'javascript:alert(1)',
                   'data:text/plain,hello', 'file:///etc/passwd',
                   '#section', '?query', '../../etc/passwd', 'canvas:not-a-uuid',
                   'project:not-a-uuid/canvas:also-bad', 'project:missing'):
        result = resolve_canvas_link(target, project)
        assert result['status'] in {'missing', 'external'}
        assert set(result) >= {'target', 'status'}
    assert resolve_canvas_link('https://example.test/a', project) == {
        'target': 'https://example.test/a', 'status': 'external'}
    assert link_targets('plain text without links') == []


def test_hidden_materialize_ambiguous_and_explicit_nodes():
    hidden = node(uuid4(), title='Old wording', visible=False)
    unplaced = asset(uuid4(), 'draft.md')
    shared = asset(uuid4(), 'shared.mp4', kind='video')
    first = node(uuid4(), kind='video', title='Take 1', asset_id=shared.id)
    second = node(uuid4(), kind='video', title='Take 2', asset_id=shared.id)
    project = snapshot(assets=[unplaced, shared], nodes=[hidden, first, second])

    revealed = resolve_canvas_link(f'canvas:{hidden.id}', project)
    assert revealed['status'] == 'hidden' and revealed['action'] == 'reveal'

    materialize = resolve_canvas_link('draft.md', project)
    assert materialize['status'] == 'materialize'
    assert materialize['assetId'] == str(unplaced.id)
    assert materialize['action'] == 'materialize'

    ambiguous = resolve_canvas_link('shared.mp4', project)
    assert ambiguous['status'] == 'ambiguous'
    assert {candidate['nodeId'] for candidate in ambiguous['candidates'] if 'nodeId' in candidate} == {
        str(first.id), str(second.id)}
    assert all('assetId' not in candidate for candidate in ambiguous['candidates'])

    explicit = resolve_canvas_link(f'node:{first.id}', project)
    assert explicit['status'] == 'focused' and explicit['nodeId'] == str(first.id)
    assert resolve_canvas_link(f'canvas:{uuid4()}', project)['status'] == 'missing'


def test_cross_project_targets_report_the_destination_project():
    foreign_project = uuid4()
    item = node(uuid4())
    project = snapshot(nodes=[item])
    target = format_canvas_link(str(item.id), str(foreign_project))
    resolved = resolve_canvas_link(target, project)
    assert resolved['status'] == 'cross-project'
    assert resolved['projectId'] == str(foreign_project)
    assert resolved['nodeId'] == str(item.id)

    own = format_canvas_link(str(item.id), str(project.project.id))
    assert resolve_canvas_link(own, project)['status'] == 'focused'


@pytest.mark.parametrize('kind', ['text', 'image', 'video', 'audio', 'subject',
                                  'timeline', 'group', 'stack', 'tool', 'external'])
def test_explicit_identity_resolves_every_canvas_kind(kind):
    item = node(uuid4(), kind=kind, title='Item')
    project = snapshot(nodes=[item])
    resolved = resolve_canvas_link(f'canvas:{item.id}', project)
    assert resolved == {'target': f'canvas:{item.id}', 'status': 'focused',
                        'nodeId': str(item.id), 'kind': kind}


def test_code_examples_are_not_navigable_links():
    fence = '```markdown\n[Example](fenced.md)\n```'
    inline = 'Use `[Example](inline.md)` literally.'
    text = f'{fence}\n{inline}\nReal [Finished note](notes.md)'
    stored = asset(uuid4(), 'notes.md')
    item = node(uuid4(), title='Finished note', asset_id=stored.id)
    project = snapshot(assets=[stored], nodes=[item])
    assert link_targets(text) == ['notes.md']
    links = canvas_links_for_text(text, project)
    assert [link['target'] for link in links] == ['notes.md']
    assert links[0]['nodeId'] == str(item.id)


def test_markdown_parser_ignores_nested_image_labels_and_malformed_destinations():
    text = ('````markdown\n```\n[example](notes.md)\n````\n'
            '![alt [nested](notes.md)](image.png)\n'
            '[bad](notes.md unquoted junk) [open](<notes.md>')
    assert link_targets(text) == []


def test_markdown_escaped_filename_resolves_to_real_asset():
    stored = asset(uuid4(), 'notes.md')
    item = node(uuid4(), title='Finished note', asset_id=stored.id)
    resolved, = canvas_links_for_text(r'[note](notes\.md)', snapshot(assets=[stored], nodes=[item]))
    assert resolved['status'] == 'focused'
    assert resolved['nodeId'] == str(item.id)


def test_child_under_hidden_group_is_hidden():
    group = node(uuid4(), kind='group', visible=False)
    child = node(uuid4(), title='Child', parent_id=group.id)
    resolved = resolve_canvas_link(f'canvas:{child.id}', snapshot(nodes=[group, child]))
    assert resolved['status'] == 'hidden'
    assert resolved['action'] == 'reveal'


def test_adopted_generation_asset_resolves_through_current_result():
    asset_id, spec_id, result_id, item_id = (uuid4() for _ in range(4))
    stored = asset(asset_id, 'adopted.png', kind='image')
    item = node(item_id, kind='image', parent_id=None)
    item.binding = NS(role='generation', objectRef=NS(id=spec_id), materialOverride=None)
    result = NS(id=result_id, asset=NS(assetId=asset_id))
    spec = NS(id=spec_id, currentResultId=result_id)
    project = snapshot(assets=[stored], nodes=[item])
    project.results = (result,)
    project.generationSpecs = (spec,)
    resolved = resolve_canvas_link('adopted.png', project)
    assert resolved['status'] == 'focused'
    assert resolved['nodeId'] == str(item_id)


def test_stable_identity_does_not_depend_on_position_or_title():
    stored = asset(uuid4(), 'notes.md')
    item = node(uuid4(), title='Before', asset_id=stored.id)
    original = snapshot(assets=[stored], nodes=[item])
    first = resolve_canvas_link('notes.md', original)
    moved = node(item.id, title='After', asset_id=stored.id, parent_id=uuid4())
    moved.position = NS(x=1234, y=-500)
    after = snapshot(assets=[stored], nodes=[moved])
    second = resolve_canvas_link(f'canvas:{item.id}', after)
    assert first['nodeId'] == second['nodeId'] == str(item.id)
    assert resolve_canvas_link('Before', after)['status'] == 'missing'
    assert resolve_canvas_link('After', after)['status'] == 'missing'


def validated_example():
    from test_creation_contracts import project_example
    return project_example().model_dump(mode='json')


def test_unique_other_turn_filename_resolves_and_explicit_history_identity_works():
    from opendirector.domain.creation import ProjectSnapshot
    data = validated_example()
    data['assets'][0]['name'] = 'notes.md'
    data['assets'][0]['provenance']['agentRunId'] = str(uuid4())
    data['canvasItems'][0]['title'] = 'notes.md'
    project = ProjectSnapshot.model_validate(data)


    assert resolve_canvas_link('notes.md', project, uuid4())['nodeId'] == str(project.canvasItems[0].id)
    assert resolve_canvas_link(f'canvas:{project.canvasItems[0].id}', project, uuid4())['nodeId'] == str(project.canvasItems[0].id)


def test_material_override_links_only_to_the_displayed_asset():
    from opendirector.application.creation.creation_canvas import current_asset
    from opendirector.domain.creation import ProjectSnapshot
    from test_creation_contracts import asset_ref
    data = validated_example()
    data['assets'][-1]['name'] = 'original.png'
    data['assets'][1]['name'] = 'replacement.png'
    data['assets'][1]['provenance'] = dict(source='imported', importedFrom='generated')
    initial = ProjectSnapshot.model_validate(data)
    data['canvasItems'][-3]['binding']['materialOverride'] = asset_ref(initial.assets[1]).model_dump(mode='json')

    data['canvasItems'][1]['binding'] = dict(role='empty')
    project = ProjectSnapshot.model_validate(data)
    item = project.canvasItems[-3]
    assert current_asset(project, item).name == 'replacement.png'
    assert resolve_canvas_link('original.png', project)['status'] == 'materialize'
    assert resolve_canvas_link('replacement.png', project)['nodeId'] == str(item.id)


@pytest.mark.parametrize(('target', 'name'), [
    ('report%2520final.md', 'report%20final.md'),
    ('folder%252Freport.md', 'folder%2Freport.md'),
    ('folder%2Freport.md', 'folder/report.md'),
    ('report%23final.md', 'report#final.md'),
    ('report%3Ffinal.md', 'report?final.md'),
    ('100%25.md', '100%.md'),
])
def test_url_path_is_decoded_once_after_structure_parsing(target, name):
    stored = asset(uuid4(), name)
    wrong = asset(uuid4(), 'report final.md')
    item = node(uuid4(), asset_id=stored.id)
    other = node(uuid4(), asset_id=wrong.id)
    links = canvas_links_for_text(f'[file]({target})', snapshot(assets=[stored, wrong], nodes=[item, other]))
    assert links[0]['nodeId'] == str(item.id)


def test_empty_link_destinations_are_not_persisted_as_missing_noise():
    item = node(uuid4(), title='Finished note')
    project = snapshot(nodes=[item])
    links = canvas_links_for_text('[x]() [y]( ) [z](notes.md)', project)
    assert [link['target'] for link in links] == ['notes.md']
    assert link_targets('[x]() [y]( )') == []


def test_reference_style_markdown_links_are_supported():
    item = node(uuid4(), title='Finished note')
    links = canvas_links_for_text(f'[Finished note][ref]\n\n[ref]: canvas:{item.id}', snapshot(nodes=[item]))
    assert links[0]['nodeId'] == str(item.id)


def test_message_enrichment_only_attaches_project_references():
    item = node(uuid4(), title='Finished note')
    project = snapshot(nodes=[item])
    message = {'id': 'm', 'role': 'assistant',
               'text': f'[local](notes.md) [site](https://example.test) [item](canvas:{item.id})'}
    enriched = with_canvas_links(message, project)
    assert [link['status'] for link in enriched['canvasLinks']] == ['missing', 'focused']
    assert 'canvasLinks' not in message
    user = with_canvas_links({'id': 'u', 'role': 'user', 'text': '[x](notes.md)'}, project)
    assert 'canvasLinks' not in user


def test_agent_generation_submit_stamps_provenance_and_relative_link_hits_it(tmp_path):
    import asyncio
    from opendirector.application.creation.creation_generation import CreationGeneration
    from opendirector.domain.creation.commands import parse_command
    from opendirector.infrastructure.creation_projects import CreationProjects
    from opendirector.infrastructure.model_configs import ModelConfigs
    from opendirector.agent.tools import AgentTools

    store = CreationProjects(LocalProjects(tmp_path))
    pid, session = uuid4(), str(uuid4())

    def send(kind, *, versions=(), **payload):
        return store.execute(parse_command({
            'type': kind, 'projectId': pid, 'commandId': uuid4(),
            'expectedVersions': list(versions), 'payload': payload}), session=session)

    def version(kind, obj):
        return {'objectType': kind, 'id': str(obj.id), 'revision': obj.revision}

    assert send('project.create', name='Links').status == 'applied'
    store.open(pid, session)

    spec_id, item_id = uuid4(), uuid4()
    assert send('creation.batch', operations=[
        {'type': 'generationSpec.create', 'payload': {'spec': {
            'id': str(spec_id), 'projectId': str(pid), 'kind': 'text', 'purpose': 'generation'}}},
        {'type': 'canvas.show', 'payload': {'item': {
            'id': str(item_id), 'projectId': str(pid), 'kind': 'text', 'title': 'Result',
            'binding': {'role': 'generation', 'objectRef': {'id': str(spec_id)}}}}}]).status == 'applied'

    configs = ModelConfigs(store.local.repository)
    config = configs.save('agent', 'http://127.0.0.1:12345/v1', 'test-agent', '',
        connection_type='self_hosted', protocol='openai', auth_mode='none')
    spec = next(s for s in store.snapshot(pid).generationSpecs if s.id == spec_id)
    assert send('generationSpec.update', versions=[version('generation_spec', spec)],
        spec=spec.model_copy(update={'prompt': 'result.md',
            'modelConfigId': UUID(config['id'])}).model_dump(mode='json')).status == 'applied'
    spec = store.snapshot(pid).generationSpecs[-1]
    target = next(item for item in store.snapshot(pid).canvasItems if item.id == item_id)


    assert send('asset.writeText', name='result.md', text='v1').status == 'applied'

    class Provider:
        def __init__(self):
            self.finish = asyncio.Event()

        def validate(self, kind, config):
            pass

        async def generate(self, config, task, submitted):
            await self.finish.wait()
            return 'md', b'Actual generated text'

    provider = Provider()
    generation = CreationGeneration(store, configs, provider)
    business = AgentTools(store, generation, configs)
    turn_id = uuid4()
    provider.finish.set()

    async def submit_and_wait():
        receipt = await business.execute(pid, turn_id, session, 'submit-call', 'execute_command', {
            'type': 'generation.submit',
            'expectedVersions': [version('canvas_item', target), version('generation_spec', spec)],
            'payload': {'specId': str(spec.id), 'expectedSpecRevision': spec.revision,
                        'originItemId': str(target.id)}}, [], None)
        assert receipt['status'] == 'accepted', receipt
        await asyncio.gather(*(job.future for job in list(generation.jobs.values())))

    try:
        asyncio.run(submit_and_wait())
    finally:
        asyncio.run(generation.close())

    snapshot = store.snapshot(pid)
    generated = next(asset for asset in snapshot.assets if asset.provenance.source == 'generated')
    submitted = next(job for job in snapshot.jobs if job.id == generated.provenance.jobId)
    assert str(submitted.agentRunId) == str(turn_id)
    resolved = resolve_canvas_link('result.md', snapshot, turn_id)
    assert resolved['status'] == 'focused'
    assert resolved['nodeId'] == str(target.id)


def frames(response):
    return [json.loads(line[6:]) for line in response.text.splitlines() if line.startswith('data: ')]


async def empty_skills(*args):
    return []


def test_finished_turn_persists_canvas_links_across_move_rename_and_reopen(tmp_path, monkeypatch):
    async def stream(self, run):
        yield {'type': 'delta', 'text': f'Done [Finished note](canvas:{item_id})'}

    monkeypatch.setattr(agent.AgentRuntimes, 'stream', stream)
    monkeypatch.setattr(agent, 'runtime_available', lambda _: True)
    monkeypatch.setattr(agent, 'skills', empty_skills)
    from opendirector.infrastructure.model_configs import ModelConfigs
    monkeypatch.setattr(ModelConfigs, 'resolve', lambda *args: {
        'id': '00000000-0000-4000-8000-000000000001', 'modelId': 'test-model',
        'kind': 'agent', 'protocol': 'openai',
        'url': 'http://127.0.0.1:12345/v1', 'connectionType': 'self_hosted'})

    project_id = str(uuid4())
    assistant_path = f'/api/creation/projects/{project_id}/assistant'
    root = f'/api/creation/projects/{project_id}'
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}

    with TestClient(create_app(LocalProjects(tmp_path)), headers=headers) as client:
        created = client.post(root + '/commands', json={
            'type': 'project.create', 'projectId': project_id,
            'commandId': str(uuid4()), 'payload': {'name': 'Links'}})
        assert created.status_code == 200, created.text
        assert client.post(root + '/open').status_code == 200

        item_id, spec_id = str(uuid4()), str(uuid4())
        batch = client.post(root + '/commands', json={
            'type': 'creation.batch', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'operations': [
                {'type': 'generationSpec.create', 'payload': {'spec': {
                    'id': spec_id, 'projectId': project_id, 'kind': 'text', 'purpose': 'draft'}}},
                {'type': 'canvas.show', 'payload': {'item': {
                    'id': item_id, 'projectId': project_id, 'kind': 'text',
                    'title': 'Finished note',
                    'binding': {'role': 'empty', 'draftSpec': {'id': spec_id}}}}},
            ]}})
        assert batch.status_code == 200 and batch.json()['status'] == 'applied', batch.text
        written = client.post(root + '/commands', json={
            'type': 'asset.writeText', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'name': 'notes.md', 'text': 'v1'}})
        assert written.status_code == 200 and written.json()['status'] == 'applied', written.text
        saved_asset = client.get(root).json()['assets'][0]
        materialized = client.post(root + '/commands', json={
            'type': 'canvas.materialize', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'itemId': item_id, 'asset': {
                'assetId': saved_asset['id'], 'revision': saved_asset['revision'],
                'fingerprint': saved_asset['fingerprint'], 'kind': saved_asset['kind']}},
            'expectedVersions': [{'objectType': 'canvas_item', 'id': item_id, 'revision': 1}]})
        assert materialized.status_code == 200, materialized.text
        assert materialized.json()['status'] == 'applied', materialized.text

        turn_id = uuid4()
        response = client.post(assistant_path + '/turns', json={
            'id': str(turn_id), 'runtime': 'default', 'text': 'Create the note'})
        assert response.status_code == 200, response.text
        events = frames(response)
        assert events[-1]['type'] == 'end' and events[-1]['error'] is None
        saved = events[-1]['conversation']['messages'][-1]
        assert saved['id'] == str(uuid5(turn_id, 'assistant'))
        schema = json.loads((Path(__file__).resolve().parents[3] / 'apps/web/src/contracts/creation.schema.json').read_text(encoding='utf-8'))
        assert set(saved['canvasLinks'][0]) >= set(schema['output']['$defs']['ChatCanvasLink']['required'])
        from opendirector.domain.creation.chat import ChatCanvasLink
        assert saved['canvasLinks'] == [ChatCanvasLink(target=f'canvas:{item_id}', status='focused',
                                                     nodeId=item_id, kind='text',
                                                     turnId=turn_id).model_dump(mode='json')]

        conversations = [path for path in tmp_path.glob('**/agent-runs/conversations/*.json')
                         if path.name != 'index.json']
        persisted = next(message for path in conversations
                         for message in json.loads(path.read_text(encoding='utf-8'))['messages']
                         if message['id'] == saved['id'])
        assert persisted['canvasLinks'] == saved['canvasLinks']

        moved = client.post(root + '/commands', json={
            'type': 'canvas.move', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'items': [{'itemId': item_id, 'position': {'x': 640, 'y': 480}}]},
            'expectedVersions': [{'objectType': 'canvas_item', 'id': item_id, 'revision': 2}]})
        assert moved.json()['status'] == 'applied', moved.text
        renamed = client.post(root + '/commands', json={
            'type': 'canvas.update', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'itemId': item_id, 'title': 'Renamed note'},
            'expectedVersions': [{'objectType': 'canvas_item', 'id': item_id, 'revision': 3}]})
        assert renamed.json()['status'] == 'applied', renamed.text
        group_id = str(uuid4())
        grouped = client.post(root + '/commands', json={
            'type': 'creation.batch', 'commandId': str(uuid4()), 'projectId': project_id,
            'expectedVersions': [{'objectType': 'canvas_item', 'id': item_id, 'revision': 4}],
            'payload': {'operations': [
                {'type': 'canvas.show', 'payload': {'item': {
                    'id': group_id, 'projectId': project_id, 'kind': 'group'}}},
                {'type': 'canvas.update', 'payload': {'itemId': item_id, 'parentId': group_id}},
            ]}})
        assert grouped.status_code == 200 and grouped.json()['status'] == 'applied', grouped.text
        reread = client.get(assistant_path).json()
        assert reread['messages'][-1]['canvasLinks'] == saved['canvasLinks']


    with TestClient(create_app(LocalProjects(tmp_path)), headers=headers) as reopened:
        restored = reopened.get(assistant_path).json()
        assert restored['messages'][-1]['canvasLinks'] == saved['canvasLinks']
        opened = reopened.post(root + '/open-canvas')
        assert opened.status_code == 200, opened.text
        restored_item = next(item for item in opened.json()['snapshot']['canvasItems']
                             if item['id'] == item_id)
        assert restored_item['title'] == 'Renamed note'
        assert restored_item['position'] == {'x': 640, 'y': 480}
        assert restored_item['parentId'] == group_id

def test_ambiguous_candidate_inside_a_hidden_group_asks_for_the_reveal():
    group = node(uuid4(), kind='group', title='Group', visible=False)
    shared = asset(uuid4(), 'shared.mp4', kind='video')
    first = node(uuid4(), kind='video', title='Same', asset_id=shared.id, parent_id=group.id)
    second = node(uuid4(), kind='video', title='Same', asset_id=shared.id, parent_id=group.id)
    project = snapshot(assets=[shared], nodes=[group, first, second])

    resolved = resolve_canvas_link('shared.mp4', project)
    assert resolved['status'] == 'ambiguous'
    hidden = [candidate['hidden'] for candidate in resolved['candidates'] if candidate.get('nodeId')]
    assert hidden == [True, True]

def test_duplicate_names_outside_the_turn_resolve_as_a_choice_not_missing():
    turn, other_a, other_b = uuid4(), uuid4(), uuid4()
    first = asset(uuid4(), 'clip.mp4', run=other_a)
    second = asset(uuid4(), 'clip.mp4', run=other_b)
    project = snapshot(assets=[first, second])

    resolved = resolve_canvas_link('clip.mp4', project, turn)
    assert resolved['status'] == 'ambiguous'
    assert {candidate['assetId'] for candidate in resolved['candidates']} == {str(first.id), str(second.id)}


def test_ambiguous_name_offers_only_unrepresented_assets_and_canvas_items():
    shared = asset(uuid4(), 'clip.mp4', kind='video')
    unplaced = asset(uuid4(), 'clip.mp4', kind='video')
    represented = node(uuid4(), kind='video', title='Take 1', asset_id=shared.id)
    project = snapshot(assets=[shared, unplaced], nodes=[represented])
    resolved = resolve_canvas_link('clip.mp4', project)
    assert resolved['status'] == 'ambiguous'
    assert {candidate['nodeId'] for candidate in resolved['candidates'] if candidate.get('nodeId')} == {
        str(represented.id)}
    assert {candidate['assetId'] for candidate in resolved['candidates'] if candidate.get('assetId')} == {
        str(unplaced.id)}


def test_persisted_reference_identity_is_not_rebound_to_a_new_same_name_asset():
    old_asset = asset(uuid4(), 'notes.md')
    old_node = node(uuid4(), title='Old note', asset_id=old_asset.id)
    replacement_asset = asset(uuid4(), 'notes.md')
    replacement_node = node(uuid4(), title='New note', asset_id=replacement_asset.id)
    replacement = snapshot(assets=[replacement_asset], nodes=[replacement_node])
    assert resolve_canvas_link(
        'notes.md', replacement, node_id=old_node.id,
    )['status'] == 'missing'
    assert resolve_canvas_link(
        'notes.md', replacement, asset_id=old_asset.id,
    )['status'] == 'missing'
    assert resolve_canvas_link(
        'notes.md', replacement, asset_id=replacement_asset.id,
    )['nodeId'] == str(replacement_node.id)


def test_plain_at_mentions_are_not_links_and_never_resolve_by_title():
    item = node(uuid4(), kind='group', title='Scene 1')
    project = snapshot(nodes=[item])
    assert resolve_canvas_link('@Scene 1', project, uuid4())['status'] == 'missing'
    assert canvas_links_for_text('See @Scene 1 for details', project) == []


def test_canvas_link_guide_and_every_runtime_instruction_share_the_format():
    guide = canvas_link_guide()
    assert guide['rule'] == canvas_link_rule()
    assert guide['examples'] == {
        'canvasItem': format_canvas_link('00000000-0000-4000-8000-000000000000'),
        'crossProject': format_canvas_link(
            '00000000-0000-4000-8000-000000000000',
            '00000000-0000-4000-8000-000000000000',
        ),
    }
    from opendirector.agent.runtime import RUNTIMES
    from opendirector.agent.tools import runtime_instructions
    for runtime in RUNTIMES:
        assert canvas_link_rule() in runtime_instructions(runtime)


def test_cli_discovery_and_project_summary_expose_the_canvas_link_guide():
    from typer.testing import CliRunner
    from opendirector.cli import app, summarize
    result = CliRunner().invoke(app, ["capabilities", "--compact"])
    assert result.exit_code == 0, result.output
    assert json.loads(result.output)["canvasLinks"] == canvas_link_guide()
    snapshot = {"project": {"id": str(uuid4()), "name": "Guide", "revision": 1}}
    assert summarize(snapshot)["canvasLinks"] == canvas_link_guide()


def test_live_resolve_endpoint_re_resolves_materialize_and_missing_targets(tmp_path):
    project_id = str(uuid4())
    headers = {'X-OpenDirector-Request': '1', 'X-OpenDirector-Session': str(uuid4())}
    root = f'/api/creation/projects/{project_id}'
    with TestClient(create_app(LocalProjects(tmp_path)), headers=headers) as client:
        assert client.post(root + '/commands', json={
            'type': 'project.create', 'projectId': project_id,
            'commandId': str(uuid4()), 'payload': {'name': 'Live links'}}).status_code == 200
        assert client.post(root + '/open').status_code == 200
        wrote = client.post(root + '/commands', json={
            'type': 'asset.writeText', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'name': 'future.md', 'text': 'ready'}})
        assert wrote.status_code == 200 and wrote.json()['status'] == 'applied', wrote.text
        saved_asset = client.get(root).json()['assets'][0]
        def resolve(target, turn_id=None, node_id=None, asset_id=None):
            return client.post(
                f'/api/creation/projects/{project_id}/assistant/canvas-links/resolve',
                json={'target': target, 'turnId': turn_id,
                      'nodeId': node_id, 'assetId': asset_id})
        first = resolve('future.md')
        assert first.status_code == 200, first.text
        assert first.json()['status'] == 'materialize'
        item_id = str(uuid4())
        shown = client.post(root + '/commands', json={
            'type': 'creation.batch', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'operations': [
                {'type': 'canvas.show', 'payload': {'item': {
                    'id': item_id, 'projectId': project_id, 'kind': 'text',
                    'title': 'Future', 'binding': {'role': 'empty'}}}},
                {'type': 'canvas.materialize', 'payload': {
                    'itemId': item_id,
                    'asset': {'assetId': saved_asset['id'], 'revision': saved_asset['revision'],
                              'fingerprint': saved_asset['fingerprint'], 'kind': saved_asset['kind']}}},
            ]}})
        assert shown.status_code == 200 and shown.json()['status'] == 'applied', shown.text
        live = resolve('future.md')
        assert live.status_code == 200, live.text
        assert live.json()['status'] == 'focused' and live.json()['nodeId'] == item_id
        assert resolve('future.md', node_id=item_id).json()['status'] == 'focused'
        assert resolve('future.md', node_id=str(uuid4())).json()['status'] == 'missing'
        assert resolve('future.md', asset_id=saved_asset['id']).json()['status'] == 'focused'
        assert resolve('future.md', asset_id=str(uuid4())).json()['status'] == 'missing'
        unknown = str(uuid4())
        missing = resolve(f'canvas:{unknown}')
        assert missing.json()['status'] == 'missing'
        late = client.post(root + '/commands', json={
            'type': 'canvas.show', 'commandId': str(uuid4()), 'projectId': project_id,
            'payload': {'item': {
                'id': unknown, 'projectId': project_id, 'kind': 'text',
                'title': 'Late', 'binding': {'role': 'empty'}}}})
        assert late.status_code == 200 and late.json()['status'] == 'applied', late.text
        appeared = resolve(f'canvas:{unknown}')
        assert appeared.json()['status'] == 'focused' and appeared.json()['nodeId'] == unknown
