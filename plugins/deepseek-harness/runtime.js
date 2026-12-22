import { layout, servicePath, launchWindowsService, windowsService } from './local-runtime.js'
import { canUpgradeWindows } from './windows-upgrade.js'
import { upgradeDesktop, desktopState, ensureDesktop } from './desktop-upgrade.js'
import {
  desktopInstaller,
  hostPlatform,
  installerSources,
  verifyUpgrade,
  desktopOffer,
  installedVersion,
  localChecker,
  resolveWheel,
  uvEnvironment,
} from './updates.js'
import { projectLinks } from './projects.js'
import {
  lstatSync,
  mkdtempSync,
  rmSync,
  realpathSync,
  existsSync,
  readFileSync,
  mkdirSync,
  writeFileSync,
  renameSync,
} from 'node:fs'
import { rm } from 'node:fs/promises'
import { basename, delimiter, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { homedir } from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { createServer } from 'node:net'

const home = homedir()
const root = join(process.env.DSH_HOME || join(home, '.dsh'), 'opendirector-connector')
const expand = (path) => resolve(path.replace(/^~(?=[\\/]|$)/, () => home))
const workspace = process.env.OPENDIRECTOR_ROOT
  ? expand(process.env.OPENDIRECTOR_ROOT)
  : process.env.OPENDIRECTOR_DESKTOP_DATA
    ? join(expand(process.env.OPENDIRECTOR_DESKTOP_DATA), 'workspace')
    : join(home, '.opendirector')
function runtimeRoot() {
  const id = read(join(root, 'active-runtime.json'))
  if (id == null) return root
  if (typeof id !== 'string' || !/^runtime-[a-zA-Z0-9]{6}$/.test(id)) throw Error('invalid')
  return join(root, id)
}
const binary = () => layout(runtimeRoot()).cli
const appBin = '/Applications/OpenDirector.app/Contents/Resources/runtime/bin'
const desktopCli = () =>
  [join(appBin, 'opendirector'), join(home, '.local/bin/opendirector')].find((p) => existsSync(p))
const run = promisify(execFile)
function pythonEnv(source) {
  const child = { ...source }
  for (const key of Object.keys(child)) {
    if (key.toUpperCase() === 'PYTHONIOENCODING') delete child[key]
  }
  return { ...child, PYTHONIOENCODING: 'utf-8' }
}
const env = { ...process.env }
for (const key of Object.keys(env)) {
  if (key.toUpperCase() === 'PATH') delete env[key]
}
env.PATH = servicePath(home, appBin)
const preview = localChecker(() => resolveWheel(null, env.PATH))
let installingVersion
const localUpdates = localChecker(() => resolveWheel(runtimeRoot(), env.PATH))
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
  try {
    const d = read(join(workspace, '.opendirector/server.json'))
    if (
      d?.mode === 'desktop' &&
      d.version === 1 &&
      realpathSync.native(d.workspace) === realpathSync.native(workspace)
    )
      return { kind: 'desktop', url: address(d.url), workspace: d.workspace }
  } catch {}
}
async function probe(target, includeUpdates = false) {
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
      const desktop = { ...target, version: metadata.current }
      if (includeUpdates && metadata.platform && metadata.platform === hostPlatform()) {
        desktop.update = desktopOffer(metadata)
        desktop.platform = metadata.platform
        desktop.installer = desktopInstaller(metadata)
      }
      return desktop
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
  try {
    const record = read(join(workspace, '.opendirector/server.json'))
    if (!record) return undefined
    const { pid, port, url, workspace: path } = record
    if (
      record.mode !== 'api' ||
      record.version !== 1 ||
      !Number.isSafeInteger(pid) ||
      pid <= 1 ||
      !Number.isInteger(port) ||
      port < 1 ||
      port > 65535 ||
      url !== 'http://127.0.0.1:' + port ||
      !path ||
      realpathSync.native(path) !== realpathSync.native(workspace)
    )
      return undefined
    if (process.platform === 'win32') process.kill(pid, 0)
    return { kind: 'local', url, port, pid, workspace: path }
  } catch {
    return undefined
  }
}
function owned(record) {
  if (!record) return false
  const owner = read(join(root, 'owner.json'))
  return owner?.pid === record.pid && owner.url === record.url && owner.workspace === record.workspace
}
async function existingService() {
  const record = localRecord()
  const target = await probe(record || discover())
  if (target) return target
  const pid = record?.pid ?? read(join(workspace, '.opendirector/server.json'))?.pid
  if (Number.isSafeInteger(pid) && pid > 1) {
    try {
      process.kill(pid, 0)
    } catch (error) {
      if (error.code === 'ESRCH') return
    }
    throw Error('offline')
  }
}
let downloadProgress
function desktopProgress(value, progress) {
  phase = value
  downloadProgress = progress
}
let localError
let phase = '',
  active = '',
  revision = 0
