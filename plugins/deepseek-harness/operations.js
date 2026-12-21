import { randomUUID } from 'node:crypto'
import {
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs'
import { join } from 'node:path'

function alive(owner) {
  if (!/^\d+-[a-f0-9-]{36}$/.test(owner)) return true
  const pid = Number(owner.split('-')[0])
  if (!Number.isSafeInteger(pid) || pid < 1) return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error.code !== 'ESRCH'
  }
}

function release(lock, owner) {
  try {
    if (owner) unlinkSync(join(lock, owner))
    rmdirSync(lock)
  } catch (error) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST'].includes(error.code)) throw error
  }
}

function acquire(dir, owner) {
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  const lock = join(dir, 'lease')
  try {
    if (!lstatSync(lock).isDirectory()) throw Error('busy')
    const entries = readdirSync(lock)
    if (entries.length > 1 || (entries.length && alive(entries[0]))) throw Error('busy')
    release(lock, entries[0])
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  const stage = join(dir, owner)
  mkdirSync(stage, { mode: 0o700 })
  try {
    writeFileSync(join(stage, owner), '')
    renameSync(stage, lock)
    return lock
  } catch (error) {
    release(stage, owner)
    if (['ENOTEMPTY', 'EEXIST', 'EPERM', 'EACCES'].includes(error.code)) throw Error('busy')
    throw error
  }
}

export async function withLease(dir, run) {
  const owner = process.pid + '-' + randomUUID()
  const lock = acquire(dir, owner)
  try {
    return await run(owner)
  } finally {
    release(lock, owner)
  }
}

function readRecord(dir) {
  try {
    return JSON.parse(readFileSync(join(dir, 'operation.json'), 'utf8'))
  } catch (error) {
    if (error.code === 'ENOENT') return { revision: 0 }
    throw error
  }
}

export function operationState(dir) {
  const { revision, action, owner, installation, installFailed } = readRecord(dir)
  if (!Number.isSafeInteger(revision) || revision < 0) throw Error('invalid')
  if (!owner) return installFailed ? { revision, installFailed: true } : { revision }
  if (alive(owner)) {
    try {
      if (readdirSync(join(dir, 'lease')).includes(owner)) return { revision: revision - 1, active: action, ...(installation && { installation }) }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  if (readRecord(dir).owner !== owner) return operationState(dir)
  return { revision, interrupted: action }
}

function publish(dir, record) {
  const temp = join(dir, randomUUID())
  writeFileSync(temp, JSON.stringify(record), { mode: 0o600 })
  renameSync(temp, join(dir, 'operation.json'))
}

export async function withOperation(dir, action, expected, run) {
  return withLease(dir, async (owner) => {
    const state = operationState(dir)
    if (state.revision !== expected) throw Error('changed')
    const revision = expected + 1
    const record = { revision, action, owner }
    const progress = (phase, version) => publish(dir, {
      ...record, installation: { phase, version, updatedAt: Date.now() },
    })
    if (action === 'install') progress('checking')
    else publish(dir, record)
    const outcome = { revision }
    try {
      return await run(action === 'install' ? progress : undefined)
    } catch (error) {
      if (action === 'install') outcome.installFailed = true
      throw error
    } finally {
      publish(dir, outcome)
    }
  })
}
