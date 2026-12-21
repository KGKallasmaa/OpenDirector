import { openMacDesktop } from './desktop-launch.js'
import { hostPlatform, installerSources } from './updates.js'
import { homedir, tmpdir } from 'node:os'
import {
  defaultWindowsExe,
  registeredWindowsExe,
  startWindows,
  installWindows,
  upgradeWindows,
} from './windows-upgrade.js'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { createReadStream, statSync } from 'node:fs'
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { promisify } from 'node:util'

const exec = promisify(execFile)
const app = '/Applications/OpenDirector.app'
const bundle = 'org.opendirector.desktop'
const run = async (tool, args, timeout = 15000) =>
  (await exec('/usr/bin/' + tool, args, { timeout })).stdout.trim()

export async function verifyImage(image, checksum) {
  const hash = createHash('sha256')
  for await (const bytes of createReadStream(image)) hash.update(bytes)
  if (checksum.trim() !== hash.digest('hex') + '  ' + basename(image)) throw Error('desktopVerify')
}

const curl =
  process.platform === 'win32' ? join(process.env.SystemRoot, 'System32/curl.exe') : '/usr/bin/curl'

export function transferProgress(headers, bytes) {
  const response = headers.split(/^HTTP\/[\d.]+ /m).at(-1)
  const total = Number(response.match(/^content-length:\s*(\d+)\s*$/im)?.[1])
  return Number.isSafeInteger(total) && total > 0 && bytes <= total ? { bytes, total } : { bytes }
}

async function download(url, file, limit, report) {
  if (report) await rm(file, { force: true })
  const transfer = exec(
    curl,
    [
      '-q',
      '--fail',
      '--silent',
      '--location',
      '--max-redirs',
      '4',
      '--proto',
      '=https',
      '--proto-redir',
      '=https',
      '--max-filesize',
      String(limit),
      '--connect-timeout',
      '15',
      '--max-time',
      '600',
      ...(report ? ['--dump-header', '-'] : []),
      '--output',
      file,
      url,
    ],
    { timeout: 610000 },
  )
  if (!report) return transfer
  let headers = ''
  transfer.child.stdout.on('data', (chunk) => {
    headers += chunk
  })
  const sample = () => {
    let bytes
    try {
      bytes = statSync(file).size
    } catch {
      return
    }
    if (bytes != null) report(transferProgress(headers, bytes))
  }
  const timer = setInterval(sample, 400)
  try {
    await transfer
    sample()
  } finally {
    clearInterval(timer)
  }
}

export async function fetchInstaller(dir, version, platform, locale, progress, get = download) {
  const sources = installerSources(version, platform, locale)
  if (!sources.length) throw Error('changed')
  for (const url of sources) {
    const file = join(dir, basename(url))
    progress('desktopDownload')
    try {
      await get(url + '.sha256', file + '.sha256', 1024)
      await get(url, file, 2 ** 31, (data) => progress('desktopDownload', data))
    } catch (error) {
      if (url === sources.at(-1)) throw error
      continue
    }
    progress('desktopVerifyProgress')
    await verifyImage(file, await readFile(file + '.sha256', 'utf8'))
    return file
  }
}

export async function inspectBundle(path, version) {
  if (!(await lstat(path)).isDirectory() || (await realpath(path)) !== path) throw Error('desktopVerify')
  const plist = join(path, 'Contents/Info.plist')
  for (const [key, expected] of Object.entries({
    CFBundleShortVersionString: version,
    CFBundleIdentifier: bundle,
    CFBundleExecutable: 'OpenDirector',
  })) {
    if (key === 'CFBundleShortVersionString' && version === undefined) continue
    if ((await run('plutil', ['-extract', key, 'raw', '-o', '-', plist])) !== expected)
      throw Error('desktopVerify')
  }
}

export async function stageImage(image, dir, version) {
  const mount = join(dir, 'mount')
  const staged = join(dir, 'OpenDirector.app')
  await mkdir(mount)
  await run(
    'hdiutil',
    ['attach', image, '-readonly', '-nobrowse', '-noautoopen', '-mountpoint', mount],
    120000,
  )
  try {
    const source = join(mount, 'OpenDirector.app')
    await inspectBundle(source, version)
    await run('ditto', [source, staged], 180000)
  } finally {
    await run('hdiutil', ['detach', mount], 30000)
  }
  await inspectBundle(staged, version)
  await run('codesign', ['--verify', '--deep', '--strict', staged], 120000)
  return staged
}