const info = (t) => t && { kind: t.kind, url: t.url, version: t.version }
export async function status(refresh = false) {
  const before = revision
  const saved = binding()
  const desktop = discover()
  const target = boundTarget(saved, desktop)
  const detected = probe(desktop, true)
  const record = target?.kind === 'local' ? target : localRecord()
  const local = probe(record)
  const [connected, available, healthy] = await Promise.all([
    target?.kind === 'local' ? local : target && target === desktop ? detected : probe(target),
    detected,
    local,
  ])
  const [desktopStatus, running, desktopCanUpgrade] = await Promise.all([
    available ? 'found' : desktopState(),
    owned(record) ? localPower(record, healthy) : null,
    process.platform === 'win32'
      ? !active && canUpgradeWindows(available)
      : Boolean(available?.installer && existsSync('/Applications/OpenDirector.app')),
  ])
  if (before !== revision) return status()
  const installed = existsSync(binary())
  const version = installed && !active ? installedVersion(runtimeRoot()) : undefined
  return {
    revision,
    autoConnect: saved !== null,
    bound: info(saved),
    connected: info(connected),
    desktop: info(available),
    desktopState: desktopStatus,
    remoteUrl: saved?.kind === 'remote' ? saved.url : read(join(root, 'remote.json'))?.url,
    desktopUpdate: available?.update,
    desktopInstaller: available?.installer,
    desktopMirror: available?.installer && installerSources(available.update, available.platform, 'zh-CN')[0],
    desktopCanUpgrade,
    desktopManualQuit: desktopCanUpgrade && process.platform === 'win32',
    installed,
    uninstallId:
      installed && !active && !record && !available && version
        ? runtimeId(runtimeRoot(), version)
        : undefined,
    installingVersion,
    install: !installed && !active && !healthy && !available ? preview(null, refresh) : undefined,
    shared: !running ? info(healthy) : undefined,
    localError: healthy ? undefined : localError,
    local: installed && !available && (!healthy || running) && !active ? localUpdates(version) : undefined,
    running,
    phase,
    downloadProgress: active === 'desktop' && phase === 'desktopDownload' ? downloadProgress : undefined,
    active,
  }
}
async function checkPort(port) {
  const server = createServer()
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  await new Promise((resolve) => server.close(resolve))
}

export async function freePort(check = checkPort) {
  for (let port = 18000; port <= 65535; port++) {
    try {
      await check(port)
      return port
    } catch (e) {
      if (e.code !== 'EADDRINUSE') throw e
    }
  }
  throw Error('startFailed')
}

const launchctl = (...args) => run('/bin/launchctl', args, { timeout: 10000 })
function serviceId() {
  const id = createHash('sha256')
    .update(realpathSync(root))
    .update('\0')
    .update(workspace)
    .digest('hex')
    .slice(0, 16)
  return 'app.opendirector.dsh.' + id
}

async function unloadIdleService(retries = 0) {
  if (process.platform === 'win32') return
  const service = 'gui/' + process.getuid() + '/' + serviceId()
  let stdout
  try {
    stdout = (await launchctl('print', service)).stdout
  } catch (e) {
    if (e.code === 113 || e.code === 3) return
    throw e
  }
  if (!/^\s*state = (not running|exited)\s*$/m.test(stdout) || /^\s*pid = \d+/m.test(stdout)) {
    if (!retries) throw Error('startFailed')
    await delay(150)
    return unloadIdleService(retries - 1)
  }
  await launchctl('bootout', service)
}

