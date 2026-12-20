import { projectLinks } from './projects.js'
import { existsSync, readFileSync, mkdirSync, writeFileSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'

const home = homedir()
const root = join(process.env.DSH_HOME || join(home, '.dsh'), 'opendirector-connector')
const bin = join(root, 'runtime/bin/opendirector')
const appBin = '/Applications/OpenDirector.app/Contents/Resources/runtime/bin'
const desktopCli = [join(appBin, 'opendirector'), join(home, '.local/bin/opendirector')].find((p) =>
  existsSync(p),
)
const run = promisify(execFile)
const env = {
  ...process.env,
  PATH: [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', appBin, process.env.PATH].join(':'),
}
const read = (file) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch (e) {
    if (e.code !== 'ENOENT') throw e
  }
}
function save(key, value) {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const path = join(root, key + '.json')
  writeFileSync(path + '.tmp', JSON.stringify(value), { mode: 0o600 })
  renameSync(path + '.tmp', path)
}
export function address(input, remote = false) {
  const url = new URL(input)
  const local = ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== '/' ||
    !((local && url.protocol === 'http:' && url.port) || (remote && url.protocol === 'https:'))
  )
    throw Error('address')
  return url.origin
}
export function discover() {
  const roots = [
    process.env.OPENDIRECTOR_ROOT,
    join(home, '.opendirector'),
    join(home, 'Library/Application Support/OpenDirector/workspace'),
  ]
  for (const path of roots.filter(Boolean)) {
    try {
      const d = read(join(path, '.opendirector/server.json'))
      if (d?.mode === 'desktop' && d.version === 1 && d.workspace) {
        return { kind: 'desktop', url: address(d.url), workspace: d.workspace }
      }
    } catch {}
  }
}
async function probe(target) {
  if (!target) return null
  try {
    const get = async (path) => {
      const r = await fetch(address(target.url, target.kind === 'remote') + path, {
        redirect: 'error',
        signal: AbortSignal.timeout(3500),
        headers: { 'X-OpenDirector-Request': '1' },
      })
      if (!r.ok) throw Error('offline')
      return r.json()
    }
    const [health, metadata] = await Promise.all([
      get('/api/health'),
      get(target.kind === 'desktop' ? '/api/updates' : '/openapi.json'),
    ])
    if (health.status !== 'ok') return null
    if (target.kind === 'desktop') {
      if (metadata.installation !== 'desktop' || !metadata.current) return null
      return { ...target, version: metadata.current }
    }
    if (!metadata.info?.title?.includes('OpenDirector') || !metadata.info.version) return null
    return { ...target, version: metadata.info.version }
  } catch {
    return null
  }
}
export function boundTarget(saved, desktop) {
  if (saved?.kind === 'local') return localRecord()
  if (saved?.kind !== 'desktop') return saved
  return desktop?.workspace === saved.workspace ? desktop : null
}
const binding = () => read(join(root, 'connection.json'))
function localRecord() {
  const record = read(join(root, 'workspace/.opendirector/server.json'))
  if (record?.mode === 'api' && record.version === 1) return { kind: 'local', url: address(record.url) }
}
let phase = '',
  active = '',
  revision = 0
