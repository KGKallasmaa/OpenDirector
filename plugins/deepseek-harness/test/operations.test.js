import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { operationState, withLease, withOperation } from '../operations.js'

function scratch(t) {
  const dir = mkdtempSync(join(tmpdir(), 'dsh-lease-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

function peer(dir, script) {
  const module = new URL('../operations.js', import.meta.url)
  const source = `import { operationState, withOperation, withLease } from '${module}'
    const dir = process.argv[1]
    ${script}`
  const child = spawnSync(process.execPath, ['--input-type=module', '--eval', source, dir], {
    encoding: 'utf8',
  })
  assert.equal(child.status, 0, child.stderr)
  return child.stdout.trim()
}

test('a second DSH process sees the pending command and cannot run it twice', async (t) => {
  const dir = scratch(t)
  await withOperation(dir, 'restart', 0, () => {
    const result = peer(
      dir,
      `
      console.log(operationState(dir).active)
      await withOperation(dir, 'restart', 0, () => process.exit(1)).catch(e => console.log(e.message))
    `,
    )
    assert.deepEqual(result.split(/\r?\n/), ['restart', 'busy'])
  })
  assert.deepEqual(operationState(dir), { revision: 1 })
  await assert.rejects(withOperation(dir, 'restart', 0, assert.fail), /changed/)
  await assert.rejects(
    withOperation(dir, 'upgrade', 1, () => {
      throw Error('failed')
    }),
    /failed/,
  )
  assert.deepEqual(operationState(dir), { revision: 2 })
})

test('process exit leaves an interrupted action, consumes the old revision and frees both leases', async (t) => {
  const dir = scratch(t)
  peer(
    dir,
    `
    await withLease(dir + '/desktop', () =>
      withOperation(dir, 'upgradeDesktop', 0, () => process.exit(0)))
  `,
  )
  assert.deepEqual(operationState(dir), { revision: 1, interrupted: 'upgradeDesktop' })
  await assert.rejects(withOperation(dir, 'upgradeDesktop', 0, assert.fail), /changed/)
  await withLease(join(dir, 'desktop'), () => withOperation(dir, 'stopDesktop', 1, () => {}))
  assert.deepEqual(operationState(dir), { revision: 2 })
})

test('installation stage is visible across panels and the active lease excludes a second install', async (t) => {
  const dir = scratch(t)
  await withOperation(dir, 'install', 0, async (progress) => {
    progress('downloading', '0.1.9')
    const result = peer(dir, `
      console.log(JSON.stringify(operationState(dir)))
      await withOperation(dir, 'install', 0, () => process.exit(1)).catch(e => console.log(e.message))
    `)
    const [record, error] = result.split(/\r?\n/)
    const state = JSON.parse(record)
    assert.equal(state.active, 'install')
    assert.equal(state.installation.phase, 'downloading')
    assert.equal(state.installation.version, '0.1.9')
    assert.ok(state.installation.updatedAt > 0)
    assert.equal(error, 'busy')
  })
  assert.deepEqual(operationState(dir), { revision: 1 })
  await assert.rejects(withOperation(dir, 'install', 1, () => {
    throw Error('private details')
  }), /private details/)
  assert.deepEqual(operationState(dir), { revision: 2, installFailed: true })
  await withOperation(dir, 'install', 2, () => {})
  assert.deepEqual(operationState(dir), { revision: 3 })
})
