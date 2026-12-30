import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Vault } from '../src/vault.js'
import { start } from '../src/server.js'

const TINY_PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='

const fixture = async (fn) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-vault-'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'bridge-data-'))
  try {
    const v = new Vault(root, { dataDir })
    await v.init()
    await fn(v, root, dataDir)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

test('Write, preview, edit and search Markdown notes', async () => {
  // create (idempotent vs conflict), read, preview (no mutation), update, append, patch
  await fixture(async (v, root) => {
    const md = '---\ntopic: calculus\ntags: [limits, exam]\n---\n\nLimit $x^2$ and $$\\frac{1}{2}$$\n#algebra'
    const pv = await v.preview('Concepts/Limit.md', md)
    assert.equal(pv.action, 'create')
    assert.equal(pv.mutated, false)
    await assert.rejects(fs.stat(path.join(root, 'Concepts', 'Limit.md')), { code: 'ENOENT' })

    const a = await v.create('Concepts/Limit.md', md)
    assert.equal(a.verified, true)
    assert.equal(a.created, true)
    assert.match(a.content, /frac/)
    assert.equal(a.frontmatter.topic, 'calculus')
    assert.ok(a.tags.includes('limits'))
    assert.ok(a.tags.includes('algebra'))

    // Identical create retry is idempotent
    const idem = await v.create('Concepts/Limit.md', md)
    assert.equal(idem.idempotent, true)
    assert.equal(idem.created, false)

    // Different create rejected
    await assert.rejects(v.create('Concepts/Limit.md', 'Overwrite'), /different content/)

    // Append with separator
    const app = await v.append('Concepts/Limit.md', 'Added line', a.version)
    assert.equal(app.verified, true)
    assert.ok(app.content.endsWith('\n\nAdded line'))

    // Patch exact & conflict
    const pat = await v.patch('Concepts/Limit.md', 'Added line', 'Patched line', app.version)
    assert.ok(pat.content.includes('Patched line'))
    await assert.rejects(v.patch('Concepts/Limit.md', 'Patched line', 'Bad', app.version), /conflict/)
    await assert.rejects(v.patch('Concepts/Limit.md', 'missing', 'X', pat.version), /exactly once/)

    // Update & stale conflict
    const upd = await v.update('Concepts/Limit.md', 'Changed', pat.version)
    assert.equal(upd.content, 'Changed')
    await assert.rejects(v.update('Concepts/Limit.md', 'Bad', a.version), /conflict/)

    // No temp dir leftovers inside vault
    await assert.rejects(fs.stat(path.join(root, '.obsidian-bridge-tmp')), { code: 'ENOENT' })
  })

  // search supports content, filename, frontmatter meta:, tag:, path:, line numbers
  await fixture(async (v) => {
    await v.create('Formulas/Quadratic.md', '---\nsubject: math\nstatus: verified\n---\nLine 1\nUse $ax^2+bx+c=0$ #algebra')
    await v.create('Concepts/Bayes.md', '---\nsubject: stats\n---\nConditional probability #stats/bayes')

    const byTag = await v.search('tag:algebra')
    assert.equal(byTag.length, 1)
    assert.equal(byTag[0].path, 'Formulas/Quadratic.md')

    const byNestedTag = await v.search('tag:stats')
    assert.equal(byNestedTag.length, 1)
    assert.equal(byNestedTag[0].path, 'Concepts/Bayes.md')

    const byMeta = await v.search('meta:subject=stats')
    assert.equal(byMeta.length, 1)
    assert.equal(byMeta[0].path, 'Concepts/Bayes.md')

    const byText = await v.search('ax^2')
    assert.equal(byText.length, 1)
    assert.equal(byText[0].line, 6)

    const byName = await v.search('name:Quadratic')
    assert.equal(byName.length, 1)

    const byFolder = await v.search('math', { folder: 'Formulas' })
    assert.equal(byFolder.length, 1)
  })
})

test('Reject unsafe paths and binary note reads', async () => {
  // Windows path safety, ADS, reserved names, hidden paths, and symlink escape rejected
  await fixture(async (v, root) => {
    await assert.rejects(v.read('../outside.md'))
    await assert.rejects(v.create('/tmp/absolute.md', 'x'))
    await assert.rejects(v.create('C:/Windows/win.md', 'x'))
    await assert.rejects(v.create('a\\b.md', 'x'))
    await assert.rejects(v.create('note.md:hidden', 'x'))
    await assert.rejects(v.create('CON.md', 'x'))
    await assert.rejects(v.create('folder./note.md', 'x'))
    await assert.rejects(v.create('note.md ', 'x'))
    await assert.rejects(v.create('.obsidian/secret.md', 'secret'))
    await assert.rejects(v.create('.git/config.md', 'secret'))
    await assert.rejects(v.create('.private/secret.md', 'no'))
    await assert.rejects(start({ root, host: '0.0.0.0', port: 0, dataDir: root }), /Public binding prohibited/)

    try {
      await fs.symlink(os.tmpdir(), path.join(root, 'escape'), 'junction')
      await assert.rejects(v.create('escape/pwn.md', 'x'), /Symlinks/)
    } catch (e) {
      if (e.code !== 'EPERM') throw e
    }
  })

  // read rejects non-markdown binary assets
  await fixture(async (v) => {
    await v.create('A.md', 'safe')
    await assert.rejects(v.read('A.png'), /Markdown/)
  })
})

test('Move and link notes and manage separate images', () =>
  fixture(async (v) => {
    // folders, move (note, folder, attachment), link with subpath/alias
    {
      await v.mkdir('Patterns')
      await v.create('Patterns/Linear.md', 'pattern')
      const q = await v.create('Questions/Q1.md', 'Question')
      const linked = await v.addLink('Questions/Q1.md', 'Patterns/Linear.md', q.version, {
        subpath: 'Steps',
        alias: 'lin',
      })
      assert.match(linked.content, /\[\[Patterns\/Linear#Steps\|lin\]\]/)
      // Idempotent duplicate link
      const again = await v.addLink('Questions/Q1.md', 'Patterns/Linear.md', linked.version, {
        subpath: 'Steps',
        alias: 'lin',
      })
      assert.equal(again.idempotent, true)

      const mv = await v.move('Patterns/Linear.md', 'Patterns/Algebra.md')
      assert.equal(mv.linksRepaired, 1)
      assert.match((await v.read('Questions/Q1.md')).content, /\[\[Patterns\/Algebra#Steps\|lin\]\]/)

      await v.create('Patterns/Group/A.md', 'A')
      await v.create('Questions/Q2.md', '[[Patterns/Group/A]]')
      await v.move('Patterns/Group', 'Patterns/Other')
      assert.equal((await v.read('Questions/Q2.md')).content, '[[Patterns/Other/A]]')

      // Attachment move repairs both wiki embeds and Markdown image links
      const qa = await v.create('Questions/Pic.md', 'Diagram below')
      const imgRes = await v.image('Assets/plot.png', 'Questions/Pic.md', qa.version, { storage: 'file', base64: TINY_PNG })
      await v.append('Questions/Pic.md', '![plot](plot.png)', imgRes.version)
      const mvImg = await v.move('Questions/plot.png', 'Images/diagram.png')
      assert.equal(mvImg.linksRepaired, 1)
      const picContent = (await v.read('Questions/Pic.md')).content
      assert.ok(picContent.includes('![[Images/diagram.png]]'))
      assert.ok(picContent.includes('![plot](../Images/diagram.png)'))
    }

    // image dedupe, conflict detection, idempotency, and rollback on failure
    {
      const note = await v.create('Q.md', 'q')
      // Stale note version rolls back new asset
      await assert.rejects(v.image('Assets/fail.png', 'Q.md', 'stale', { storage: 'file', base64: TINY_PNG }), /conflict/)
      await assert.rejects(v.resolve('Assets/fail.png', true))

      // Insert image succeeds
      const r1 = await v.image('Assets/graph.png', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG })
      assert.equal(r1.asset.created, true)
      assert.equal(r1.asset.deduped, false)
      assert.match(r1.content, /!\[\[graph\.png\]\]/)

      // Re-inserting identical bytes dedupes asset and is idempotent on embed
      const r2 = await v.image('Assets/graph.png', 'Q.md', r1.version, { storage: 'file', base64: TINY_PNG })
      assert.equal(r2.asset.deduped, true)
      assert.equal(r2.asset.created, false)
      assert.equal(r2.idempotent, true)

      // Different bytes to same asset path rejected
      const differentPng = Buffer.from(TINY_PNG, 'base64')
      differentPng[differentPng.length - 1] ^= 1
      await assert.rejects(
        v.image('Assets/graph.png', 'Q.md', r2.version, { storage: 'file', base64: differentPng.toString('base64') }),
        /different content/,
      )
    }
  }))

test('merge preserves all content, rewrites inbound links, archives source outside vault, rolls back on conflict', () =>
  fixture(async (v, root, dataDir) => {
    const src = await v.create('Patterns/DupPattern.md', 'Duplicate pattern details $a+b$')
    const tgt = await v.create('Patterns/MainPattern.md', 'Main pattern details $c+d$')
    await v.create('Questions/Q1.md', 'Solved using [[Patterns/DupPattern|dup]].')

    // Stale version conflict leaves everything untouched
    await assert.rejects(
      v.merge('Patterns/DupPattern.md', 'Patterns/MainPattern.md', 'stale', tgt.version),
      /conflict/,
    )
    assert.equal((await v.read('Patterns/DupPattern.md')).version, src.version)

    const merged = await v.merge('Patterns/DupPattern.md', 'Patterns/MainPattern.md', src.version, tgt.version)
    assert.equal(merged.verified, true)
    assert.equal(merged.linksRepaired, 1)
    assert.ok(merged.content.includes('Main pattern details $c+d$'))
    assert.ok(merged.content.includes('Duplicate pattern details $a+b$'))
    assert.ok(merged.content.includes('obsidian-bridge:merged-from'))

    // Inbound link rewritten to target
    assert.equal((await v.read('Questions/Q1.md')).content, 'Solved using [[Patterns/MainPattern|dup]].')

    // Source removed from live vault, archived recoverably in dataDir/trash
    await assert.rejects(v.resolve('Patterns/DupPattern.md', true))
    assert.ok(merged.archivedTo.startsWith(path.join(dataDir, 'trash')))
    assert.ok(!merged.archivedTo.startsWith(root))
    const archived = await fs.readFile(merged.archivedTo, 'utf8')
    assert.equal(archived, src.content)
  }))
