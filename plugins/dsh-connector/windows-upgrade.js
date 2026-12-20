import { execFile, spawn } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const exec = promisify(execFile)

async function system(script, vars = {}) {
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  const { stdout } = await exec(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $ErrorActionPreference='Stop'; " +
        script,
    ],
    { env: { ...process.env, ...vars }, windowsHide: true, timeout: 15000 },
  )
  return stdout.trim()
}

async function owner(target) {
  const record = JSON.parse(await readFile(join(target.workspace, '.opendirector/server.json'), 'utf8'))
  if (
    record.mode !== 'desktop' ||
    record.url !== target.url ||
    !Number.isSafeInteger(record.pid) ||
    record.pid < 2
  )
    throw Error('changed')
  const result = await system(
    String.raw`
    $child = Get-CimInstance Win32_Process -Filter "ProcessId = $env:OD_CHILD"
    if ($child.CommandLine -notmatch ' -m opendirector_api\.desktop( |$)') { throw 'host' }
    $listener = Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort $env:OD_PORT -State Listen
    if ($listener.OwningProcess -ne $child.ProcessId) { throw 'listener' }
    $app = Get-Process -Id $child.ParentProcessId
    if ($app.ProcessName -ne 'OpenDirector' -or $app.Path -notmatch '^[A-Za-z]:\\') { throw 'app' }
    $dir = Split-Path -LiteralPath $app.Path
    $uninstall = '"' + (Join-Path $dir 'Uninstall OpenDirector.exe') + '" /currentuser'
    $entries = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    if (!($entries | Where-Object { $_.UninstallString -eq $uninstall -and $_.DisplayVersion -eq $env:OD_VERSION })) { throw 'registration' }
    @{pid=$app.Id; exe=$app.Path; started=$app.StartTime.ToFileTimeUtc().ToString()} | ConvertTo-Json -Compress
  `,
    { OD_CHILD: String(record.pid), OD_PORT: new URL(target.url).port, OD_VERSION: target.version },
  )
  return JSON.parse(result)
}

export async function canUpgradeWindows(target, inspect = owner) {
  if (!target?.installer) return false
  try {
    const app = await inspect(target)
    return Boolean(app?.pid && app.exe)
  } catch {
    return false
  }
}

async function running() {
  return (
    (await system("if (Get-Process -Name OpenDirector -ErrorAction SilentlyContinue) { 'running' }")) ===
    'running'
  )
}

async function launch(exe) {
  const child = spawn(exe, [], { detached: true, stdio: 'ignore', cwd: win32.dirname(exe) })
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject))
  child.unref()
}

async function install(file, exe) {
  if (await running()) throw Error('windowsUnconfirmed')
  await systemInstall(file, win32.dirname(exe))
}

async function systemInstall(file, directory) {
  const shell = join(process.env.SystemRoot, 'System32/WindowsPowerShell/v1.0/powershell.exe')
  await exec(
    shell,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:OD_FILE -ArgumentList ('/S /D=' + $env:OD_DIR) -PassThru -Wait; exit $p.ExitCode",
    ],
    { env: { ...process.env, OD_FILE: file, OD_DIR: directory }, windowsHide: true, timeout: 600000 },
  )
}

export async function upgradeWindows(
  target,
  current,
  progress,
  prepare,
  ops = { owner, running, launch, install, delay },
) {
  const original = await ops.owner(target)
  const dir = await mkdtemp(join(tmpdir(), 'OpenDirector-'))
  try {
    const setup = await prepare(dir, target.update)
    const fresh = await current()
    if (
      fresh?.installer !== target.installer ||
      fresh.workspace !== target.workspace ||
      fresh.url !== target.url ||
      fresh.version !== target.version
    )
      throw Error('changed')
    const live = await ops.owner(fresh)
    if (live.pid !== original.pid || live.started !== original.started || live.exe !== original.exe)
      throw Error('changed')
    progress('windowsQuit')
    for (let i = 0; i < 120; i++) {
      await ops.delay(500)
      if (!(await ops.running())) break
    }
    if (await ops.running()) throw Error('desktopCancelled')
    progress('desktopRestart')
    try {
      await ops.install(setup, live.exe)
      if (!(await ops.running())) await ops.launch(live.exe)
      for (let i = 0; i < 90; i++) {
        await ops.delay(1000)
        const next = await current()
        if (
          next?.workspace === target.workspace &&
          next.version === target.update &&
          (await ops.owner(next)).exe === live.exe
        )
          return
      }
    } catch (error) {
      if (error.killed || error.message === 'windowsUnconfirmed') throw Error('windowsUnconfirmed')
    }
    if (await ops.running()) throw Error('windowsUnconfirmed')
    const previous = await prepare(dir, target.version)
    await ops.install(previous, live.exe)
    if (!(await ops.running())) await ops.launch(live.exe)
    for (let i = 0; i < 60; i++) {
      await ops.delay(1000)
      const next = await current()
      if (
        next?.workspace === target.workspace &&
        next.version === target.version &&
        (await ops.owner(next)).exe === live.exe
      )
        throw Error('desktopRestored')
    }
    throw Error('windowsUnconfirmed')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export function defaultWindowsExe() {
  return win32.join(process.env.LOCALAPPDATA, 'Programs', 'OpenDirector', 'OpenDirector.exe')
}

export async function registeredWindowsExe() {
  return system(String.raw`
    $entries = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    foreach ($entry in $entries) {
      if ($entry.UninstallString -match '^"([A-Za-z]:\\[^"]+)\\Uninstall OpenDirector\.exe" /currentuser$') {
        $exe = Join-Path $Matches[1] 'OpenDirector.exe'
        if (Test-Path -LiteralPath $exe -PathType Leaf) { $exe; break }
      }
    }`)
}

export async function prepareInstallDirectory(dir) {
  await mkdir(dirname(dir), { recursive: true })
  try {
    await mkdir(dir)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    if (!(await lstat(dir)).isDirectory() || (await readdir(dir)).length) throw Error('changed')
  }
}

export async function installWindows(file) {
  const exe = defaultWindowsExe()
  if (await registeredWindowsExe()) throw Error('changed')
  await prepareInstallDirectory(win32.dirname(exe))
  await install(file, exe)
}

export async function startWindows(exe) {
  if (!(await running())) await launch(exe)
}
