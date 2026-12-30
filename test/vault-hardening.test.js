import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { Vault } from '../src/vault.js'
import { ImageInbox, validateImageBuffer } from '../src/inbox.js'
import {
  buildLinkIndex,
  parseLinks,
  rewriteInboundLinksToTarget,
  rewriteLinks,
} from '../src/links.js'
import { MAX_IMAGE_BYTES, writeSecureFile } from '../src/config.js'

const TINY_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='
const TINY_PNG = Buffer.from(TINY_PNG_B64, 'base64')
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01])
const GIF_BYTES = Buffer.concat([Buffer.from('GIF89a'), Buffer.alloc(10)])
const WEBP_BYTES = Buffer.concat([Buffer.from('RIFF'), Buffer.from([0x10, 0, 0, 0]), Buffer.from('WEBP'), Buffer.alloc(8)])

const fixture = async (fn, vaultOptions = {}) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-hard-vault-'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-hard-data-'))
  try {
    const v = new Vault(root, { dataDir, ...vaultOptions })
    await v.init()
    await fn(v, root, dataDir)
  } finally {
    await fs.rm(root, { recursive: true, force: true })
    await fs.rm(dataDir, { recursive: true, force: true })
  }
}

async function walkAllFiles(dir, base = dir, out = []) {
  const entries = await fs.readdir(dir, { withFileTypes: true })
  for (const e of entries) {
    const full = path.join(dir, e.name)
    const rel = path.relative(base, full).split(path.sep).join('/')
    if (e.isDirectory()) {
      out.push(`${rel}/`)
      await walkAllFiles(full, base, out)
    } else {
      out.push(rel)
    }
  }
  return out.sort()
}

async function assertNoVaultArtifacts(root) {
  const files = await walkAllFiles(root)
  assert.equal(
    files.some((f) => f.startsWith('.obsidian-bridge') || /\.(bak|tmp|orig|swp)$/i.test(f) || /~$/.test(f)),
    false,
    `unexpected vault artifacts: ${JSON.stringify(files)}`,
  )
  return files
}

test('Merge paths, self-merge protection and archive isolation', async () => {
  // B1 merge rebases relative links/images across folders and rewrites links to source in target and appended source
  await fixture(async (v) => {
    await v.create('Concepts/Other.md', 'Other concept')
    await fs.mkdir(path.join(v.root, 'Concepts', 'Assets'), { recursive: true })
    await fs.writeFile(path.join(v.root, 'Concepts', 'Assets', 'pic.png'), TINY_PNG)
    const src = await v.create(
      'Concepts/Sub/Source.md',
      'Rel [other](../Other.md) and ![pic](../Assets/pic.png) and self [[Concepts/Sub/Source|me]] and [[Source]]',
    )
    const tgt = await v.create(
      'Patterns/Target.md',
      'Target sees [[Concepts/Sub/Source|src]] and [[Source]] and [md](../Concepts/Sub/Source.md)',
    )

    const merged = await v.merge('Concepts/Sub/Source.md', 'Patterns/Target.md', src.version, tgt.version)
    assert.equal(merged.verified, true)
    assert.equal(merged.unresolvedAfterMerge.length, 0)

    const content = merged.content
    // Target's own links to source rewritten to target
    assert.ok(content.includes('[[Patterns/Target|src]]'))
    assert.ok(content.includes('[md](Target.md)'), `target relative markdown link should be rebased: ${content}`)
    // Appended source relative links rebased from Concepts/Sub -> Patterns
    assert.ok(content.includes('[other](../Concepts/Other.md)'), content)
    assert.ok(content.includes('![pic](../Concepts/Assets/pic.png)'), content)
    // Self links to source inside appended content rewritten to target
    assert.ok(content.includes('[[Patterns/Target|me]]'))
    assert.ok(!content.includes('[[Concepts/Sub/Source'))
    assert.ok(!content.includes('[[Source]]'))

    const post = await v.links({ path: 'Patterns/Target.md' })
    assert.equal(post.unresolved.length, 0)
    assert.equal(post.ambiguous.length, 0)
    // All three rewritten links resolve either to target or to the referenced assets/notes
    const tos = post.outgoing.map((o) => o.to)
    assert.ok(tos.includes('Concepts/Other.md'))
    assert.ok(tos.includes('Concepts/Assets/pic.png'))
    assert.ok(tos.includes('Patterns/Target.md'))
  })

  // B8 merge rejects same-file source/target regardless of path casing
  await fixture(async (v) => {
    const a = await v.create('Notes/Case.MD', 'same note')
    await assert.rejects(
      v.merge('Notes/Case.MD', 'notes/case.md', a.version, a.version),
      /distinct Markdown notes/,
    )
    const b = await v.create('Plain.md', 'same note')
    await assert.rejects(
      v.merge('Plain.md', 'PLAIN.MD', b.version, b.version),
      /distinct Markdown notes/,
    )
  })

  // B5 merge rejects dataDir inside the live vault root (constructor dataDir, nested, and case variants)
  {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-hard-b5-'))
    try {
      for (const dataDir of [root, path.join(root, 'Data'), path.join(root, 'NESTED', 'Deep')]) {
        const v = new Vault(root, { dataDir })
        await v.init()
        await v.create('A.md', 'a')
        await v.create('B.md', 'b')
        const a = await v.read('A.md')
        const b = await v.read('B.md')
        await assert.rejects(
          v.merge('A.md', 'B.md', a.version, b.version),
          /dataDir must be outside the live vault root/,
        )
      }
      // Case-insensitive containment: root is realpath'd; nested dir with different casing still refused
      const vCase = new Vault(root, { dataDir: path.join(root.toUpperCase(), 'Nested') })
      await vCase.init()
      const a = await vCase.read('A.md')
      const b = await vCase.read('B.md')
      await assert.rejects(
        vCase.merge('A.md', 'B.md', a.version, b.version),
        /dataDir must be outside the live vault root/,
      )
    } finally {
      await fs.rm(root, { recursive: true, force: true })
    }
  }
})

