"""Run a host-provisioned Linux CUDA bundle under the local model supervisor."""
import asyncio
import json
import os
from pathlib import Path
import platform
import secrets
import socket
import subprocess

import yaml

from opendirector import local_hardware
from opendirector.domain.providers.local_models import load_catalog, local_error
from opendirector.infrastructure.local_inference import LocalInferenceBackend

MODEL = 'OpenMOSS-Team/MOSS-Image-SFT'
METAL = load_catalog()
LORA = 'a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c'
IMAGES = {
    'moss-image-sft': (LORA, 27219868504),
    'moss-image-base': ('a46e7c37af41c46a28bb19cc982de7edca2290d8', 27229060863),
}


def build_cuda_recipe(source):
    recipe = dict(source, backend='cuda', setup='staged',
                  requirement='Linux x86_64 · NVIDIA CUDA · 24 GiB')
    if source['id'] in IMAGES:
        revision, size = IMAGES[source['id']]
        recipe.update(id=source['id'] + '-cuda-4step', revision=revision, downloadBytes=size,
                      sourceRevision=source['revision'], mergedAdapter=recipe.pop('optionalAdapter'))
    else:
        recipe['id'] += '-cuda'
        args = list(source['args'])
        if source['operation'] != 'music' and source['id'] != 'breeze-tts-2':
            args.extend(['--gpu-memory-utilization', '0.30'])
        if source['id'] == 'qwen3-asr-0.6b':
            args.extend(['--max-model-len', '16384', '--kv-cache-memory-bytes', '2147483648'])
        recipe['args'] = args
    return recipe


CATALOG = {
    'runtime': {'id': 'vLLM-Omni 0.35.0rc1 · vLLM 0.35.0'},
    'models': [build_cuda_recipe(item) for item in METAL['models'] if item['id'] in IMAGES or
               item['id'] in {'moss-tts-nano', 'moss-transcribe-diarize', 'qwen3-asr-0.6b', 'yue2-3b', 'breeze-tts-2'}],
}
OFFLOAD = {'mode': 'layer', 'components': ['dit', 'text_encoder'],
           'layer_options': {'dit': {'weight_transfer': 'rank-local', 'resident_layers': 12}}}


def inference_backend(repository):
    bundle = os.environ.get('OPENDIRECTOR_CUDA_BUNDLE')
    if bundle and platform.system() == 'Linux':
        return CudaInferenceBackend(repository, Path(bundle))
    return LocalInferenceBackend(repository)


