import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Vault } from '../src/vault.js'

test('Recover dead and expired orphan locks while preserving live and recent locks', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'recovery-'))
  try {
    const v = new Vault(root, { orphanLockGraceMs: 60000 })
    await v.init()
    const lock = path.join(root, '.obsidian-bridge-write-lock')
    await fs.mkdir(lock)
    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: process.pid, created: Date.now() - 5000, nonce: 'live' }))
    await v.recoverDeadLock(lock)
    assert.equal((await fs.stat(lock)).isDirectory(), true)

    await fs.writeFile(path.join(lock, 'owner.json'), JSON.stringify({ pid: 99999999, created: Date.now() - 5000, nonce: 'dead' }))
    await v.recoverDeadLock(lock)
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' })

    await fs.mkdir(lock)

    // Before grace period: must remain
    const early = await v.recoverDeadLock(lock)
    assert.equal(early, false)
    assert.equal((await fs.stat(lock)).isDirectory(), true)

    const expired = new Date(Date.now() - 120000)
    await fs.utimes(lock, expired, expired)
    const late = await v.recoverDeadLock(lock)
    assert.equal(late, true)
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' })
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