test('Folder moves preserve casing and explicit extensions', async () => {
  // B2 Windows case-only rename, case-insensitive move-into-self rejection, and actual-casing folder moves with link rewrite
  await fixture(async (v, root) => {
    await v.create('Notes/limit.md', 'limit note')
    const renamed = await v.move('Notes/limit.md', 'Notes/Limit.md')
    assert.equal(renamed.verified, true)
    assert.equal(renamed.to, 'Notes/Limit.md')
    assert.equal((await v.read('Notes/Limit.md')).content, 'limit note')
    if (process.platform === 'win32') {
      const entries = await fs.readdir(path.join(root, 'Notes'))
      assert.ok(entries.includes('Limit.md'), `expected on-disk Limit.md, got ${entries}`)
    }

    // Case-insensitive containment guard: moving Math into math/sub must be rejected
    await v.create('Math/A.md', 'A')
    await assert.rejects(v.move('Math', 'math/sub'), /Cannot move into itself/)

    // Actual on-disk folder casing is resolved for `from`
    await v.create('Patterns/X.md', 'X')
    await v.create('Index.md', '[[Patterns/X]]')
    const moved = await v.move('patterns', 'NewPatterns')
    assert.equal(moved.from, 'Patterns')
    assert.equal(moved.to, 'NewPatterns')
    assert.equal(moved.isFolder, true)
    assert.equal(moved.verified, true)
    assert.equal((await v.read('Index.md')).content, '[[NewPatterns/X]]')
    assert.equal((await v.read('NewPatterns/X.md')).content, 'X')
    const rootEntries = await fs.readdir(root)
    assert.ok(rootEntries.includes('NewPatterns'))
  })

  // B13 standalone and vault folder moves preserve explicit .md extension
  await fixture(async (v) => {
    const standalone = rewriteLinks(
      '[[Folder/Note.md]] and [n](Folder/Note.md)',
      'Index.md',
      'Folder',
      'Renamed',
      true,
    )
    assert.equal(standalone, '[[Renamed/Note.md]] and [n](Renamed/Note.md)')

    await v.create('Folder/Note.md', 'note')
    await v.create('Index.md', '[[Folder/Note.md]] and [n](Folder/Note.md)')
    await v.move('Folder', 'Renamed')
    assert.equal((await v.read('Index.md')).content, '[[Renamed/Note.md]] and [n](Renamed/Note.md)')
  })
})

