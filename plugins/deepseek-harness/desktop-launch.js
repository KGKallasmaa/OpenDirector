import { execFile, spawn } from 'node:child_process'
import { win32 } from 'node:path'
import { promisify } from 'node:util'

// DSH Desktop runs its plugin host in Node mode. macOS open forwards that mode to Electron.
export function desktopEnv() {
  const env = { ...process.env }
  for (const key of Object.keys(env)) {
    if (key.toUpperCase() === 'ELECTRON_RUN_AS_NODE') delete env[key]
  }
  return env
}

export async function openMacDesktop(path, execute = promisify(execFile)) {
  await execute('/usr/bin/open', [path], { env: desktopEnv(), timeout: 15000 })
}

export async function launchWindows(exe, start = spawn, owner) {
  const child = start(exe, owner ? [`--opendirector-quit=${owner.pid},${owner.child}`] : [], {
    env: desktopEnv(),
    detached: true,
    stdio: 'ignore',
    cwd: win32.dirname(exe),
  })
  await new Promise((resolve, reject) => child.once('spawn', resolve).once('error', reject))
  child.unref()
}
