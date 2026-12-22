import { desktopEnv, launchWindows as launch } from './desktop-launch.js'
import { execFile } from 'node:child_process'
import { lstat, mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join, win32 } from 'node:path'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'

const exec = promisify(execFile)
const openDirectorNsisKey = 'ef4b2d10-9297-59d1-bb9b-619f1357c160'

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

export async function windowsOwner(target) {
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
    if ($app.Path -notmatch '^[A-Za-z]:\\.+\\OpenDirector\.exe$') { throw 'app' }
    $dir = Split-Path -LiteralPath $app.Path
    $uninstall = '"' + (Join-Path $dir 'Uninstall OpenDirector.exe') + '" /currentuser'
    $entries = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    if (!($entries | Where-Object { $_.PSChildName -eq '${openDirectorNsisKey}' -and $_.UninstallString -eq $uninstall -and $_.DisplayVersion -eq $env:OD_VERSION })) { throw 'registration' }
    [ordered]@{pid=$app.Id; exe=$app.Path; started=$app.StartTime.ToFileTimeUtc().ToString()} | ConvertTo-Json -Compress
  `,
    { OD_CHILD: String(record.pid), OD_PORT: new URL(target.url).port, OD_VERSION: target.version },
  )
  return { ...JSON.parse(result), child: record.pid }
}

export async function windowsRunning(exe) {
  const result = await system(
    String.raw`
    $directory = [IO.Path]::GetDirectoryName($env:OD_EXE) + '\'
    $apps = Get-CimInstance Win32_Process -Filter "Name = 'OpenDirector.exe' OR Name LIKE 'python%.exe'"
    foreach ($app in $apps) {
      if ($app.Name -eq 'OpenDirector.exe' -and $app.ExecutablePath -ne $env:OD_EXE) { throw 'changed' }
      if ($app.ExecutablePath -and $app.ExecutablePath.StartsWith($directory, [StringComparison]::OrdinalIgnoreCase)) {
        'running'
        break
      }
    }
  `,
    { OD_EXE: exe },
  )
  return result === 'running'
}

async function install(file, exe) {
  if (await windowsRunning(exe)) throw Error('windowsUnconfirmed')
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
      "$ErrorActionPreference='Stop'; $p=Start-Process -FilePath $env:OD_FILE -ArgumentList ('/S /currentuser /D=' + $env:OD_DIR) -PassThru -Wait; exit $p.ExitCode",
    ],
    { env: { ...desktopEnv(), OD_FILE: file, OD_DIR: directory }, windowsHide: true, timeout: 600000 },
  )
}

export async function upgradeStoppedWindows(target, exe, inspect, progress, prepare, apply = install) {
  const dir = await mkdtemp(join(tmpdir(), 'OpenDirector-'))
  const matches = (snapshot, version) =>
    snapshot?.state === 'stopped' && snapshot.install.exe === exe && snapshot.install.version === version
  try {
    const setup = await prepare(dir, target.update)
    const previous = await prepare(dir, target.version)
    const fresh = await inspect()
    if (!matches(fresh, target.version) || fresh.id !== target.id) throw Error('changed')
    progress('desktopInstalling')
    try {
      await apply(setup, exe)
    } catch (error) {
      if (error.killed || error.message === 'windowsUnconfirmed') throw Error('windowsUnconfirmed')
    }
    const next = await inspect().catch(() => null)
    if (matches(next, target.update)) return
    if (!matches(next, target.version)) {
      if (next !== undefined) throw Error('windowsUnconfirmed')
      await apply(previous, exe).catch(() => {
        throw Error('windowsUnconfirmed')
      })
      if (!matches(await inspect(), target.version)) throw Error('windowsUnconfirmed')
    }
    throw Error('desktopRestored')
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
}

export async function upgradeWindows(
  target,
  current,
  progress,
  prepare,
  ops = { owner: windowsOwner, running: windowsRunning, launch, install, delay },
  verifiedOwner,
) {
  const original = verifiedOwner ?? (await ops.owner(target))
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
    if (
      live.pid !== original.pid ||
      live.child !== original.child ||
      live.started !== original.started ||
      live.exe !== original.exe
    )
      throw Error('changed')
    progress('windowsQuit')
    const deadline = Date.now() + 60000
    for (let i = 0; i < 120 && Date.now() < deadline; i++) {
      await ops.delay(500)
      if (!(await ops.running(live.exe))) break
    }
    if (await ops.running(live.exe)) throw Error('desktopCancelled')
    progress('desktopRestart')
    try {
      await ops.install(setup, live.exe)
      if (!(await ops.running(live.exe))) await ops.launch(live.exe)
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
    if (await ops.running(live.exe)) throw Error('windowsUnconfirmed')
    const previous = await prepare(dir, target.version)
    await ops.install(previous, live.exe)
    if (!(await ops.running(live.exe))) await ops.launch(live.exe)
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

export async function registeredWindowsInstall() {
  const result = await system(String.raw`
    $entries = Get-ItemProperty 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*'
    $found = $null
    foreach ($entry in $entries) {
      if ($entry.UninstallString -match '^"([A-Za-z]:\\[^"]+)\\Uninstall OpenDirector\.exe" /currentuser$') {
        if ($found -or $entry.PSChildName -ne '${openDirectorNsisKey}') { throw 'ambiguous' }
        $exe = Join-Path $Matches[1] 'OpenDirector.exe'
        $uninstaller = Join-Path $Matches[1] 'Uninstall OpenDirector.exe'
        if (!(Test-Path -LiteralPath $exe -PathType Leaf) -or !(Test-Path -LiteralPath $uninstaller -PathType Leaf)) { throw 'changed' }
        $found = [ordered]@{exe=$exe; uninstaller=$uninstaller; version=$entry.DisplayVersion; key=$entry.PSChildName}
      } elseif ($entry.PSChildName -eq '${openDirectorNsisKey}') { throw 'changed' }
    }
    if ($found) { $found | ConvertTo-Json -Compress }`)
  return result ? JSON.parse(result) : null
}

export async function uninstallWindows({ exe, uninstaller }) {
  if (await windowsRunning(exe)) throw Error('changed')
  await exec(uninstaller, ['/currentuser', '/S'], {
    env: desktopEnv(),
    windowsHide: true,
    timeout: 120000,
  })
  const deadline = Date.now() + 120000
  while (Date.now() < deadline) {
    try {
      await lstat(exe)
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
      if (!(await registeredWindowsInstall().catch(() => true))) return
    }
    await delay(500)
  }
  throw Error('uninstallFailed')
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
  if (await registeredWindowsInstall()) throw Error('changed')
  await prepareInstallDirectory(win32.dirname(exe))
  await install(file, exe)
}

export async function startWindows(exe) {
  if (!(await windowsRunning(exe))) await launch(exe)
}

export { system as windowsShell }