async function launchLocal(port) {
  mkdirSync(workspace, { recursive: true, mode: 0o700 })
  if (process.platform === 'win32') {
    const childEnv = uvEnvironment(env.PATH, home)
    return launchWindowsService(
      realpathSync.native(binary()),
      realpathSync.native(workspace),
      port,
      pythonEnv(childEnv),
    )
  }
  await unloadIdleService()
  const label = serviceId()
  const file = join(root, label + '.plist')
  const job = {
    Label: label,
    ProgramArguments: [binary(), 'serve', '--port', String(port)],
    WorkingDirectory: root,
    EnvironmentVariables: pythonEnv({ OPENDIRECTOR_ROOT: workspace, PATH: env.PATH }),
    RunAtLoad: true,
    KeepAlive: false,
  }
  const tmp = file + '.' + randomUUID()
  try {
    writeFileSync(tmp, JSON.stringify(job), { mode: 0o600, flag: 'wx' })
    await run('/usr/bin/plutil', ['-convert', 'xml1', tmp])
    renameSync(tmp, file)
    await launchctl('bootstrap', 'gui/' + process.getuid(), file)
  } finally {
    rmSync(tmp, { force: true })
  }
}

async function startLocal() {
  const existing = await existingService()
  if (existing) return existing
  if (!existsSync(binary())) throw Error('changed')
  phase = 'starting'
  try {
    const port = await freePort()
    const child = await launchLocal(port)
    for (let i = 0; i < 80; i++) {
      await delay(350)
      if (child && (child.exitCode !== null || child.signalCode)) throw Error('serviceExited')
      const target = localRecord()
      if (target?.url === 'http://127.0.0.1:' + port && (await probe(target))) {
        save('owner', target)
        return target
      }
    }
  } catch (error) {
    if (error.message === 'serviceExited') throw error
    throw Error('startFailed')
  }
  throw Error('startTimeout')
}
export async function localPower(record, healthy, verify = verifyLocalProcess) {
  if (!record) return null
  const { url, pid } = record
  if (healthy) return { url, pid }
  try {
    await verify(record)
    return { url, pid, unhealthy: true }
  } catch {
    return null
  }
}

async function verifyLocalProcess({ pid, port }) {
  if (process.platform === 'win32') return windowsService(realpathSync.native(binary()), { pid, port })
  const inspect = async (id, format) =>
    (await run('/bin/ps', ['-ww', '-p', String(id), '-o', format], { timeout: 2500 })).stdout.trim()
  const server = await inspect(pid, 'ppid=,command=')
  const parent = Number(server.split(/\s+/)[0])
  if (
    !Number.isSafeInteger(parent) ||
    parent <= 1 ||
    !server.includes(' -m opendirector_api.server --port ' + port + ' ')
  )
    throw Error('stopFailed')
  const launcher = await inspect(parent, 'command=')
  if (!launcher.endsWith(' ' + binary() + ' serve --port ' + port)) throw Error('stopFailed')
  const { stdout } = await run(
    '/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(pid), '-iTCP:' + port, '-sTCP:LISTEN', '-Fn'],
    { timeout: 3000 },
  )
  if (!stdout.split('\n').includes('n127.0.0.1:' + port) || (await inspect(pid, 'ppid=,command=')) !== server)
    throw Error('stopFailed')
}

async function stopLocal(expected) {
  const record = localRecord()
  if (!owned(record) || record.pid !== expected?.pid || record.url !== expected?.url) throw Error('changed')
  if (process.platform === 'win32') {
    await windowsService(realpathSync.native(binary()), record, true)
    return
  }
  await verifyLocalProcess(record)
  const { pid } = record
  process.kill(pid, 'SIGTERM')
  for (let n = 0; n < 80; n++) {
    await delay(150)
    try {
      process.kill(pid, 0)
    } catch (e) {
      if (e.code === 'ESRCH') return unloadIdleService(40)
      throw e
    }
  }
  throw Error('stopFailed')
}