test('Preserve table aliases, nested text and spaces in links', () =>
  fixture(async (v) => {
    // B3 table-escaped [[Target\\|Alias]] parses, analyzes, moves, merges, and rewrites while preserving the escaped pipe
    {
      const row = '| [[Notes/Target\\|Alias]] |'
      const parsed = parseLinks(row)
      assert.equal(parsed.length, 1)
      assert.equal(parsed[0].kind, 'wiki')
      assert.equal(parsed[0].base, 'Notes/Target')
      assert.equal(parsed[0].alias, 'Alias')
      assert.equal(parsed[0].escapedPipe, true)
      assert.equal(parsed[0].raw, '[[Notes/Target\\|Alias]]')

      await v.create('Notes/Target.md', 'Target')
      await v.create('Index.md', row)
      const out = await v.links({ path: 'Index.md' })
      assert.equal(out.unresolved.length, 0)
      assert.equal(out.outgoing.length, 1)
      assert.equal(out.outgoing[0].to, 'Notes/Target.md')
      assert.equal(out.outgoing[0].alias, 'Alias')
      const back = await v.links({ path: 'Notes/Target.md' })
      assert.equal(back.backlinks.length, 1)
      assert.equal(back.backlinks[0].from, 'Index.md')
      assert.equal(back.backlinks[0].raw, '[[Notes/Target\\|Alias]]')

      await v.move('Notes/Target.md', 'Archive/New.md')
      assert.equal((await v.read('Index.md')).content, '| [[Archive/New\\|Alias]] |')

      // Merge variation
      const src = await v.create('Notes/Old.md', 'Old body')
      const tgt = await v.create('Notes/Main.md', 'Main body')
      await v.create('Table.md', '| [[Notes/Old\\|OldAlias]] |')
      const merged = await v.merge('Notes/Old.md', 'Notes/Main.md', src.version, tgt.version)
      assert.equal(merged.unresolvedAfterMerge.length, 0)
      assert.equal((await v.read('Table.md')).content, '| [[Notes/Main\\|OldAlias]] |')
    }

    // B16 wiki link alias containing [here](Old.md) is parsed as one wiki link and rewritten preserving the alias
    {
      const content = 'See [[Old|see [here](Old.md)]] now'
      const parsed = parseLinks(content)
      assert.equal(parsed.length, 1)
      assert.equal(parsed[0].kind, 'wiki')
      assert.equal(parsed[0].base, 'Old')
      assert.equal(parsed[0].alias, 'see [here](Old.md)')
      assert.equal(parsed[0].raw, '[[Old|see [here](Old.md)]]')

      assert.equal(
        rewriteLinks(content, 'Index.md', 'Old.md', 'New.md'),
        'See [[New|see [here](Old.md)]] now',
      )
      const idx = buildLinkIndex(['Old.md', 'New.md', 'Index.md'])
      assert.equal(
        rewriteInboundLinksToTarget(content, 'Q.md', 'Old.md', 'New.md', idx),
        'See [[New|see [here](Old.md)]] now',
      )

      // Vault move end-to-end
      await v.create('Old.md', 'old')
      await v.create('Q.md', content)
      const moved = await v.move('Old.md', 'New.md')
      assert.equal(moved.linksRepaired, 1)
      assert.equal((await v.read('Q.md')).content, 'See [[New|see [here](Old.md)]] now')
    }

    // B11 angle-bracket Markdown destinations preserve literal spaces (no %20) on rewrite and move
    {
      assert.equal(
        rewriteLinks('[doc](<My Notes/Old Note.md>)', 'Spaces.md', 'My Notes/Old Note.md', 'New Notes/New Note.md'),
        '[doc](<New Notes/New Note.md>)',
      )
      await v.create('My Notes/Old Note.md', 'note')
      await v.create('Spaces.md', '[doc](<My Notes/Old Note.md>)')
      const moved = await v.move('My Notes/Old Note.md', 'New Notes/New Note.md')
      assert.equal(moved.linksRepaired, 1)
      const content = (await v.read('Spaces.md')).content
      assert.equal(content, '[doc](<New Notes/New Note.md>)')
      assert.ok(!content.includes('%20'))
    }
  }))

