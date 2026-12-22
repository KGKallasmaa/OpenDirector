import concurrent.futures
from dataclasses import dataclass
from http.client import HTTPException
from pathlib import Path
import re
import subprocess
import sys
import time
import tomllib
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

DEFAULTS = Path(__file__).with_name('download-sources.toml')
CONFIG = tomllib.loads(DEFAULTS.read_text(encoding='utf-8'))
ORIGINS = {key: source['official'] for key, source in CONFIG['sources'].items()}
LOCKED = ('pypi', 'torch-mac', 'github')
ORIGIN = ORIGINS['pypi']


@dataclass(frozen=True)
class Policy:
    mode: str
    mirrors: dict[str, list[str]]
    timeout: float
    cooldown: int


def mirrors_for(name, values):
    if not isinstance(values, list) or len(values) > 8:
        raise ValueError
    normalized = []
    for url in values:
        if not isinstance(url, str) or not re.fullmatch(r'https://[a-zA-Z0-9.-]+(?::[0-9]+)?(?:/[a-zA-Z0-9._/-]*)?', url):
            raise ValueError
        if '..' in url or urlsplit(url).port == 0 or len(url) > 512:
            raise ValueError
        normalized.append(url.rstrip('/') + ('/' if name in LOCKED else ''))
    return list(dict.fromkeys(normalized))


def policy_for(root: Path) -> Policy:
    defaults = CONFIG
    path = root / DEFAULTS.name
    user = tomllib.loads(path.read_text(encoding='utf-8')) if path.exists() else {}
    version = user.get('version', 1)
    if user.keys() - {'version', 'policy', 'sources'} or type(version) is not int or version != 1:
        raise ValueError
    policy = defaults['policy'].copy()
    options = user.get('policy', {})
    sources = user.get('sources', {})
    if not isinstance(options, dict) or options.keys() - policy.keys():
        raise ValueError
    if not isinstance(sources, dict) or sources.keys() - ORIGINS.keys():
        raise ValueError
    policy.update(options)
    mode = policy['mode']
    if mode not in ('auto', 'prefer-mirrors', 'official-only', 'custom'):
        raise ValueError
    timeout, cooldown = policy['probe_timeout_ms'], policy['cooldown_seconds']
    if type(timeout) is not int or not 100 <= timeout <= 15000 or type(cooldown) is not int or not 0 <= cooldown <= 86400:
        raise ValueError
    mirrors = {}
    for name in ORIGINS:
        source = sources.get(name, {})
        if not isinstance(source, dict) or source.keys() - {'official', 'mirrors'}:
            raise ValueError
        if source.get('official', ORIGINS[name]) != ORIGINS[name]:
            raise ValueError
        builtin = [] if mode == 'custom' else defaults['sources'][name]['mirrors']
        mirrors[name] = mirrors_for(name, source.get('mirrors', builtin)) if mode != 'official-only' else []
    return Policy(mode, mirrors, timeout / 1000, cooldown)


def probe(url, timeout):
    start = time.monotonic()
    try:
        request = Request(url, headers={'Range': 'bytes=0-3'})
        with urlopen(request, timeout=timeout) as response:
            if response.status in (200, 206) and response.read(4) == b'PK\x03\x04':
                return time.monotonic() - start
    except (HTTPException, OSError, ValueError):
        pass
    return None


def install(version, config, uv='uv', index=None, prefix=None):
    args = ['--no-config', '--python', sys.executable, '--only-binary', ':all:']
    package = 'opendirector==' + version
    try:
        policy = policy_for(config)
    except (OSError, ValueError, RecursionError):
        if index not in (None, ORIGINS['pip']) or prefix not in (None, '', ORIGIN):
            raise
        policy = None
    index = index or ORIGINS['pip']
    if index != ORIGINS['pip'] and index not in policy.mirrors['pip']:
        raise ValueError('index')
    if prefix and prefix != ORIGIN and prefix not in policy.mirrors['pypi']:
        raise ValueError('prefix')
    lock = Path.cwd() / 'pylock.toml'
    lock.unlink(missing_ok=True)
    subprocess.run([uv, 'pip', 'compile', '-', *args, '--index-url', index,
                    '--format', 'pylock.toml', '-o', str(lock)],
                   input=package.encode(), check=True, stdout=subprocess.DEVNULL, timeout=120)
    if index == ORIGINS['pip']:
        original = lock.read_text(encoding='utf-8')
        packages = tomllib.loads(original)['packages']
        wheel = next(pkg for pkg in packages if pkg['name'] == 'opendirector')['wheels'][0]['url']
        if not wheel.startswith(ORIGIN):
            raise ValueError('wheel')
        if not prefix and policy:
            candidates = policy.mirrors['pypi']
            with concurrent.futures.ThreadPoolExecutor(max_workers=8) as pool:
                delays = pool.map(lambda base: probe(base + wheel[len(ORIGIN):], policy.timeout), candidates)
                verified = ((delay, base) for base, delay in zip(candidates, delays) if delay is not None)
                prefix = min(verified, default=(0, ORIGIN))[1]
        if prefix and prefix != ORIGIN:
            lock.write_text(original.replace(ORIGIN, prefix), encoding='utf-8')
    subprocess.run([uv, 'pip', 'install', *args, '--no-index', '--require-hashes', '-r', str(lock)],
                   check=True, timeout=420)


if __name__ == '__main__':
    install(sys.argv[1], Path(sys.argv[2]), sys.argv[3], sys.argv[4], sys.argv[5])
