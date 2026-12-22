import assert from 'node:assert/strict'
import test from 'node:test'
import { openMacDesktop, launchWindows } from '../desktop-launch.js'
import { EventEmitter } from 'node:events'
import { stopDesktop, uninstallDesktop } from '../desktop-upgrade.js'
import { mkdtemp, mkdir, rm, writeFile, readFile, realpath, symlink, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

test('DSH Node mode does not reach Electron through open or spawn', async () => {
  const original = process.env.ELECTRON_RUN_AS_NODE
  process.env.ELECTRON_RUN_AS_NODE = '1'
  try {
    const environments = []
    await openMacDesktop('/Applications/OpenDirector.app', async (file, args, options) => {
      assert.equal(file, '/usr/bin/open')
      environments.push(options.env ?? process.env)
    })
    await launchWindows('C:\\Apps\\OpenDirector.exe', (file, args, options) => {
      environments.push(options.env ?? process.env)
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      return child
    })
    assert.equal(environments.length, 2)
    for (const env of environments) {
      assert.equal(env.ELECTRON_RUN_AS_NODE, undefined)
      const expected = { ...process.env }
      delete expected.ELECTRON_RUN_AS_NODE
      assert.deepEqual(env, expected)
    }
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, '1')
  } finally {
    if (original === undefined) delete process.env.ELECTRON_RUN_AS_NODE
    else process.env.ELECTRON_RUN_AS_NODE = original
  }
})

test('Windows quit identifies both the app and its verified Host without a shell', async () => {
  const exe = 'C:\\User Apps\\OpenDirector.exe'
  await launchWindows(
    exe,
    (file, args, options) => {
      assert.equal(file, exe)
      assert.deepEqual(args, ['--opendirector-quit=12,42'])
      assert.equal(options.cwd, 'C:\\User Apps')
      assert.equal(options.shell, undefined)
      const child = new EventEmitter()
      child.unref = () => {}
      queueMicrotask(() => child.emit('spawn'))
      return child
    },
    { pid: 12, child: 42 },
  )
})

test('desktop stop rejects a replaced owner and waits for the app, Host and listener', async () => {
  const target = { url: 'http://127.0.0.1:8480' }
  let step = 0
  const quits = []
  const ops = {
    nativeDesktop: async () => ({ id: 'live', owner: { pid: 12, child: 42 } }),
    requestQuit: async ({ owner }) => quits.push(owner),
    alive: (pid) => step < (pid === 12 ? 1 : 2),
    listening: async (url) => url === target.url && step < 3,
    delay: async () => {
      step++
    },
  }
  await assert.rejects(stopDesktop(target, 'stale', ops), /changed/)
  assert.deepEqual(quits, [])
  await stopDesktop(target, 'live', ops)
  assert.equal(step, 3)
  assert.deepEqual(quits, [{ pid: 12, child: 42 }])
})

test('desktop stop never forces exit when quit is declined or the Host lingers', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] })
  const ops = {
    nativeDesktop: async () => ({ id: 'live', owner: { pid: 12, child: 42 } }),
    requestQuit: async () => {},
    alive: () => true,
    delay: async () => t.mock.timers.tick(61000),
  }
  await assert.rejects(stopDesktop({}, 'live', ops), /desktopCancelled/)
  ops.windows = true
  await assert.rejects(stopDesktop({}, 'live', ops), /desktopManualStop/)
  ops.alive = (pid) => pid === 42
  await assert.rejects(stopDesktop({}, 'live', ops), /stopFailed/)
})

test('uninstall requires the same stopped installation with the workspace outside it', async (t) => {
  const dir = await mkdtemp(join(tmpdir(), 'od-uninstall-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const root = join(dir, 'Test OpenDirector.app')
  const install = { exe: process.platform === 'win32' ? join(root, 'OpenDirector.exe') : root }
  const data = join(dir, 'Test OpenDirector.app data')
  await mkdir(data)
  const removed = []
  const snapshot = { id: 'verified', state: 'running', install }
  const ops = {
    userData: data,
    nativeDesktop: async () => snapshot,
    removeDesktop: async (value) => removed.push(value),
  }
  await assert.rejects(uninstallDesktop('verified', data, ops), /changed/)
  snapshot.state = 'stopped'
  await assert.rejects(uninstallDesktop('replaced', data, ops), /changed/)
  await assert.rejects(uninstallDesktop('verified', join(root, 'workspace'), ops), /changed/)
  assert.deepEqual(removed, [])
  await uninstallDesktop('verified', data, ops)
  assert.deepEqual(removed, [install])
})

test('uninstall checks the saved Desktop project location even with a separate DSH workspace', async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), 'od-projects-'))
  t.after(() => rm(tmp, { recursive: true, force: true }))
  const dir = await realpath(tmp)
  const root = join(dir, 'OpenDirector.app')
  const nested = join(root, 'studio')
  const marker = join(nested, 'project.json')
  await mkdir(nested, { recursive: true })
  await writeFile(marker, 'keep')
  const install = { exe: process.platform === 'win32' ? join(root, 'OpenDirector.exe') : root }
  const ops = {
    userData: dir,
    nativeDesktop: async () => ({ state: 'stopped', id: 'off', install }),
    removeDesktop: async () => rm(root, { recursive: true }),
  }
  const file = join(dir, 'project-location.json')
  for (const saved of [nested, { initialize: nested }, join(dir, 'missing'), false]) {
    await writeFile(file, JSON.stringify(saved))
    await assert.rejects(uninstallDesktop('off', dir, ops), /changed/)
    assert.equal(await readFile(marker, 'utf8'), 'keep')
  }
  if (process.platform !== 'win32') {
    await unlink(file)
    const other = join(dir, 'other.json')
    await symlink(other, file)
    await assert.rejects(uninstallDesktop('off', dir, ops), /changed/)
    await writeFile(other, 'null')
    await assert.rejects(uninstallDesktop('off', dir, ops), /changed/)
    await unlink(file)
  }
  await writeFile(file, JSON.stringify(dir))
  await uninstallDesktop('off', dir, ops)
  await assert.rejects(readFile(marker), { code: 'ENOENT' })
  assert.equal(await readFile(file, 'utf8'), JSON.stringify(dir))
})
