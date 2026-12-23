import { parse } from 'smol-toml'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

const defaults = parse(readFileSync(new URL('./download-sources.toml', import.meta.url), 'utf8'))
const bootstrap = {
  github: ['https://gh-proxy.com/https://github.com/'],
}
const exec = promisify(execFile)
const cooldowns = new Map()
const curl =
  process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/curl.exe') : '/usr/bin/curl'

function fields(value, allowed) {
  if (
    !value ||
    Object.prototype.toString.call(value) !== '[object Object]' ||
    Object.keys(value).some((key) => !Object.hasOwn(allowed, key))
  )
    throw Error('invalid')
}

function mirror(url, locked) {
  if (
    typeof url !== 'string' ||
    url.length > 512 ||
    url.includes('..') ||
    !/^https:\/\/[a-zA-Z0-9.-]+(?::[0-9]+)?(?:\/[a-zA-Z0-9._/-]*)?$/.test(url) ||
    new URL(url).port === '0'
  )
    throw Error('invalid')
  return url.replace(/\/+$/, '') + (locked ? '/' : '')
}

export function downloadPolicy(config) {
  let user = {}
  try {
    if (config) user = parse(readFileSync(join(config, 'download-sources.toml'), 'utf8'))
    fields(user, defaults)
    if (user.version !== undefined && user.version !== 1) throw Error('invalid')
    fields(user.policy ?? {}, defaults.policy)
    fields(user.sources ?? {}, defaults.sources)
    const {
      mode,
      probe_timeout_ms: timeout,
      cooldown_seconds: cooldown,
    } = { ...defaults.policy, ...user.policy }
    if (
      !['auto', 'custom', 'prefer-mirrors', 'official-only'].includes(mode) ||
      !Number.isInteger(timeout) ||
      timeout < 100 ||
      timeout > 15000 ||
      !Number.isInteger(cooldown) ||
      cooldown < 0 ||
      cooldown > 86400
    )
      throw Error('invalid')
    const sources = {}
    for (const [name, { official, mirrors }] of Object.entries(defaults.sources)) {
      const override = user.sources?.[name] ?? {}
      fields(override, defaults.sources[name])
      if (override.official !== undefined && override.official !== official) throw Error('invalid')
      const list = override.mirrors ?? (mode === 'custom' ? [] : (bootstrap[name] ?? mirrors))
      if (!Array.isArray(list) || list.length > 8) throw Error('invalid')
      const normalized = override.mirrors
        ? list.map((url) => mirror(url, ['pypi', 'torch-mac', 'github'].includes(name)))
        : list
      sources[name] = {
        official,
        mirrors: mode === 'official-only' ? [] : [...new Set(normalized)].filter((url) => url !== official),
      }
    }
    return {
      mode,
      timeout,
      cooldown,
      sources,
      atomgit: ['auto', 'prefer-mirrors'].includes(mode) && !user.sources?.github?.mirrors,
    }
  } catch (error) {
    if (error.code === 'ENOENT') return downloadPolicy()
    return {
      mode: 'official-only',
      timeout: 3000,
      cooldown: 0,
      sources: Object.fromEntries(
        Object.entries(defaults.sources).map(([name, { official }]) => [name, { official, mirrors: [] }]),
      ),
    }
  }
}

async function probe(url, timeout) {
  const start = performance.now()
  const { stdout } = await exec(
    curl,
    [
      '-q',
      '-fsSL',
      '--proto',
      '=https',
      '--range',
      '0-3',
      '--max-filesize',
      '65536',
      '-o',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
      '-w',
      '%{http_code}',
      url,
    ],
    { timeout, windowsHide: true },
  )
  if (!['200', '206'].includes(stdout)) throw Error('unavailable')
  return performance.now() - start
}

export function availableMirrors(policy, name) {
  return policy.sources[name].mirrors.filter((url) => !(cooldowns.get(url) > Date.now()))
}

export async function selectSource(policy, name, suffix, measure = probe) {
  if (policy.selections?.has(name)) return policy.selections.get(name)
  const { official } = policy.sources[name]
  const candidates = availableMirrors(policy, name)
  const times = await Promise.allSettled(candidates.map((url) => measure(url + suffix, policy.timeout)))
  let selected = official
  let best = Infinity
  for (const [i, time] of times.entries()) {
    if (time.status === 'fulfilled' && time.value < best) {
      selected = candidates[i]
      best = time.value
    }
  }
  policy.selections?.set(name, selected)
  return selected
}

export function failedSource(policy, name, url) {
  if (url !== policy.sources[name].official) cooldowns.set(url, Date.now() + policy.cooldown * 1000)
}