async function prepareRuntime(dir, requestedVersion) {
  const options = { cwd: dir, env: uvEnvironment(env.PATH, home) }
  phase = 'preparing'
  mkdirSync(root, { recursive: true, mode: 0o700 })
  for (const tool of ['uv', 'ffmpeg', 'ffprobe']) {
    await run(tool, [tool === 'uv' ? '--version' : '-version'], { env, timeout: 10000 }).catch(() => {
      throw Error({ uv: 'missingUv', ffmpeg: 'missingFfmpeg', ffprobe: 'missingFfprobe' }[tool])
    })
  }
  phase = 'creatingRuntime'
  await run('uv', ['venv', '--no-config', '--allow-existing', '--python', '3.12', join(dir, 'runtime')], {
    ...options,
    timeout: 240000,
  })
  phase = 'downloading'
  const version = requestedVersion ?? (await resolveWheel(dir, env.PATH, 120000))
  installingVersion = version
  const config =
    process.env.OPENDIRECTOR_LOCAL_MODELS_ROOT || join(workspace, '.opendirector/local-inference')
  await run(
    layout(dir).python,
    ['-I', fileURLToPath(new URL('./install.py', import.meta.url)), version, resolve(config), root],
    {
      ...options,
      timeout: 600000,
    },
  )
  phase = 'checkingRuntime'
  if (installedVersion(dir) !== version) throw Error('installFailed')
  await run(layout(dir).cli, ['--help'], { ...options, env: pythonEnv(options.env), timeout: 30000 })
}

function runtimeId(dir, version) {
  return (dir === root ? 'runtime' : basename(dir)) + ':' + version
}

function assertStopped(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return
  try {
    process.kill(pid, 0)
  } catch (error) {
    if (error.code === 'ESRCH') return
  }
  throw Error('changed')
}

function checkRemoval(id) {
  const dir = runtimeRoot()
  const version = installedVersion(dir)
  if (
    !version ||
    id !== runtimeId(dir, version) ||
    !existsSync(layout(dir).cli) ||
    localRecord() ||
    discover()
  )
    throw Error('changed')
  const runtime = join(dir, 'runtime')
  if (
    !lstatSync(dir).isDirectory() ||
    !lstatSync(runtime).isDirectory() ||
    !lstatSync(join(runtime, 'pyvenv.cfg')).isFile()
  )
    throw Error('uninstallFailed')
  assertStopped(read(join(root, 'owner.json'))?.pid)
  const path = realpathSync.native(runtime)
  for (const folder of new Set([workspace, join(root, 'workspace'), join(home, '.opendirector')])) {
    const target = existsSync(folder) ? realpathSync.native(folder) : resolve(folder)
    const suffix = relative(path, target)
    if (!isAbsolute(suffix) && suffix !== '..' && !suffix.startsWith('..' + sep))
      throw Error('uninstallFailed')
    if (folder === join(root, 'workspace')) {
      const record = read(join(folder, '.opendirector/server.json'))
      if (record?.mode === 'api') assertStopped(record.pid)
    }
  }
  return runtime
}

async function uninstall(id, saved) {
  checkRemoval(id)
  await unloadIdleService()
  const runtime = checkRemoval(id)
  const removed = join(root, '.uninstall-' + randomUUID())
  if (saved?.kind === 'local') save('connection', null)
  save('owner', null)
  renameSync(runtime, removed)
  localError = undefined
  await rm(removed, { recursive: true, maxRetries: 5, retryDelay: 200 })
}

async function install() {
  mkdirSync(root, { recursive: true, mode: 0o700 })
  const dir = mkdtempSync(join(root, 'runtime-'))
  try {
    await prepareRuntime(dir)
    save('active-runtime', basename(dir))
  } catch (error) {
    rmSync(dir, { recursive: true, force: true })
    throw error
  }
  return startLocal()
}