test('Atomic file edits, rollback and temporary file cleanup', async () => {
  // B4 create/image hooks: failures leave no partial file, no temp dir, no lock, and roll back created assets
  {
    // create hook failure
    await fixture(async (v, root) => {
      const before = (await walkAllFiles(root)).length
      await assert.rejects(
        v.create('HookNote.md', 'content'),
        /simulated create failure/,
      )
      await assert.rejects(fs.stat(path.join(root, 'HookNote.md')), { code: 'ENOENT' })
      assert.equal((await walkAllFiles(root)).length, before)
      await assertNoVaultArtifacts(root)
      assert.equal((await fs.readdir(root)).length, 0)
    }, {
      _createWriteHook: async (target) => {
        if (target.endsWith('HookNote.md')) throw new Error('simulated create failure')
      },
    })

    // create hook failure during image asset creation
    await fixture(async (v, root) => {
      const note = await v.create('Q.md', 'question')
      await assert.rejects(
        v.image('Assets/pic.png', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG_B64 }),
        /simulated asset failure/,
      )
      await assert.rejects(v.resolve('pic.png', true), { code: 'ENOENT' })
      assert.equal((await v.read('Q.md')).content, 'question')
      assert.deepEqual(await assertNoVaultArtifacts(root), ['Q.md'])
    }, {
      _createWriteHook: async (target) => {
        if (target.endsWith('pic.png')) throw new Error('simulated asset failure')
      },
    })

    // atomic write failure (create) leaves no temp file
    await fixture(async (v, root) => {
      const note = await v.create('Q.md', 'question')
      await assert.rejects(
        v.update('Q.md', 'changed', note.version),
        /simulated atomic write failure/,
      )
      assert.equal((await v.read('Q.md')).content, 'question')
      assert.deepEqual(await assertNoVaultArtifacts(root), ['Q.md'])
    }, {
      _atomicWriteHook: async () => {
        throw new Error('simulated atomic write failure')
      },
    })

    // image: asset created, then note update fails -> asset rolled back
    await fixture(async (v, root) => {
      const note = await v.create('Q.md', 'question')
      await assert.rejects(
        v.image('Assets/pic.png', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG_B64 }),
        /simulated note write failure/,
      )
      await assert.rejects(v.resolve('pic.png', true), { code: 'ENOENT' })
      assert.equal((await v.read('Q.md')).content, 'question')
      // Newly created empty Assets/ parent is also cleaned up on rollback
      assert.deepEqual(await assertNoVaultArtifacts(root), ['Q.md'])
    }, {
      _atomicWriteHook: async (target, content) => {
        if (target.endsWith('Q.md') && content.includes('![[pic.png]]')) {
          throw new Error('simulated note write failure')
        }
      },
    })
  }

  // C6 move mid-rewrite failure rolls back rename + first rewritten note and leaves no artifacts
  await fixture(async (v, root) => {
    await v.create('Old.md', 'old body')
    await v.create('A.md', '[[Old]]')
    await v.create('B.md', '[[Old]]')
    const failing = new Vault(root, {
      dataDir: v.dataDir,
      _atomicWriteHook: async (target, content) => {
        if (target.endsWith('B.md') && content.includes('[[New]]')) {
          throw new Error('simulated second rewrite failure')
        }
      },
    })
    await failing.init()
    await assert.rejects(failing.move('Old.md', 'New.md'), /simulated second rewrite failure/)

    // Rename rolled back
    await assert.rejects(fs.stat(path.join(root, 'New.md')), { code: 'ENOENT' })
    assert.equal((await failing.read('Old.md')).content, 'old body')
    // First rewritten note rolled back; second never changed
    assert.equal((await failing.read('A.md')).content, '[[Old]]')
    assert.equal((await failing.read('B.md')).content, '[[Old]]')
    const files = await assertNoVaultArtifacts(root)
    assert.deepEqual(files, ['A.md', 'B.md', 'Old.md'])
  })

  // C6 normal edits leave no .bak/backup/tmp/lock files and produce only the expected vault listing
  await fixture(async (v, root) => {
    let n = await v.create('Notes/Start.md', 'Start $x^2$')
    n = await v.update('Notes/Start.md', 'Start $x^2$ v2', n.version)
    n = await v.patch('Notes/Start.md', 'v2', 'v3', n.version)
    n = await v.append('Notes/Start.md', 'tail', n.version)
    n = await v.image('Assets/pic.png', 'Notes/Start.md', n.version, { storage: 'file', base64: TINY_PNG_B64 })
    await v.create('Other.md', '[[Notes/Start]]')
    await v.move('Other.md', 'Moved/Other.md')
    const src = await v.create('Dup.md', 'dup body [[Notes/Start]]')
    const tgt = await v.read('Moved/Other.md')
    await v.merge('Dup.md', 'Moved/Other.md', src.version, tgt.version)

    const files = await walkAllFiles(root)
    assert.deepEqual(files, ['Moved/', 'Moved/Other.md', 'Notes/', 'Notes/Start.md', 'Notes/pic.png'])
    await assertNoVaultArtifacts(root)
  })
})

test('Search respects folder casing and metadata tokens', () =>
  fixture(async (v) => {
    // B6 search folder filter is case-insensitive (formulas -> Formulas)
    {
      await v.create('Formulas/Quadratic.md', 'needle in formulas')
      await v.create('Concepts/Bayes.md', 'needle in concepts')
      const lower = await v.search('needle', { folder: 'formulas' })
      assert.equal(lower.length, 1)
      assert.equal(lower[0].path, 'Formulas/Quadratic.md')
      const upper = await v.search('needle', { folder: 'FORMULAS/' })
      assert.equal(upper.length, 1)
      assert.equal(upper[0].path, 'Formulas/Quadratic.md')
      const all = await v.search('needle')
      assert.equal(all.length, 2)
    }

    // B15 search matches semantic frontmatter tokens and never raw JSON serialization punctuation
    {
      await v.create(
        'MetaNote.md',
        ['---', 'status: active', 'tags:', '  - limits', '  - calculus', 'topic: alpha', '---', 'Plain body words only'].join('\n'),
      )
      // Semantic tokens match
      const byTag = await v.search('limits')
      assert.equal(byTag.length, 1)
      assert.equal(byTag[0].path, 'MetaNote.md')
      assert.equal((await v.search('active')).length, 1)
      assert.equal((await v.search('alpha')).length, 1)
      assert.equal((await v.search('meta:status=active')).length, 1)
      assert.equal((await v.search('tag:limits')).length, 1)

      // JSON punctuation artifacts that only existed in JSON.stringify(frontmatter) must NOT match
      for (const artifact of ['["', '{"', ':"', '","', ',']) {
        const hits = await v.search(artifact)
        assert.equal(hits.length, 0, `raw JSON punctuation query ${JSON.stringify(artifact)} must not match frontmatter`)
      }
    }
  }))

