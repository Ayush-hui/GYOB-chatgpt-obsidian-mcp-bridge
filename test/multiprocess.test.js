import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Vault } from '../src/vault.js'

test('Serialize writers, reject stale updates and release locks after failures', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-lock-'))
  try {
    const first = new Vault(root, { orphanLockGraceMs: 60000 })
    const second = new Vault(root)
    await Promise.all([first.init(), second.init()])
    const initial = await first.create('shared.md', 'original')
    const results = await Promise.allSettled([
      first.update('shared.md', 'first', initial.version),
      second.update('shared.md', 'second', initial.version),
    ])
    assert.equal(results.filter((x) => x.status === 'fulfilled').length, 1)
    assert.equal(results.filter((x) => x.status === 'rejected').length, 1)
    assert.match(results.find((x) => x.status === 'rejected').reason.message, /Version conflict/)
    const content = (await first.read('shared.md')).content
    assert.ok(['first', 'second'].includes(content))
    await assert.rejects(fs.stat(path.join(root, '.obsidian-bridge-write-lock')), { code: 'ENOENT' })

    await assert.rejects(first.update('missing.md', 'x', 'incorrect'))
    assert.equal((await second.create('works.md', 'ok')).content, 'ok')
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})