class CudaInferenceBackend(LocalInferenceBackend):
    catalog = CATALOG
    other_platform_recipes = METAL['models']

    def __init__(self, repository, bundle: Path):
        super().__init__(repository)
        self.bundle = bundle.resolve(strict=True)
        self.runtime = self.bundle / 'env'
        self.python = self.runtime / 'bin/python'
        self.gpu = max(local_hardware.nvidia_gpus() or (), key=lambda gpu: gpu.vram_mb, default=None)

    def open(self):
        records = super().open()
        recipes = {item['id']: item for item in self.catalog['models']}
        try:
            for record in records:
                recipe = recipes.get(record['recipeId'])
                if not recipe or not record.get('installed'):
                    continue
                path = str(self.snapshot_directory(recipe))
                if record.get('snapshot') == path:
                    continue
                items = (recipe, *recipe.get('dependencies', []))
                if record.get('revision') == recipe['revision'] and all(self.inspect_weights(i)[1] for i in items):
                    record['snapshot'] = path
                else:
                    record.update(snapshot=None, installed=False, totalBytes=None)
            return records
        except Exception:
            self.lock.release()
            raise

    def device(self):
        facts = super().device()
        gpu = self.gpu
        if gpu:
            facts.update(gpuName=gpu.name, vramBytes=gpu.vram_mb << 20, driver=gpu.driver)
        facts['supported'] = bool(facts['platform'] == 'Linux' and facts['arch'] == 'x86_64'
                                  and gpu and gpu.vram_mb >= 24 * 1024)
        return facts

    def environment(self):
        env = {key: os.environ[key] for key in ('PATH', 'HOME', 'LANG', 'LD_LIBRARY_PATH', 'TMPDIR')
               if key in os.environ}
        env.update(PATH=f"{self.runtime}/bin:{os.defpath}:{env.get('PATH', '')}",
                   HF_HOME=str(self.hf_home), HF_HUB_CACHE=str(self.cache),
                   HF_MODULES_CACHE=str(self.root / 'cache' / 'hf-modules'),
                   XDG_CACHE_HOME=str(self.root / 'cache'), HF_HUB_OFFLINE='1', USE_HUB_KERNELS='NO',
                   VLLM_NO_USAGE_STATS='1', PYTHONUNBUFFERED='1', PYTHONDONTWRITEBYTECODE='1')
        if self.gpu:
            env['CUDA_VISIBLE_DEVICES'] = self.gpu.uuid
        return env

    async def prepare(self, spec, *, on_progress):
        on_progress({'phase': 'checking_environment'})
        sampling = next(r['mergedAdapter']['sampling'] for r in self.catalog['models'] if 'mergedAdapter' in r)
        expected = {'stages': [{'stage_id': 0, 'default_sampling_params': {
            'num_inference_steps': sampling['num_inference_steps'], 'guidance_scale': sampling['guidance_scale'],
            'extra_args': {'flow_shift': sampling['flow_shift']}}}]}
        if yaml.safe_load((self.bundle / 'sampling-4.yaml').read_text()) != expected:
            raise local_error('local_model_runtime')
        await self._run([self.python, '-I', '-B', '-c',
                         "from importlib.metadata import version; import torch; import sys; "
                         "sys.exit(0 if version('vllm-omni') == '0.35.0rc1' and version('vllm') == '0.35.0' "
                         "and torch.cuda.is_available() else 1)"], log_id='runtime', timeout=90)

    def snapshot_directory(self, artifact):
        if 'mergedAdapter' in artifact:
            return self.cache / artifact['id'].replace('-cuda-4step', '-4step')
        return super().snapshot_directory(artifact)

    def inspect_weights(self, item):
        path = self.snapshot_directory(item)
        try:
            size = sum(p.stat().st_size for p in path.rglob('*') if p.is_file())
            if 'requiredFiles' in item:
                return size, all((path / name).stat().st_size > 0 and (path / name).is_file()
                                 for name in item['requiredFiles'])
            expected = item['downloadBytes'] - sum(d['downloadBytes'] for d in item.get('dependencies', []))
            if 'mergedAdapter' not in item:
                return size, size == expected and (path / 'config.json').is_file()
            info = json.loads((path / 'ready.json').read_text())
            source = info.get('source') or (info.get('sft') if item['modelId'] == MODEL else None)
            if item['modelId'] == MODEL and 'source' in info:
                expected = 27229060886 + (path / 'ready.json').stat().st_size
            return size, (size == expected and (path / 'model_index.json').is_file()
                          and source == item['sourceRevision'] and info.get('lora') == item['revision']
                          and info.get('sha256') == item['mergedAdapter']['sha256'] and info.get('modules') == 252)
        except (OSError, ValueError, AttributeError):
            return 0, False

    def verify_weights(self, recipe):
        for item in (recipe, *recipe.get('dependencies', [])):
            if not self.inspect_weights(item)[1]:
                raise local_error('local_cuda_weights')

    @property
    def cleanup_python(self):
        return None

    def cached_weights(self, artifacts):
        requested = set(artifacts)
        result = {}
        for recipe in self.catalog['models']:
            for item in (recipe, *recipe.get('dependencies', [])):
                key = item['modelId'], item['revision']
                if key in requested:
                    result[key] = (str(self.snapshot_directory(item)), *self.inspect_weights(item))
        return result

    async def remove_weights(self, model_id, revision):
        raise local_error('local_weights_changed')

    async def download(self, recipe, revision, on_progress):
        if revision not in (None, recipe['revision']):
            raise local_error('local_cuda_weights')
        await asyncio.to_thread(self.verify_weights, recipe)
        on_progress(dict(phase='finalizing_download', revision=recipe['revision'], totalBytes=recipe['downloadBytes']))
        return str(self.snapshot_directory(recipe)), recipe['revision']

    def check_gpu_memory(self, minimum=16):
        if not self.gpu:
            raise local_error('local_cuda_probe')
        try:
            free = int(subprocess.check_output(['nvidia-smi', '-i', self.gpu.uuid,
                       '--query-gpu=memory.free', '--format=csv,noheader,nounits'], timeout=10))
        except (OSError, subprocess.SubprocessError, ValueError) as exc:
            raise local_error('local_cuda_probe') from exc
        if free < minimum * 1024:
            raise local_error('local_cuda_memory')

    async def launch(self, recipe, snapshot):
        if snapshot != str(self.snapshot_directory(recipe)):
            raise local_error('local_cuda_weights')
        await asyncio.to_thread(self.verify_weights, recipe)
        if recipe['kind'] == 'audio':
            await asyncio.to_thread(self.check_gpu_memory, 8)
            return await super().launch(recipe, snapshot)
        adapter = recipe['mergedAdapter']
        await asyncio.to_thread(self.check_gpu_memory)
        with socket.socket() as reservation:
            reservation.bind(('127.0.0.1', 0))
            port = reservation.getsockname()[1]
        token = secrets.token_hex(32)
        env = self.environment()
        env['VLLM_API_KEY'] = token
        args = [str(self.python), '-I', '-B', str(self.runtime / 'bin/vllm'), 'serve', snapshot,
                '--omni', '--host', '127.0.0.1', '--port', str(port), '--served-model-name', recipe['modelId'],
                '--deploy-config', str(self.bundle / 'sampling-4.yaml'), '--dtype', 'bfloat16',
                '--max-num-seqs', '1', '--enforce-eager', '--diffusion-attention-backend', 'TORCH_SDPA',
                '--diffusion-offload-config', json.dumps(OFFLOAD)]
        return await self.spawn_worker(recipe, args, env, port, token,
                                       image_adapter={'id': adapter['id'], 'sampling': adapter['sampling']})