test('B7 .MD notes work across read/preview/create/update/patch/append/search/list/links/move/addLink/image/merge', () =>
  fixture(async (v) => {
    // preview + create
    const pv = await v.preview('Notes/Upper.MD', 'v1')
    assert.equal(pv.action, 'create')
    assert.equal(pv.mutated, false)
    const created = await v.create('Notes/Upper.MD', 'v1')
    assert.equal(created.created, true)
    assert.equal(created.verified, true)

    // read
    assert.equal((await v.read('Notes/Upper.MD')).content, 'v1')

    // update / patch / append
    const upd = await v.update('Notes/Upper.MD', 'v2', created.version)
    assert.equal(upd.content, 'v2')
    const pat = await v.patch('Notes/Upper.MD', 'v2', 'v3', upd.version)
    assert.equal(pat.content, 'v3')
    const app = await v.append('Notes/Upper.MD', 'v4', pat.version)
    assert.equal(app.content, 'v3\n\nv4')

    // search
    const found = await v.search('v4')
    assert.equal(found.length, 1)
    assert.equal(found[0].path, 'Notes/Upper.MD')

    // list
    const listed = await v.list('Notes')
    const fileEntry = listed.find((e) => e.type === 'file' && e.name === 'Upper.MD')
    assert.ok(fileEntry, `list should include Upper.MD: ${JSON.stringify(listed)}`)
    assert.equal(fileEntry.path, 'Notes/Upper.MD')

    // links
    await v.create('Notes/Index.MD', 'See [[Upper.MD]]')
    const back = await v.links({ path: 'Notes/Upper.MD' })
    assert.equal(back.backlinks.length, 1)
    assert.equal(back.backlinks[0].from, 'Notes/Index.MD')

    // addLink (note and target both .MD)
    await v.create('Notes/Target.MD', 'target')
    const idx = await v.read('Notes/Index.MD')
    const linked = await v.addLink('Notes/Index.MD', 'Notes/Target.MD', idx.version)
    assert.equal(linked.added, true)
    assert.match(linked.content, /\[\[Notes\/Target\]\]/)
    const relinked = await v.addLink('Notes/Index.MD', 'Notes/Target.MD', linked.version)
    assert.equal(relinked.idempotent, true)

    // move (explicit .MD)
    await v.create('Notes/Movable.MD', 'move me')
    const moved = await v.move('Notes/Movable.MD', 'Notes/Moved.MD')
    assert.equal(moved.verified, true)
    assert.equal((await v.read('Notes/Moved.MD')).content, 'move me')

    // image into .MD note with uppercase extension
    const cur = await v.read('Notes/Upper.MD')
    const img = await v.image('Assets/pic.PNG', 'Notes/Upper.MD', cur.version, { storage: 'file', base64: TINY_PNG_B64 })
    assert.equal(img.verified, true)
    assert.ok(img.content.includes('![[pic.PNG]]'))

    // merge .MD notes
    const src = await v.create('Notes/Src.MD', 'source body')
    const dst = await v.create('Notes/Dst.MD', 'target body')
    await v.create('Notes/LinkToSrc.MD', 'See [[Notes/Src.MD|src]]')
    const merged = await v.merge('Notes/Src.MD', 'Notes/Dst.MD', src.version, dst.version)
    assert.equal(merged.verified, true)
    assert.ok(merged.content.includes('source body'))
    assert.ok(merged.content.includes('target body'))
    // Explicit .MD extension on the original link is preserved case-insensitively
    assert.equal((await v.read('Notes/LinkToSrc.MD')).content, 'See [[Notes/Dst.MD|src]]')
  }))

test('Validate link targets and ignore examples in code and math', () =>
  fixture(async (v) => {
    // B9 addLink rejects folder targets and nonexistent targets
    {
      const note = await v.create('Source.md', 'note')
      await v.mkdir('Folder')
      await assert.rejects(
        v.addLink('Source.md', 'Folder', note.version),
        /must be a file, not a folder/,
      )
      await assert.rejects(
        v.addLink('Source.md', 'Missing.md', note.version),
        /ENOENT|no such file/i,
      )
      assert.equal((await v.read('Source.md')).content, 'note')
    }

    // B10 addLink and image idempotency ignore code, inline code, and math raw strings
    {
      const codeOnly = [
        'Inline code `[[Target]]` and `![[pic.png]]`.',
        'Math $[[Target]]$ and $$![[pic.png]]$$ and $\\text{[[Target]]}$.',
        '```md',
        '[[Target]]',
        '![[pic.png]]',
        '```',
      ].join('\n')
      await v.create('Target.md', 'Target')
      const created = await v.create('Note.md', codeOnly)

      // Code/math copies do NOT satisfy idempotency -> real link and embed are added
      const linked = await v.addLink('Note.md', 'Target.md', created.version)
      assert.equal(linked.added, true)
      assert.ok(linked.content.trimEnd().endsWith('[[Target]]'))
      const relinked = await v.addLink('Note.md', 'Target.md', linked.version)
      assert.equal(relinked.idempotent, true)
      assert.equal(relinked.added, false)

      const img = await v.image('Assets/pic.png', 'Note.md', relinked.version, { storage: 'file', base64: TINY_PNG_B64 })
      assert.equal(img.embedAdded, true)
      assert.ok(img.content.trimEnd().endsWith('![[pic.png]]'))
      const imgAgain = await v.image('Assets/pic.png', 'Note.md', img.version, { storage: 'file', base64: TINY_PNG_B64 })
      assert.equal(imgAgain.idempotent, true)
      assert.equal(imgAgain.embedAdded, false)
    }
  }))