const jxa = (script, ...args) => run('osascript', ['-l', 'JavaScript', '-e', script, ...args])
const RENAME_EXCL = 4
export const swapBundles = (left, right) => moveBundle(left, right, 2)
async function moveBundle(left, right, flags) {
  await jxa(
    `ObjC.bindFunction('renamex_np', ['int', ['char *', 'char *', 'int']])
    function run(args) {
      if ($.renamex_np(args[0], args[1], +args[2]) !== 0) throw Error('swap')
    }`,
    left,
    right,
    String(flags),
  )
}

export async function runningApp(path, id, quitPid = 0) {
  const result = await jxa(
    `ObjC.import('AppKit')
    function run(args) {
      const apps = ObjC.unwrap($.NSRunningApplication.runningApplicationsWithBundleIdentifier(args[1]))
      if (!apps.length) return '0'
      const item = apps[0]
      if (apps.length !== 1 || ObjC.unwrap(item.bundleURL.path) !== args[0]) throw Error('changed')
      const pid = item.processIdentifier
      if (+args[2] && (+args[2] !== pid || !item.terminate)) throw Error('quit')
      return String(pid)
    }`,
    path,
    id,
    String(quitPid),
  )
  if (!/^\d+$/.test(result)) throw Error('changed')
  return Number(result)
}

async function owner(target) {
  const pid = await runningApp(app, bundle)
  const { pid: child, url } = JSON.parse(
    await readFile(join(target.workspace, '.opendirector/server.json'), 'utf8'),
  )
  if (!pid || !Number.isSafeInteger(child) || child <= 1 || url !== target.url) throw Error('changed')
  const { stdout } = await exec('/bin/ps', ['-ww', '-p', String(child), '-o', 'ppid=,command='], {
    timeout: 5000,
  })
  if (!stdout.trim().startsWith(pid + ' ') || !stdout.includes(' -m opendirector_api.desktop'))
    throw Error('changed')
  const port = new URL(url).port
  const listeners = await exec(
    '/usr/sbin/lsof',
    ['-nP', '-a', '-p', String(child), '-iTCP:' + port, '-sTCP:LISTEN', '-Fn'],
    { timeout: 5000 },
  )
  if (!listeners.stdout.split('\n').includes('n127.0.0.1:' + port)) throw Error('changed')
  return pid
}

export async function upgradeDesktop(input, current, progress) {
  const target = await current()
  if (
    !target?.installer ||
    !input ||
    target.platform !== hostPlatform() ||
    target.installer !== installerSources(target.update, target.platform, 'en-US')[0] ||
    target.url !== input?.url ||
    target.version !== input.version ||
    target.update !== input.update
  )
    throw Error('changed')
  const prepare = (dir, version) => fetchInstaller(dir, version, target.platform, input.locale, progress)
  if (process.platform === 'win32') return upgradeWindows(target, current, progress, prepare)
  await inspectBundle(app, target.version)
  const original = await lstat(app)
  const pid = await owner(target)
  const dir = await mkdtemp(join(dirname(app), '.opendirector-update-')).catch(() => {
    throw Error('desktopPermission')
  })
  let keep = false
  let quit = false
  const open = () => openMacDesktop(app)
  try {
    const image = await prepare(dir, target.update)
    const staged = await stageImage(image, dir, target.update)
    const fresh = await current()
    if (
      fresh?.installer !== target.installer ||
      fresh.workspace !== target.workspace ||
      fresh.version !== target.version ||
      fresh.url !== target.url ||
      (await owner(target)) !== pid
    )
      throw Error('changed')
    progress('desktopQuit')
    await runningApp(app, bundle, pid)
    for (let i = 0; i < 120; i++) {
      await delay(500)
      if (!(await runningApp(app, bundle))) {
        quit = true
        break
      }
    }
    if (!quit) throw Error('desktopCancelled')
    await inspectBundle(app, target.version)
    const atQuit = await lstat(app)
    if (original.dev !== atQuit.dev || original.ino !== atQuit.ino || (await runningApp(app, bundle))) {
      quit = false
      throw Error('changed')
    }
    progress('desktopRestart')
    await swapBundles(app, staged)
    keep = true
    quit = false
    try {
      await open()
      const deadline = Date.now() + 90000
      while (Date.now() < deadline) {
        await delay(1000)
        const next = await current()
        if (next?.workspace === target.workspace && next.version === target.update && (await owner(next))) {
          keep = false
          return
        }
      }
    } catch {}
    if (await runningApp(app, bundle)) throw Error('desktopUnconfirmed')
    await inspectBundle(staged, target.version)
    await inspectBundle(app, target.update)
    await swapBundles(app, staged)
    keep = false
    await open()
    throw Error('desktopRestored')
  } finally {
    if (quit) await open().catch(() => {})
    if (!keep) await cleanupStage(dir)
  }
}

