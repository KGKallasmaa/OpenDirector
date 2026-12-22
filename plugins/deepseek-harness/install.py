import concurrent.futures
from dataclasses import dataclass
from http.client import HTTPException
import json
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


def ranked(policy, candidates, sample):
    if policy.mode == 'auto':
        candidates = [*candidates, ORIGIN]
    with concurrent.futures.ThreadPoolExecutor(max_workers=9) as pool:
        delays = pool.map(lambda prefix: probe(prefix + sample, policy.timeout), candidates)
        timings = sorted((delay, prefix) for prefix, delay in zip(candidates, delays) if delay is not None)
    choices = [prefix for _, prefix in timings]
    if ORIGIN not in choices:
        choices.append(ORIGIN)
    return choices + [prefix for prefix in candidates if prefix not in choices][:2]


def install(version, config, root, uv='uv', indexes=()):
    args = ['--no-config', '--python', sys.executable, '--only-binary', ':all:']
    index = ['--index-url', ORIGINS['pip']]
    package = 'opendirector==' + version

    def official(timeout=420):
        subprocess.run([uv, 'pip', 'install', *args, *index, package], check=True, timeout=timeout)

    try:
        policy = policy_for(config)
    except (OSError, ValueError, RecursionError):
        return official()
    health = root / 'mirror-cooldowns.json'
    try:
        cooldowns = json.loads(health.read_text())
        if not isinstance(cooldowns, dict) or not all(type(x) in (float, int) for x in cooldowns.values()):
            cooldowns = {}
    except (OSError, ValueError):
        cooldowns = {}
    candidates = [p for p in policy.mirrors['pypi'] if p != ORIGIN and cooldowns.get(p, 0) <= time.time()]
    if policy.mode == 'official-only':
        indexes = [ORIGINS['pip']]
    elif policy.mode == 'custom' or policy.mirrors['pip']:
        indexes = [index for index in indexes if index in policy.mirrors['pip'] or index == ORIGINS['pip']]
    sources = list(indexes or [ORIGINS['pip']])
    if not candidates and sources == [ORIGINS['pip']]:
        return official()
    lock = Path.cwd() / 'pylock.toml'
    for source in sources:
        if source != ORIGINS['pip'] and cooldowns.get(source, 0) > time.time():
            continue
        try:
            lock.unlink(missing_ok=True)
            subprocess.run([uv, 'pip', 'compile', '-', *args, '--index-url', source,
                            '--format', 'pylock.toml', '-o', str(lock)],
                           input=package.encode(), check=True, stdout=subprocess.DEVNULL,
                           timeout=120 if len(sources) == 1 else 45)
            original = lock.read_text(encoding='utf-8')
            packages = tomllib.loads(original)['packages']
            wheel = next(pkg for pkg in packages if pkg['name'] == 'opendirector')['wheels'][0]['url']
            if source != ORIGINS['pip']:
                subprocess.run([uv, 'pip', 'install', *args, '--no-index', '--require-hashes', '-r', str(lock)],
                               check=True, timeout=420)
                return
            if not wheel.startswith(ORIGIN):
                raise ValueError
            for prefix in ranked(policy, candidates, wheel[len(ORIGIN):]):
                try:
                    if prefix == ORIGIN:
                        return official(120 if len(sources) > 1 else 420)
                    lock.write_text(original.replace(ORIGIN, prefix), encoding='utf-8')
                    subprocess.run([uv, 'pip', 'install', *args, '--no-index', '--require-hashes', '-r', str(lock)],
                                   check=True, timeout=120)
                    return
                except (subprocess.SubprocessError, OSError):
                    if prefix != ORIGIN:
                        cooldowns[prefix] = time.time() + policy.cooldown
                        health.write_text(json.dumps(cooldowns))
        except (subprocess.SubprocessError, KeyError, IndexError, StopIteration, ValueError):
            if source != ORIGINS['pip']:
                cooldowns[source] = time.time() + policy.cooldown
                health.write_text(json.dumps(cooldowns))
            elif len(sources) == 1:
                return official()
    raise RuntimeError('downloadFailed')


if __name__ == '__main__':
    install(sys.argv[1], Path(sys.argv[2]), Path(sys.argv[3]), sys.argv[4], json.loads(sys.argv[5]))