test('Preserve LaTeX and escaped dollars through note edits', () =>
  fixture(async (v) => {
    // B12 $...$, $$...$$, and escaped \\$ do not create or hide links during parse/rewrite
    {
      const content = [
        'Price is \\$5 and \\$10, see [[Real]].',
        'Inline math $[[Fake1]]$ and $x + y$ here.',
        'Display math:',
        '$$',
        '[[Fake2]]',
        '$$',
        'Inline code `[[Code1]]` and fenced:',
        '```',
        '[[Fenced]]',
        '```',
      ].join('\n')
      const parsed = parseLinks(content)
      assert.equal(parsed.length, 1)
      assert.equal(parsed[0].base, 'Real')

      assert.equal(
        rewriteLinks(content, 'Index.md', 'Real.md', 'Renamed.md'),
        content.replace('[[Real]]', '[[Renamed]]'),
      )

      // Vault-level move rewrites only the real link
      await v.create('Real.md', 'real')
      await v.create('Index.md', content)
      const moved = await v.move('Real.md', 'Renamed.md')
      assert.equal(moved.linksRepaired, 1)
      const after = (await v.read('Index.md')).content
      assert.ok(after.includes('[[Renamed]]'))
      assert.ok(after.includes('$[[Fake1]]$'))
      assert.ok(after.includes('[[Fake2]]'))
      assert.ok(after.includes('`[[Code1]]`'))
      assert.ok(after.includes('[[Fenced]]'))
      assert.ok(after.includes('\\$5 and \\$10'))

      // addLink sees a link only inside math as missing -> adds real one
      await v.create('MathOnly.md', 'Only $[[Target]]$ here')
      const note = await v.read('MathOnly.md')
      await v.create('Target.md', 't')
      const added = await v.addLink('MathOnly.md', 'Target.md', note.version)
      assert.equal(added.added, true)
    }

    // C6 LaTeX is preserved verbatim through create/update/patch/append/merge
    {
      const latex = [
        'Inline $a^2 + b^2 = c^2$ and standalone $x$.',
        '$$',
        '\\frac{a}{b} + \\sum_{i=1}^{n} i = \\int_0^1 x^2 \\, dx',
        '$$',
        'Matrix $$\\begin{pmatrix}1 & 2\\\\3 & 4\\end{pmatrix}$$ and aligned $$\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}$$.',
        'Cases: $f(x) = \\begin{cases} 1 & x > 0 \\\\ 0 & x \\le 0 \\end{cases}$ and \\$ escaped dollar.',
      ].join('\n')
      const created = await v.create('Math/Latex.md', latex)
      assert.equal(created.content, latex)
      assert.equal((await v.read('Math/Latex.md')).content, latex)

      const updatedContent = latex + '\n\nNew display:\n$$\n\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1\n$$'
      const updated = await v.update('Math/Latex.md', updatedContent, created.version)
      assert.equal(updated.verified, true)
      assert.equal((await v.read('Math/Latex.md')).content, updatedContent)

      const patched = await v.patch('Math/Latex.md', '\\frac{a}{b}', '\\frac{p}{q}', updated.version)
      assert.ok(patched.content.includes('\\frac{p}{q} + \\sum_{i=1}^{n} i = \\int_0^1 x^2 \\, dx'))
      assert.ok(patched.content.includes('\\begin{pmatrix}1 & 2\\\\3 & 4\\end{pmatrix}'))
      assert.ok(patched.content.includes('\\begin{aligned}x &= 1 \\\\ y &= 2\\end{aligned}'))
      assert.ok(patched.content.includes('\\$ escaped dollar'))

      const appended = await v.append('Math/Latex.md', 'Tail $e^{i\\pi} + 1 = 0$ and $$\\dots$$', patched.version)
      assert.ok(appended.content.endsWith('Tail $e^{i\\pi} + 1 = 0$ and $$\\dots$$'))

      // Merge preserves source LaTeX verbatim
      const srcLatex = 'Source formula:\n$$\n\\prod_{k=1}^{n} k = n!\n$$\nInline $\\alpha^2 + \\beta^2$.'
      const dstLatex = 'Target formula:\n$$\n\\sqrt{x^2 + y^2}\n$$'
      const src = await v.create('Math/SrcLatex.md', srcLatex)
      const dst = await v.create('Math/DstLatex.md', dstLatex)
      const merged = await v.merge('Math/SrcLatex.md', 'Math/DstLatex.md', src.version, dst.version)
      assert.equal(merged.verified, true)
      assert.ok(merged.content.startsWith(dstLatex))
      assert.ok(merged.content.endsWith(srcLatex))
      assert.ok(merged.content.includes('\\prod_{k=1}^{n} k = n!'))
      assert.ok(merged.content.includes('\\alpha^2 + \\beta^2'))
    }
  }))

