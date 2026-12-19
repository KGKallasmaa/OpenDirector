from uuid import UUID, uuid5

from pydantic import Field

from ..projects import ProjectError
from .base import Contract, Identifier, digest
from .canvas import GroupCanvasItem, TextCanvasItem
from .commands import MAX_BATCH_OPERATIONS
from .contract_messages import contract_text
from .project import ProjectSnapshot
from .run_layout import layout_storyboard
from .validation import ContractError


class Citation(Contract):
    assetId: UUID = Field(description='Registered source document.')
    locator: Identifier = Field(description='Paragraph, sheet cell or line range.')


class Shot(Contract):
    number: Identifier = Field(description='Original label, including leading zeros and repeats.')
    durationMs: int = Field(strict=True, gt=0, le=2**31 - 1, description='Estimated duration in milliseconds.')
    text: str = Field(pattern=r'\S', description="Picture, dialogue and sound in the user's language.")
    sources: tuple[Citation, ...] = Field(min_length=1, description='Ordered supporting passages.')


class Scene(Contract):
    title: Identifier = Field(description='Scene heading.')
    shots: tuple[Shot, ...] = Field(min_length=1, description='Shots in playback order.')


class Storyboard(Contract):
    title: Identifier = Field(description='Title for the overview card.')
    overview: str = Field(pattern=r'\S', description='Story and assumptions.')
    scenes: tuple[Scene, ...] = Field(min_length=1, description='Scenes in playback order.')


def storyboard_error(code):
    return ProjectError(contract_text(code), code=code)


def timed(title, ms):
    return f'{title} · {ms / 1000:.3f}'.rstrip('0').rstrip('.') + ' s'


def preview_storyboard(project: ProjectSnapshot, plan: Storyboard, shot: int | None = None):
    shots = [row for scene in plan.scenes for row in scene.shots]
    if len(shots) + len(plan.scenes) + 2 > MAX_BATCH_OPERATIONS:
        raise storyboard_error('storyboard_limit')
    if shot is not None and not 1 <= shot <= len(shots):
        raise storyboard_error('storyboard_range')
    assets = {a.id: a for a in project.assets if a.kind in ('file', 'text')}
    ids = dict.fromkeys(ref.assetId for row in shots for ref in row.sources)
    if not ids.keys() <= assets.keys():
        raise storyboard_error('storyboard_source')
    labels = {key: index for index, key in enumerate(ids, 1)}
    sources = [dict(assetId=str(key), name=assets[key].name, revision=assets[key].revision,
                    fingerprint=assets[key].fingerprint) for key in ids]
    pid = project.project.id
    version = uuid5(pid, f'storyboard:{project.eventCursor}:{digest(plan)}')
    draft = []

    def node():
        return dict(projectId=pid, id=uuid5(version, str(len(draft))))

    def card(title, text, parent=None):
        draft.append(TextCanvasItem(**node(), kind='text', title=title, parentId=parent,
                                    binding=dict(role='empty', manualText=text)))

    total = sum(row.durationMs for row in shots)
    card(sources[0]['name'], '\n\n'.join(f"{i}. {s['name']} · {s['assetId']}" for i, s in enumerate(sources, 1)))
    card(timed(plan.title, total), plan.overview)
    scenes = []
    for scene in plan.scenes:
        duration = sum(row.durationMs for row in scene.shots)
        group = GroupCanvasItem(**node(), kind='group', width=1600, title=timed(scene.title, duration))
        draft.append(group)
        scenes.append(dict(id=str(group.id), title=scene.title, shotCount=len(scene.shots),
                           durationMs=duration, firstShot=scene.shots[0].model_dump(mode='json')))
        for row in scene.shots:
            notes = [f'[{labels[ref.assetId]}] {ref.locator}' for ref in row.sources]
            card(timed(row.number, row.durationMs), '\n\n'.join([row.text, *notes]), group.id)

    try:
        placed = layout_storyboard(project, tuple(draft))
    except ContractError as error:
        raise storyboard_error(error.issue.code) from error
    result = dict(version=str(version), projectId=str(pid), eventCursor=project.eventCursor)
    if shot is not None:
        item = [item for item in placed if item.parentId][shot - 1]
        return dict(result, index=shot, shot=shots[shot - 1].model_dump(mode='json'),
                    **item.model_dump(mode='json', include={'id', 'parentId', 'position'}))
    for summary, item in zip(scenes, (item for item in placed if item.kind == 'group'), strict=True):
        summary['position'] = item.position.model_dump()
    return dict(result, title=plan.title, overview=plan.overview, sources=sources,
                shotCount=len(shots), durationMs=total, scenes=scenes)
