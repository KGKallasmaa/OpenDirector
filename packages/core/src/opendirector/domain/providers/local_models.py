from importlib.resources import files
import json
from typing import Literal, NotRequired, TypedDict

from pydantic import BaseModel

from opendirector.domain.projects import ProjectError


ProgressEvent = dict[str, str | int | float | None]


class RuntimeSpec(TypedDict):
    id: str
    python: str
    uvVersion: str
    versions: dict[str, str]
    projectSha256: str
    lockSha256: str


class HubArtifact(TypedDict):
    modelId: str
    revision: str


class AdapterSpec(HubArtifact):
    id: str
    file: str
    bytes: int
    sha256: str
    projectionCount: int
    sampling: dict[str, int | float]


class WeightSpec(HubArtifact):
    downloadBytes: NotRequired[int]
    requiredFiles: NotRequired[list[str]]
    configKey: NotRequired[str]
    dependencies: NotRequired[list['WeightSpec']]
    optionalAdapter: NotRequired[AdapterSpec]
    mergedAdapter: NotRequired[AdapterSpec]
    mergedBytes: NotRequired[int]
    sourceRevision: NotRequired[str]


class ModelRecipe(WeightSpec):
    id: str
    name: str
    kind: Literal['image', 'audio']
    operation: str
    experimental: bool
    referenceAudio: bool
    args: list[str]
    backend: NotRequired[Literal['metal', 'cuda']]
    setup: NotRequired[str]
    metalDeploy: NotRequired[str]
    requirement: NotRequired[str]
    startupTimeoutSeconds: NotRequired[int]


class ModelCatalog(TypedDict):
    runtime: RuntimeSpec
    models: list[ModelRecipe]
    version: NotRequired[int]


class CachedWeight(BaseModel):
    modelId: str
    revision: str
    path: str
    bytes: int
    complete: bool
    recipeIds: list[str]
    inUse: bool
    cleanupAvailable: bool


BUSY = frozenset({'preparing', 'downloading', 'starting', 'stopping'})
ERRORS = {
    'local_moss_cuda': ('请在 Windows x64 上使用 NVIDIA 显卡，检查驱动和 CUDA 是否可用。', 'Use an NVIDIA GPU on Windows x64 and check the driver and CUDA availability.'),
    'local_cuda_memory': ('空闲显存不足。图片模型需要 16 GiB，音频模型需要 8 GiB。', 'Insufficient free GPU memory. Image models require 16 GiB and audio models require 8 GiB.'),
    'local_cuda_probe': ('无法读取 NVIDIA 显存，请检查驱动。', 'Cannot read NVIDIA memory. Check the driver.'),
    'local_cuda_weights': ('模型权重不完整或版本不匹配，请重试部署。', 'Model weights are incomplete or have a different revision. Retry deployment.'),
    'local_weights_busy': ('请先移除引用此权重的部署。', 'Remove deployments using these weights first.'),
    'local_weights_changed': ('缓存已变更或无法安全清理，请刷新后检查。', 'The cache changed or cannot be safely cleaned. Refresh and check it.'),
    'local_model_platform': ('当前设备不满足该推理引擎的运行要求。', 'This device does not meet the inference engine requirements.'),
    'local_model_recipe': ('请选择目录中的本地模型。', 'Choose a local model from the catalog.'),
    'local_runtime_in_use': ('共享环境需要修复。请先停止使用该环境的其他模型，再重试。', 'The shared environment needs repair. Stop the other models using it and retry.'),
    'local_model_busy': ('此本地模型正在执行任务，请等待任务完成后再停止。', 'This local model is working. Wait for its requests to finish before stopping it.'),
    'local_framework_busy': ('推理环境正被模型使用或部署，请先停止相关模型并等待部署完成后再试。', 'The inference environment is in use by a model or deployment. Stop the model or wait for setup to finish, then try again.'),
    'local_model_disk': ('磁盘空间不足，请释放空间后重试。', 'There is not enough disk space. Free space and retry.'),
    'local_model_runtime': ('推理环境准备失败，请查看本地模型日志后重试。', 'The inference environment could not be prepared. Check the local model log and retry.'),
    'local_model_download': ('模型下载未完成，可以重试并继续已有下载。', 'The model download did not finish. Retry to resume the existing download.'),
    'local_model_integrity': ('模型文件校验失败，已移除损坏的文件，请重新部署。', 'The model file failed verification and was removed. Redeploy the model.'),
    'local_model_start': ('模型启动失败，请展开本地模型日志检查环境、端口和 CUDA 输出后重试。', 'The model failed to start. Expand the local model log to check the environment, port and CUDA output, then retry.'),
    'local_model_register': ('模型已启动，但未能加入模型列表，请展开本地模型日志检查原因后重试。', 'The model started but could not be registered in the model list. Expand the local model log and retry.'),
    'local_model_stopped': ('本地模型尚未运行，请先在设置中启动。', 'The local model is not running. Start it in Settings first.'),
    'local_model_auth': ('本地模型连接凭证无效，请重新读取模型配置。', 'Local model credentials are invalid. Reload the model configuration.'),
    'local_model_managed': ('请在“本地模型”页面管理这个服务。', 'Manage this service on the Local models page.'),
    'local_model_locked': ('另一个 OpenDirector 实例正在管理本地模型。', 'Another OpenDirector instance is managing local models.'),
    'local_model_state': ('本地模型安装记录无法读取或保存，原文件未覆盖。请检查安装目录与权限后重试。', 'Local model installation records could not be read or saved. The original file was kept. Check the install folder and permissions, then retry.'),
}