test('B14 invalid Windows chars, control chars, and COM0-9/LPT0-9 rejected; COM10/LPT10 allowed', () =>
  fixture(async (v) => {
    const invalid = [
      'bad<name.md',
      'bad>name.md',
      'bad"name.md',
      'bad|name.md',
      'bad?name.md',
      'bad*name.md',
      'bad\x01name.md',
      'bad\x1fname.md',
      'bad\x7fname.md',
      'folder/COM0.md',
      'COM1.md',
      'COM2.md',
      'COM3.md',
      'COM4.md',
      'COM5.md',
      'COM6.md',
      'COM7.md',
      'COM8.md',
      'COM9.md',
      'LPT0.md',
      'LPT1.md',
      'LPT2.md',
      'LPT3.md',
      'LPT4.md',
      'LPT5.md',
      'LPT6.md',
      'LPT7.md',
      'LPT8.md',
      'LPT9.md',
      'nested/com4.md',
      'LPT9',
      'COM9.txt',
      'nul',
      'CON.md',
      'PRN',
      'AUX.md',
    ]
    for (const p of invalid) {
      await assert.rejects(v.create(p, 'x'), `expected path to be rejected: ${JSON.stringify(p)}`)
    }
    for (const p of ['COM10.md', 'LPT10.md', 'COM100.md', 'LPT100.MD']) {
      const res = await v.create(p, `ok:${p}`)
      assert.equal(res.verified, true, `expected path to be allowed: ${p}`)
    }
    assert.equal((await v.mkdir('COM12')).verified, true)
    assert.equal((await v.mkdir('LPT12')).verified, true)
    await assert.rejects(v.mkdir('con'), /reserved|invalid/i)
    await assert.rejects(v.mkdir('LPT9'), /reserved|invalid/i)
  }))