const info = (t) => t && { kind: t.kind, url: t.url, version: t.version }
export async function status() {
  const before = revision
  const saved = binding()
  const desktop = discover()
  const target = boundTarget(saved, desktop)
  const detected = probe(desktop)
  const [connected, available] = await Promise.all([
    target && target === desktop ? detected : probe(target),
    detected,
  ])
  if (before !== revision) return status()
  return {
    revision,
    bound: info(saved),
    connected: info(connected),
    desktop: info(available),
    remoteUrl: saved?.kind === 'remote' ? saved.url : read(join(root, 'remote.json'))?.url,
    installed: existsSync(bin),
    phase,
    active,
  }
}
async function freePort() {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve))
  const port = server.address().port
  await new Promise((resolve) => server.close(resolve))
  return port
}
async function startLocal() {
  const previous = localRecord()
  if (previous && (await probe(previous))) return previous
  phase = 'starting'
  const port = await freePort()
  const target = { kind: 'local', url: 'http://127.0.0.1:' + port }
  mkdirSync(join(root, 'workspace'), { recursive: true, mode: 0o700 })
  const child = spawn(bin, ['serve', '--port', String(port)], {
    cwd: root,
    env: { ...env, OPENDIRECTOR_ROOT: join(root, 'workspace') },
    detached: true,
    stdio: 'ignore',
  })
  let failed = false
  child.on('error', () => {
    failed = true
  })
  child.unref()
  for (let i = 0; i < 80 && !failed && child.exitCode === null; i++) {
    await delay(350)
    if (localRecord()?.url === target.url && (await probe(target))) return target
  }
  throw Error('startFailed')
}
async function install() {
  phase = 'preparing'
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const tool of ['uv', 'ffmpeg', 'ffprobe']) {
    await run(tool, [tool === 'uv' ? '--version' : '-version'], { env, timeout: 10000 }).catch(() => {
      throw Error('dependencies')
    })
  }
  await run('uv', ['venv', '--allow-existing', '--python', '3.12', join(root, 'runtime')], {
    env,
    timeout: 240000,
  })
  phase = 'downloading'
  await run(
    'uv',
    [
      'pip',
      'install',
      '--python',
      join(root, 'runtime/bin/python'),
      '--only-binary',
      ':all:',
      '--index-url',
      'https://pypi.org/simple',
      'opendirector==0.1.8',
    ],
    { env, timeout: 600000 },
  )
  return startLocal()
}
export async function change(action, input, expected) {
  if (expected !== revision) throw Error('changed')
  if (active) throw Error('busy')
  const saved = binding()
  if (action === 'disconnect') {
    if (saved?.kind === 'remote') save('remote', { url: saved.url })
    save('connection', null)
    revision++
    phase = ''
    return
  }
  if (action === 'install' && existsSync(bin)) throw Error('changed')
  const desktop = discover()
  if (action === 'desktop' && (!desktop || desktop.url !== input)) throw Error('changed')
  if (action === 'remote') input = address(input, true)
  if (!['install', 'restart', 'local', 'desktop', 'remote', 'retry'].includes(action)) throw Error('invalid')
  if (action === 'retry' && !saved) throw Error('changed')
  active = ['install', 'restart'].includes(action) ? 'local' : action === 'retry' ? saved?.kind : action
  phase = 'checking'
  try {
    let target
    switch (action) {
      case 'desktop':
        target = desktop
        break
      case 'remote':
        target = { url: input, kind: 'remote' }
        break
      case 'retry':
        target = boundTarget(saved, desktop)
        break
      case 'local':
        target = await startLocal()
        break
      case 'restart':
        if (saved?.kind !== 'local') throw Error('changed')
        target = await startLocal()
        break
      case 'install':
        target = await install()
        break
      default:
        throw Error('invalid')
    }
    const checked = await probe(target)
    if (!checked) throw Error('offline')
    if (action === 'remote' || saved?.kind === 'remote')
      save('remote', { url: action === 'remote' ? checked.url : saved.url })
    save('connection', checked)
    revision++
    phase = ''
  } catch (e) {
    phase = ['offline', 'startFailed', 'dependencies'].includes(e.message)
      ? e.message
      : action === 'install'
        ? 'installFailed'
        : 'offline'
    throw Error(phase)
  } finally {
    active = ''
  }
}

export async function connectionInfo(query, signal) {
  const before = revision
  const t = await probe(boundTarget(binding(), discover()))
  if (!t) return { status: 'not_connected' }
  const cli = t.kind === 'local' ? bin : desktopCli || (existsSync(bin) ? bin : null)
  if (!cli) return { status: 'cli_missing' }
  const { stdout } = await run(cli, ['--url', t.url, 'capabilities'], {
    env,
    signal,
    timeout: 15000,
    maxBuffer: 8388608,
  })
  if (before !== revision) return { status: 'changed' }
  const commands = JSON.parse(stdout).commands
  const catalog = query
    ? commands.filter((c) => c.command.startsWith(query)).slice(0, 15)
    : [...new Set(commands.map((c) => c.command.split(' ')[0]))]
  return { status: 'connected', ...info(t), cli, catalog }
}

export async function listProjects(origin, signal) {
  const before = revision
  const target = boundTarget(binding(), discover())
  if (!target || origin !== target.url) throw Error('changed')
  const response = await fetch(
    address(target.url, target.kind === 'remote') + '/api/creation/projects?navigation=true',
    {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { 'X-OpenDirector-Request': '1' },
    },
  )
  if (!response.ok) throw Error('offline')
  const workspace =
    target.kind === 'local' ? join(root, 'workspace') : target.kind === 'desktop' ? target.workspace : null
  const links = await projectLinks((await response.json()).projects, workspace)
  if (before !== revision) throw Error('changed')
  return links
}