async function upgrade(input) {
  const previous = runtimeRoot()
  const check = () => {
    if (runtimeRoot() !== previous || !existsSync(binary())) throw Error('changed')
    const record = localRecord()
    if ((record && !owned(record)) || discover()) throw Error('changed')
    verifyUpgrade(input, localUpdates(installedVersion(previous)), record)
  }
  check()
  const dir = mkdtempSync(join(root, 'runtime-'))
  let switched = false
  let stopped = false
  try {
    await prepareRuntime(dir, input.update)
    check()
    if (input.running) {
      phase = 'stopping'
      await stopLocal(input.running)
      stopped = true
    }
    await unloadIdleService(stopped ? 40 : 0)
    save('active-runtime', basename(dir))
    switched = true
    if (stopped) await startLocal()
  } catch (error) {
    if (switched || stopped) {
      try {
        await unloadIdleService()
        save('active-runtime', previous === root ? null : basename(previous))
        switched = false
        if (stopped) await startLocal()
      } catch {
        throw Error('recoveryFailed')
      }
    }
    throw error
  } finally {
    if (!switched) rmSync(dir, { recursive: true, force: true })
  }
}
async function firstAvailable(saved, desktop) {
  const previous = boundTarget(saved, desktop)
  const remote = read(join(root, 'remote.json'))
  const seen = new Set()
  for (const candidate of [
    previous,
    desktop,
    localRecord(),
    remote?.url && { kind: 'remote', url: remote.url },
  ]) {
    if (!candidate || seen.has(candidate.url)) continue
    seen.add(candidate.url)
    const checked = await probe(candidate)
    if (checked) return checked
  }
}

export async function change(action, input, expected) {
  if (expected !== revision) throw Error('changed')
  if (active) throw Error('busy')
  const saved = binding()
  if (action === 'upgradeDesktop') {
    active = 'desktop'
    phase = 'checking'
    try {
      await upgradeDesktop(input, () => probe(discover(), true), desktopProgress)
    } catch (error) {
      throw Error(
        [
          'changed',
          'desktopPermission',
          'desktopVerify',
          'desktopCancelled',
          'desktopRestored',
          'desktopUnconfirmed',
          'windowsUnconfirmed',
        ].includes(error.message)
          ? error.message
          : 'desktopFailed',
      )
    } finally {
      revision++
      phase = ''
      active = ''
    }
    return
  }
  if (action === 'uninstall') {
    active = 'local'
    phase = 'uninstalling'
    try {
      await uninstall(input?.id, saved)
    } catch (error) {
      throw Error(error.message === 'changed' ? 'changed' : 'uninstallFailed')
    } finally {
      revision++
      active = ''
      phase = ''
    }
    return
  }
  if (action === 'upgrade') {
    active = 'local'
    phase = 'preparing'
    try {
      await upgrade(input)
      revision++
    } catch (error) {
      throw Error(
        ['changed', 'missingUv', 'missingFfmpeg', 'missingFfprobe', 'recoveryFailed', 'stopFailed'].includes(
          error.message,
        )
          ? error.message
          : 'upgradeFailed',
      )
    } finally {
      installingVersion = undefined
      active = ''
      phase = ''
    }
    return
  }
  if (action === 'stop') {
    active = 'local'
    phase = 'stopping'
    try {
      await stopLocal(input)
      save('owner', null)
      if (saved?.kind === 'local') save('connection', null)
      revision++
    } catch (e) {
      throw Error(e.message === 'changed' ? 'changed' : 'stopFailed')
    } finally {
      active = ''
      phase = ''
    }
    return
  }
  if (action === 'disconnect') {
    if (saved?.kind === 'remote') save('remote', { url: saved.url })
    save('connection', null)
    revision++
    phase = ''
    return
  }
  if (action === 'auto' && saved === null) return
  if (action === 'install' && existsSync(binary())) throw Error('changed')
  const desktop = discover()
  if (action === 'desktop' && (!desktop || desktop.url !== input)) throw Error('changed')
  if (action === 'remote') input = address(input, true)
  const openingDesktop = ['startDesktop', 'installDesktop'].includes(action)
  if (
    !openingDesktop &&
    !['auto', 'install', 'restart', 'local', 'desktop', 'remote', 'retry'].includes(action)
  )
    throw Error('invalid')
  if (action === 'retry' && !saved) throw Error('changed')
  const localAction = ['install', 'restart', 'local'].includes(action)
  if (localAction) localError = undefined
  active = openingDesktop
    ? 'desktop'
    : ['install', 'restart'].includes(action)
      ? 'local'
      : action === 'retry'
        ? saved?.kind
        : action
  phase = 'checking'
  try {
    let target
    switch (action) {
      case 'auto':
        break
      case 'installDesktop':
      case 'startDesktop':
        target =
          (await existingService()) ||
          (await ensureDesktop(action, input?.locale, desktopProgress, () => probe(discover())))
        break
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
        target = (await existingService()) || (await install())
        break
      default:
        throw Error('invalid')
    }
    const checked =
      action === 'auto' ? await firstAvailable(saved, desktop) : openingDesktop ? target : await probe(target)
    if (
      action === 'auto' &&
      (!checked ||
        (checked.kind === saved?.kind && checked.url === saved.url && checked.workspace === saved.workspace))
    ) {
      phase = ''
      return
    }
    if (!checked) throw Error('offline')
    if (action === 'remote' || saved?.kind === 'remote')
      save('remote', { url: action === 'remote' ? checked.url : saved.url })
    save('connection', checked)
    revision++
    phase = ''
  } catch (e) {
    phase = [
      'desktopPermission',
      'desktopVerify',
      'desktopInstallFailed',
      'desktopStartFailed',
      'changed',
      'offline',
      'startFailed',
      'serviceExited',
      'startTimeout',
      'missingUv',
      'missingFfmpeg',
      'missingFfprobe',
    ].includes(e.message)
      ? e.message
      : action === 'install'
        ? {
            creatingRuntime: 'runtimeFailed',
            downloading: 'downloadFailed',
            checkingRuntime: 'runtimeInvalid',
          }[phase] || 'installFailed'
        : 'offline'
    if (localAction) localError = phase
    throw Error(phase)
  } finally {
    installingVersion = undefined
    active = ''
  }
}

