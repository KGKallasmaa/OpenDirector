import { join, win32, posix } from 'node:path'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { windowsShell } from './windows-upgrade.js'

export function layout(root, platform = process.platform) {
  const windows = platform === 'win32'
  const path = windows ? win32 : posix
  const runtime = path.join(root, 'runtime')
  const bin = path.join(runtime, windows ? 'Scripts' : 'bin')
  return {
    cli: path.join(bin, windows ? 'opendirector.exe' : 'opendirector'),
    python: path.join(bin, windows ? 'python.exe' : 'python'),
    site: path.join(runtime, windows ? 'Lib' : 'lib/python3.12', 'site-packages'),
  }
}

export function servicePath(
  home,
  appBin,
  path = process.env.PATH,
  platform = process.platform,
  local = process.env.LOCALAPPDATA,
) {
  if (platform === 'win32') {
    return [
      win32.join(home, '.local', 'bin'),
      path,
      win32.join(local || win32.join(home, 'AppData', 'Local'), 'Microsoft', 'WinGet', 'Links'),
      win32.join(home, 'scoop', 'shims'),
    ]
      .filter(Boolean)
      .join(';')
  }
  return [join(home, '.local/bin'), '/opt/homebrew/bin', '/usr/local/bin', appBin, path]
    .filter(Boolean)
    .join(':')
}

export async function launchWindowsService(cli, workspace, port, env) {
  const child = spawn(cli, ['serve', '--port', String(port)], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    cwd: workspace,
    env: { ...env, OPENDIRECTOR_ROOT: workspace },
  })
  await once(child, 'spawn')
  child.unref()
  return child
}

export async function windowsService(cli, { pid, port }, stop = false) {
  await windowsShell(
    String.raw`
    $api = Get-Process -Id $env:OD_PID
    $null = $api.Handle
    $listener = Get-NetTCPConnection -State Listen -LocalAddress 127.0.0.1 -LocalPort $env:OD_PORT
    if ($listener.OwningProcess -ne $api.Id) { throw 'listener' }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId = $env:OD_PID"
    if ($proc.CommandLine -notmatch (' -m opendirector_api\.server --port ' + $env:OD_PORT + '( |$)')) { throw 'api' }
    for ($i = 0; $i -lt 6; $i++) {
      $parent = Get-CimInstance Win32_Process -Filter "ProcessId = $($proc.ParentProcessId)"
      if (!$parent -or $parent.CreationDate -gt $proc.CreationDate) { throw 'parent' }
      if ($parent.ExecutablePath -eq $env:OD_CLI) {
        if (!$parent.CommandLine.EndsWith(' serve --port ' + $env:OD_PORT) -or $api.HasExited) { throw 'changed' }
        if ($env:OD_STOP -eq '1') { $api.Kill(); if (!$api.WaitForExit(5000)) { throw 'stop' } }
        return
      }
      if ($parent.Name -ne 'python.exe') { throw 'runtime' }
      $proc = $parent
    }
    throw 'owner'
  `,
    { OD_PID: String(pid), OD_PORT: String(port), OD_CLI: cli, OD_STOP: stop ? '1' : '0' },
  )
}