test('B17 recoverDeadLock never overwrites a fresh lock and leaves no .recovering-* quarantine leftovers after success/restore', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-hard-b17-'))
  try {
    const lock = path.join(root, '.obsidian-bridge-write-lock')
    const deadOwner = (nonce = 'dead') => JSON.stringify({ pid: 99999999, created: Date.now() - 5000, nonce })
    const liveOwner = (nonce) => JSON.stringify({ pid: process.pid, created: Date.now() - 5000, nonce })
    const reset = async () => {
      await fs.rm(lock, { recursive: true, force: true })
      for (const e of await fs.readdir(root)) {
        if (e.startsWith('.obsidian-bridge-write-lock.recovering-')) {
          await fs.rm(path.join(root, e), { recursive: true, force: true })
        }
      }
    }
    const leftovers = async () => (await fs.readdir(root)).filter((e) => e.includes('.recovering-'))

    // Case 1: dead lock recovered while a fresh lock appears at the original path -> fresh lock untouched
    let seenQuarantine = null
    let v = new Vault(root, {
      _recoverDeadLockHook: async ({ lock: lockPath, quarantine }) => {
        seenQuarantine = quarantine
        await fs.mkdir(lockPath)
        await fs.writeFile(path.join(lockPath, 'owner.json'), liveOwner('fresh'))
      },
    })
    await v.init()
    await fs.mkdir(lock)
    await fs.writeFile(path.join(lock, 'owner.json'), deadOwner('dead1'))
    const recovered = await v.recoverDeadLock(lock)
    assert.equal(recovered, true)
    assert.ok(seenQuarantine)
    assert.equal(JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')).nonce, 'fresh')
    assert.deepEqual(await leftovers(), [])

    // Case 2: post-quarantine recheck discovers a LIVE owner and a fresh lock exists at original path:
    // must NOT overwrite the fresh lock; quarantine stays inspectable (not silently deleted).
    await reset()
    v = new Vault(root, {
      _recoverDeadLockHook: async ({ lock: lockPath, quarantine }) => {
        await fs.writeFile(path.join(quarantine, 'owner.json'), liveOwner('live-in-quarantine'))
        await fs.mkdir(lockPath)
        await fs.writeFile(path.join(lockPath, 'owner.json'), liveOwner('fresh2'))
      },
    })
    await v.init()
    await fs.mkdir(lock)
    await fs.writeFile(path.join(lock, 'owner.json'), deadOwner('dead2'))
    const recovered2 = await v.recoverDeadLock(lock)
    assert.equal(recovered2, false)
    assert.equal(JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')).nonce, 'fresh2')
    const quarantines = await leftovers()
    assert.equal(quarantines.length, 1)
    const quarantinedOwner = JSON.parse(await fs.readFile(path.join(root, quarantines[0], 'owner.json'), 'utf8'))
    assert.equal(quarantinedOwner.nonce, 'live-in-quarantine')

    // Case 3: live owner in quarantine and NO lock at original path -> restored to lock, no leftovers
    await reset()
    v = new Vault(root, {
      _recoverDeadLockHook: async ({ quarantine }) => {
        await fs.writeFile(path.join(quarantine, 'owner.json'), liveOwner('live-restored'))
      },
    })
    await v.init()
    await fs.mkdir(lock)
    await fs.writeFile(path.join(lock, 'owner.json'), deadOwner('dead3'))
    const recovered3 = await v.recoverDeadLock(lock)
    assert.equal(recovered3, false)
    assert.equal(JSON.parse(await fs.readFile(path.join(lock, 'owner.json'), 'utf8')).nonce, 'live-restored')
    assert.deepEqual(await leftovers(), [])

    // Case 4: ordinary dead-PID recovery leaves no quarantine dirs
    await reset()
    v = new Vault(root)
    await v.init()
    await fs.mkdir(lock)
    await fs.writeFile(path.join(lock, 'owner.json'), deadOwner('dead4'))
    assert.equal(await v.recoverDeadLock(lock), true)
    await assert.rejects(fs.stat(lock), { code: 'ENOENT' })
    assert.deepEqual(await leftovers(), [])
  } finally {
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('Image format and size validation and failed inbox cleanup', async () => {
  // B18 ImageInbox removes the orphan image file when writing the JSON sidecar fails
  {
    const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'ob-hard-b18-'))
    try {
      const inbox = new ImageInbox(dataDir, {
        writeFile: async (file, content, mode) => {
          if (file.endsWith('.json')) throw new Error('simulated sidecar write failure')
          return writeSecureFile(file, content, mode)
        },
      })
      await assert.rejects(
        inbox.add({ name: 'shot.png', buffer: TINY_PNG }),
        /simulated sidecar write failure/,
      )
      const entries = await fs.readdir(path.join(dataDir, 'inbox'))
      assert.deepEqual(entries, [], `orphan image should have been removed, found: ${JSON.stringify(entries)}`)
      assert.equal((await inbox.list()).length, 0)
    } finally {
      await fs.rm(dataDir, { recursive: true, force: true })
    }
  }

  // C6 image formats: JPEG/GIF/WebP accepted, extension mismatch rejected, >10MB rejected
  await fixture(async (v) => {
    let note = await v.create('Q.md', 'Q')

    note = await v.image('Assets/a.jpg', 'Q.md', note.version, { storage: 'file', base64: JPEG_BYTES.toString('base64') })
    note = await v.image('Assets/b.jpeg', 'Q.md', note.version, { storage: 'file', base64: JPEG_BYTES.toString('base64') })
    note = await v.image('Assets/c.gif', 'Q.md', note.version, { storage: 'file', base64: GIF_BYTES.toString('base64') })
    note = await v.image('Assets/d.webp', 'Q.md', note.version, { storage: 'file', base64: WEBP_BYTES.toString('base64') })
    note = await v.image('Assets/e.png', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG_B64 })
    assert.ok(note.content.includes('![[a.jpg]]'))
    assert.ok(note.content.includes('![[b.jpeg]]'))
    assert.ok(note.content.includes('![[c.gif]]'))
    assert.ok(note.content.includes('![[d.webp]]'))
    assert.ok(note.content.includes('![[e.png]]'))

    // Mismatched extension vs detected signature
    await assert.rejects(
      v.image('Assets/bad.png', 'Q.md', note.version, { storage: 'file', base64: JPEG_BYTES.toString('base64') }),
      /signature mismatch/i,
    )
    await assert.rejects(
      v.image('Assets/bad2.jpg', 'Q.md', note.version, { storage: 'file', base64: GIF_BYTES.toString('base64') }),
      /signature mismatch/i,
    )
    await assert.rejects(
      v.image('Assets/bad3.webp', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG_B64 }),
      /signature mismatch/i,
    )
    // Unsupported extension
    await assert.rejects(
      v.image('Assets/bad.bmp', 'Q.md', note.version, { storage: 'file', base64: TINY_PNG_B64 }),
      /Unsupported image extension/i,
    )
    // > 10 MB rejected (buffer path goes straight to validateImageBuffer)
    const big = Buffer.concat([TINY_PNG.subarray(0, 8), Buffer.alloc(MAX_IMAGE_BYTES)])
    assert.ok(big.length > MAX_IMAGE_BYTES)
    assert.throws(() => validateImageBuffer(big, 'big.png'), /exceeds maximum size/i)
    await assert.rejects(
      v.image('Assets/big.png', 'Q.md', note.version, { storage: 'file', bytes: big }),
      /exceeds maximum size/i,
    )
    await assert.rejects(v.resolve('Assets/big.png', true), { code: 'ENOENT' })
    await assert.rejects(v.resolve('Assets/bad.png', true), { code: 'ENOENT' })
    // Note unchanged after failed image calls
    assert.equal((await v.read('Q.md')).version, note.version)
  })
})