export async function connectionInfo(query, signal) {
  const before = revision
  const t = await probe(boundTarget(binding(), discover()))
  if (!t) return { status: 'not_connected' }
  const installed = existsSync(binary()) && binary()
  const cli =
    (t.kind === 'local' && installed) ||
    desktopCli() ||
    installed ||
    env.PATH.split(delimiter)
      .filter(Boolean)
      .map((dir) => join(dir, process.platform === 'win32' ? 'opendirector.exe' : 'opendirector'))
      .find((path) => existsSync(path))
  if (!cli) return { status: 'cli_missing' }
  const { stdout } = await run(cli, ['--url', t.url, 'capabilities'], {
    env: pythonEnv(env),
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

export async function searchProjects(query, signal) {
  if (typeof query !== 'string' || !query.trim()) return { status: 'invalid' }
  const target = boundTarget(binding(), discover())
  if (!target) return { status: 'not_connected' }
  const term = query.trim().normalize('NFKC').toLowerCase()
  try {
    const rows = await readProjects(target, signal)
    const projects = rows.filter(
      (p) => p.name.normalize('NFKC').toLowerCase().includes(term) || p.id.toLowerCase().includes(term),
    )
    return { status: 'connected', url: target.url, projects }
  } catch (e) {
    if (signal.aborted) throw e
    return { status: e.message === 'changed' ? 'changed' : 'offline' }
  }
}

export async function listProjects(origin, signal) {
  const target = boundTarget(binding(), discover())
  if (!target || origin !== target.url) throw Error('changed')
  return readProjects(target, signal)
}

async function readProjects(target, signal) {
  const before = revision
  const response = await fetch(
    address(target.url, target.kind === 'remote') + '/api/creation/projects?navigation=true',
    {
      redirect: 'error',
      signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]),
      headers: { 'X-OpenDirector-Request': '1' },
    },
  )
  if (!response.ok) throw Error('offline')
  const links = await projectLinks(
    (await response.json()).projects,
    target.kind === 'remote' ? null : target.workspace,
  )
  if (before !== revision) throw Error('changed')
  return links
}
