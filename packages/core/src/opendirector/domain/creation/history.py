from dataclasses import dataclass
from uuid import UUID

from .project import asset_references

EDITABLE = {'canvasItems', 'generationSpecs', 'references', 'editorDocuments', 'results'}
UNDOABLE = {'canvas.createGeneration', 'timeline.create', 'creation.batch', 'canvas.show', 'canvas.hide', 'canvas.move', 'canvas.update', 'canvas.layoutRuns', 'canvas.layoutPipelines', 'canvas.configure',
    'canvas.materialize', 'canvas.applyEdit', 'timeline.publishRender', 'canvas.publishMedia', 'canvas.applyVersion', 'canvas.exportVersion', 'canvas.attachEditor', 'canvas.detachEditor', 'generationSpec.update', 'generationSpec.restore',
    'reference.add', 'reference.update', 'reference.restore', 'reference.remove', 'result.select', 'result.reject', 'editor.save', 'generationSpec.setPrompt'}


@dataclass(frozen=True, slots=True)
class HistoryIndexEntry:
    command_id: UUID
    previous_head: UUID | None
    cursor: int
    command_type: str
    source: str | None
    target_command_id: UUID | None
    visible: bool
    undo_assets: tuple[UUID, ...]


def owned_assets(snapshot):
    assets = {asset.id: asset for asset in snapshot.assets}
    specs = {spec.id: spec for spec in snapshot.generationSpecs}
    results = {result.id: result for result in snapshot.results}
    for item in snapshot.canvasItems:
        binding = item.binding
        if binding.role == 'material':
            asset = assets.get(binding.objectRef.assetId)
        elif binding.role == 'generation':
            if binding.materialOverride is not None:
                asset = assets.get(binding.materialOverride.assetId)
            else:
                spec = specs.get(binding.objectRef.id)
                result = results.get(spec.currentResultId) if spec is not None else None
                asset = assets.get(result.asset.assetId) if result is not None else None
        else:
            asset = None
        if asset is not None:
            yield item, asset


def snapshot_history_contributions(snapshot):
    historical = {asset.id for _, asset in owned_assets(snapshot)}
    for doc in snapshot.editorDocuments:
        if doc.kind == 'subject':
            historical.update(ref.assetId for ref in asset_references(doc))
    pins = {}
    for ref in snapshot.references:
        if ref.binding == 'pinned':
            pins.setdefault(ref.source.assetId, set()).add(ref.id)
    return historical, pins


def undo_asset_ids(command, snapshot, prior_snapshot):
    if command.type not in UNDOABLE:
        return ()
    references = list(asset_references(command.payload))
    for collection in EDITABLE:
        previous = {o.id: o for o in getattr(prior_snapshot, collection)} if prior_snapshot is not None else {}
        for obj in getattr(snapshot, collection):
            prior_obj = previous.get(obj.id)
            if prior_obj is not None and prior_obj.revision == obj.revision:
                continue
            if prior_obj != obj:
                references.extend(asset_references(obj))
                if prior_obj is not None:
                    references.extend(asset_references(prior_obj))
    return tuple(sorted({ref.assetId for ref in references}, key=str))


def entry_states(cleared, entries):
    states = {}
    future = set()
    known = set()
    for entry in reversed(entries):
        if entry['cursor'] <= cleared:
            continue
        kind = entry['type']
        if kind in UNDOABLE and entry['source'] in {'ui', 'agent', 'external'}:
            for key in future:
                states.pop(key, None)
            future.clear()
            states[entry['commandId']] = 'applied'
            known.add(entry['commandId'])
        elif kind in {'history.undo', 'history.redo'}:
            target = entry['targetCommandId']
            if target in known:
                states.pop(target, None)
                states[target] = 'undone' if kind == 'history.undo' else 'applied'
                if kind == 'history.undo':
                    future.add(target)
                else:
                    future.discard(target)
    return states


def undo_dependencies(entries, states):
    undo = {}
    for entry in entries:
        if entry.command_id in states and entry.command_type in UNDOABLE:
            for asset_id in entry.undo_assets:
                undo.setdefault(asset_id, []).append(str(entry.command_id))
    return {key: tuple(value) for key, value in undo.items()}