async function cleanupStage(dir) {
  const mount = await lstat(join(dir, 'mount')).catch(() => null)
  if (!mount || mount.dev === (await lstat(dir)).dev)
    await rm(dir, { recursive: true, force: true }).catch(() => {})
}

async function installedDesktop() {
  const paths =
    process.platform === 'win32'
      ? [defaultWindowsExe()]
      : [app, join(homedir(), 'Applications/OpenDirector.app')]
  for (const path of paths) {
    try {
      const item = await lstat(path)
      if (process.platform === 'win32' ? item.isFile() : item.isDirectory()) return path
      throw Error('desktopVerify')
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (process.platform === 'win32') return registeredWindowsExe()
}

export async function desktopState() {
  if (!hostPlatform()) return 'missing'
  try {
    return (await installedDesktop()) ? 'desktopStopped' : 'uninstalled'
  } catch {
    return 'missing'
  }
}

export async function latestDesktopVersion(platform, request = exec) {
  const releases = 'https://github.com/ThinkFlowLab/OpenDirector/releases/'
  const { stdout: location } = await request(
    curl,
    [
      '-q',
      '--fail',
      '--silent',
      '--head',
      '--max-time',
      '12',
      '--output',
      process.platform === 'win32' ? 'NUL' : '/dev/null',
      '--write-out',
      '%{redirect_url}',
      releases + 'latest',
    ],
    { timeout: 15000 },
  )
  const prefix = releases + 'tag/v'
  const version = location?.startsWith(prefix) && location.slice(prefix.length)
  if (!installerSources(version, platform, 'en-US').length) throw Error('desktopVerify')
  return version
}

async function installDesktop(locale, progress) {
  const platform = hostPlatform()
  if (!platform) throw Error('changed')
  const windows = process.platform === 'win32'
  const dir = await mkdtemp(join(windows ? tmpdir() : dirname(app), '.opendirector-install-')).catch(() => {
    throw Error(windows ? 'desktopInstallFailed' : 'desktopPermission')
  })
  try {
    progress('desktopDownload')
    const version = await latestDesktopVersion(platform)
    const file = await fetchInstaller(dir, version, platform, locale, progress)
    progress('desktopInstalling')
    if (await installedDesktop()) throw Error('changed')
    if (windows) return await installWindows(file)
    const staged = await stageImage(file, dir, version)
    await moveBundle(staged, app, RENAME_EXCL)
  } finally {
    await cleanupStage(dir)
  }
}

async function startDesktop(path) {
  if (process.platform === 'win32') return startWindows(path)
  await inspectBundle(path)
  if (!(await runningApp(path, bundle))) await openMacDesktop(path)
}

export async function ensureDesktop(
  action,
  locale,
  progress,
  detect,
  ops = { installedDesktop, installDesktop, startDesktop, delay },
) {
  const ready = await detect()
  if (ready) return ready
  let failure = 'desktopInstallFailed'
  try {
    let path = await ops.installedDesktop()
    if (!path) {
      if (action !== 'installDesktop') throw Error('changed')
      await ops.installDesktop(locale, progress)
      path = await ops.installedDesktop()
      if (!path) throw Error(failure)
    }
    failure = 'desktopStartFailed'
    progress('desktopStarting')
    await ops.startDesktop(path)
    const deadline = Date.now() + 90000
    while (Date.now() < deadline) {
      const target = await detect()
      if (target) return target
      await ops.delay(750)
    }
    throw Error(failure)
  } catch (error) {
    if (['desktopPermission', 'desktopVerify', 'changed'].includes(error.message)) throw error
    throw Error(failure)
  }
}
