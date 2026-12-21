import assert from 'node:assert/strict'
import test from 'node:test'
import { openMacDesktop, launchWindows } from '../desktop-launch.js'
import { EventEmitter } from 'node:events'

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