ENVIRONMENT_PHASES = frozenset({
    'waiting_runtime', 'creating_environment', 'checking_environment', 'installing_dependencies',
    'extracting_environment', 'extracting_package',
})
DOWNLOAD_PHASES = frozenset({
    'resolving_files', 'downloading_weights', 'downloading_dependency', 'downloading_package',
    'merging_adapter', 'finalizing_download',
})
STARTUP_PHASES = frozenset({'launching_process', 'waiting_service', 'checking_service'})
REGISTRATION_PHASES = frozenset({'registering_model'})
FAILURE_BY_CODE = {
    'local_model_disk': 'local_model_disk',
    'local_h3_space': 'local_model_disk',
    'local_model_runtime': 'local_model_runtime',
    'local_h3_source': 'local_model_runtime',
    'local_h3_python': 'local_model_runtime',
    'local_runtime_in_use': 'local_runtime_in_use',
    'local_model_download': 'local_model_download',
    'local_h3_download': 'local_model_download',
    'local_h3_integrity': 'local_model_integrity',
    'local_model_start': 'local_model_start',
    'local_h3_start': 'local_model_start',
    'local_h3_timeout': 'local_model_start',
    'local_model_register': 'local_model_register',
    'local_h3_not_running': 'local_model_register',
    'local_model_platform': 'local_model_platform',
    'local_h3_platform': 'local_model_platform',
    'local_moss_cuda': 'local_moss_cuda',
    'local_model_busy': 'local_model_busy',
    'local_model_state': 'local_model_state',
    'local_model_auth': 'local_model_auth',
    'local_model_managed': 'local_model_managed',
    'local_model_locked': 'local_model_locked',
    'local_model_recipe': 'local_model_recipe',
}


def classify_local_failure(error, phase: str | None = None, *, default: str = 'local_model_runtime') -> str:
    code = error if isinstance(error, str) else getattr(error, 'code', None)
    if isinstance(code, str) and code in FAILURE_BY_CODE:
        return FAILURE_BY_CODE[code]
    if isinstance(error, OSError) and getattr(error, 'errno', None) == 28:
        return 'local_model_disk'
    if phase in REGISTRATION_PHASES:
        return 'local_model_register'
    if phase in STARTUP_PHASES:
        return 'local_model_start'
    if phase in DOWNLOAD_PHASES:
        return 'local_model_download'
    if phase in ENVIRONMENT_PHASES:
        return 'local_model_runtime'
    return default


def local_error(code, status=409):
    return ProjectError(ERRORS[code][0], status, code=code)


def load_catalog() -> ModelCatalog:
    value: ModelCatalog = json.loads(files('opendirector.domain').joinpath('local-model-recipes.json').read_text())
    assert value['version'] == 1
    assert len({item['id'] for item in value['models']}) == len(value['models'])
    return value
