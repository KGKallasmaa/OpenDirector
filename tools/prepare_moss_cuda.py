"""Stage the Metal rank-64 adapter on the original SFT or Base weights before CUDA DLO."""
import argparse
import hashlib
import json
from pathlib import Path
import shutil
from tempfile import TemporaryDirectory

from safetensors.torch import load_file, save_file
import torch


CATALOG = Path(__file__).resolve().parents[1] / 'packages/core/src/opendirector/domain/local-model-recipes.json'
REVISIONS = {
    'moss-image-sft': 'a4d7d0e0fdb301ff373ef5db0dc3a51294d6a18c',
    'moss-image-base': 'a46e7c37af41c46a28bb19cc982de7edca2290d8',
}


def merge(base: Path, adapter: Path, target: Path, model: str):
    recipe = next(r for r in json.loads(CATALOG.read_text())['models'] if r['id'] == model)
    digest = recipe['optionalAdapter']['sha256']
    if base.name != recipe['revision']:
        raise ValueError(f"Expected snapshot directory {recipe['revision']}")
    with adapter.open('rb') as stream:
        if hashlib.file_digest(stream, 'sha256').hexdigest() != digest:
            raise ValueError('MOSS rank-64 adapter SHA-256 mismatch')
    if (base / 'ready.json').exists() or target.exists():
        raise ValueError('Use an unmerged MOSS snapshot and an unused destination')
    tensors = load_file(adapter)
    folder = base / 'transformer'
    index = json.loads((folder / 'diffusion_pytorch_model.safetensors.index.json').read_text())['weight_map']
    torch.backends.cuda.matmul.allow_tf32 = False
    count = 0
    with TemporaryDirectory(dir=target.parent) as tmp:
        out = Path(tmp) / 'staged'
        shutil.copytree(base, out, ignore=lambda path, names: [
            name for name in names if Path(path) == folder and name.endswith('.safetensors')])
        for shard in sorted(set(index.values())):
            if Path(shard).name != shard:
                raise ValueError(shard)
            weights = load_file(folder / shard)
            if set(weights) != {key for key, part in index.items() if part == shard}:
                raise ValueError(shard)
            for key, weight in weights.items():
                prefix = 'diffusion_model.' + key.removesuffix('.weight')
                if prefix + '.alpha' not in tensors:
                    continue
                down = tensors.pop(prefix + '.lora_down.weight').cuda()
                up = tensors.pop(prefix + '.lora_up.weight').cuda()
                alpha = tensors.pop(prefix + '.alpha').item()
                if down.shape[0] != 64 or up.shape[1] != 64 or alpha != 64:
                    raise ValueError(prefix)
                delta = up @ down
                if delta.shape != weight.shape:
                    raise ValueError(key)
                original = weight.cuda()
                merged = (original.float() + delta).to(weight.dtype)
                if not torch.isfinite(merged).all() or torch.equal(merged, original):
                    raise ValueError(key)
                weights[key] = merged.cpu()
                count += 1
            save_file(weights, out / 'transformer' / shard, metadata={'format': 'pt'})
            del weights
            print(shard, count, flush=True)
        if tensors or count != 252:
            raise ValueError('Incomplete projection mapping')
        (out / 'ready.json').write_text(json.dumps(dict(source=recipe['revision'], lora=REVISIONS[model], sha256=digest, modules=count)))
        out.rename(target)


if __name__ == '__main__':
    parser = argparse.ArgumentParser()
    parser.add_argument('--model', choices=REVISIONS, default='moss-image-sft')
    parser.add_argument('snapshot', type=Path)
    parser.add_argument('adapter', type=Path)
    parser.add_argument('destination', type=Path)
    args = parser.parse_args()
    merge(args.snapshot, args.adapter, args.destination, args.model)
