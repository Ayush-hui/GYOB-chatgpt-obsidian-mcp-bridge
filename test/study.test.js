import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { start } from '../src/server.js'

const startArgs = {
  subject: 'Stats',
  title: 'Average',
  question: 'Find the mean of 2 and 4.',
  exam: 'Quiz',
  year: '2025',
  number: '1',
}
const first = {
  given: '2, 4',
  asked: 'Mean',
  clues: 'mean',
  why: 'Equal shares',
  basics: [{ name: 'Addition', meaning: 'Combine', purpose: 'Find total', memory: 'Put together' }],
  concepts: [
    {
      name: 'Mean',
      meaning: 'Equal share',
      example: '1 and 3 give 2',
      confusion: 'Count values',
      notes: 'My wording',
      memory: 'Share',
    },
  ],
}
const second = {
  formulas: [
    {
      name: 'Average',
      latex: '\\frac{S}{n}',
      reading: 'Sum over count',
      use: 'Mean',
      conditions: 'Positive count',
      limits: 'Empty list',
    },
  ],
  symbols: [{ symbol: 'n', pronunciation: 'en', meaning: 'Count' }],
  patterns: [
    {
      name: 'Equal share',
      recognition: 'Mean',
      method: 'Add and divide',
      similar: 'Median',
      variation: 'Find missing total',
      alternative: 'Mode',
      variant: 'Group scores',
    },
  ],
  steps: ['Add to get 6', 'Divide by 2'],
  answer: '3',
  check: '3 times 2 is 6',
  memory: 'Share',
  shortcut: 'Midpoint for two',
  mistakes: 'Wrong count',
  practice: 'Find the mean of 4 and 6.',
  checked_answer: '10/2 = 5',
}
const png = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/lXcAAAAASUVORK5CYII='
const save = (s, fields) => ({ study_id: s.study_id, ticket: s.ticket, ...fields })

async function fixture(t) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'gyob-study-'))
  const root = path.join(tmp, 'vault')
  const dir = path.join(root, 'Stats', 'Weekly Syllabus')
  await fs.mkdir(dir, { recursive: true })
  await fs.writeFile(path.join(dir, 'Week 3.md'), '| ID | Concept |\n|---|---|\n| W3.01 | Mean |')
  const token = 'a'.repeat(40)
  let server
  async function restart() {
    if (server) await new Promise((resolve) => server.close(resolve))
    server = await start({ root, dataDir: path.join(tmp, 'data'), token, port: 0 })
    return server.bridge.vault
  }
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve))
    await fs.rm(tmp, { recursive: true, force: true })
  })
  async function call(args, chat = 'chat') {
    const params = {
      name: args.ticket ? 'save_study' : 'study_context',
      arguments: args,
      _meta: { 'openai/session': chat },
    }
    const res = await fetch(server.bridge.getLocalUrl() + '/mcp', {
      method: 'POST',
      headers: { authorization: 'Bearer ' + token, 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params }),
    })
    const { result } = await res.json()
    if (result.isError) throw new Error(result.content[0].text)
    return JSON.parse(result.content[0].text)
  }
  return { call, restart, vault: await restart() }
}

test('study over authenticated MCP: isolated chats, restart, retry, personal edits, moved screenshot and completion', async (t) => {
  const { call, restart, vault } = await fixture(t)
  const s = await call(startArgs)
  assert.match(s.skill, /Understand/)
  assert.equal(s.syllabus[0].id, 'W3.01')
  assert.equal((await call({})).skill, undefined)
  assert.ok((await call({ reload: true })).skill)
  await assert.rejects(call({ study_id: s.study_id }, 'other'), /valid study_id/)
  assert.ok((await call(startArgs, 'other')).skill)
  await assert.rejects(call(save(s, { ...first, answer: '3' })), /Stay at concepts/)
  const args = save(s, { ...first, screenshot: { base64: png } })
  const solve = await call(args)
  assert.equal(solve.stage, 2)
  assert.match(solve.skill, /Solve/)
  const q = await vault.read(solve.path, true)
  assert.match(q.content, /screenshot\n\n!\[image\]\(data:image\/png/)
  assert.match(q.content, /W3\.01/)
  assert.doesNotMatch(q.content, /Step by step solution\n\n1\./)
  await vault.append(solve.path, 'Keep my edits', q.version)
  await vault.move(solve.path, 'Stats/Reviewed.md')
  await restart()
  assert.equal((await call(args)).replayed, true)
  assert.equal((await call({})).stage, 2)
  const practice = await call(save(solve, second))
  assert.equal(practice.path, 'Stats/Reviewed.md')
  assert.equal(practice.stage, 3)
  assert.match(practice.skill, /Test myself/)
  const done = await call(
    save(practice, { notes: 'My shortcut', difficulties: [{ difficulty: 'Count', test: 'How many?' }] }),
  )
  assert.equal(done.stage, 'complete')
  const final = (await vault.read(done.path, true)).content
  assert.match(final, /Keep my edits/)
  assert.match(final, /My shortcut/)
  assert.match(final, /\| Count \| How many\? \|/)
  assert.match(final, /> \[!check\]- Check my answer\n> 10\/2 = 5/)
  assert.equal(final.match(/data:image/g).length, 1)
  assert.match(final, /\\frac\{S\}\{n\}/)
  assert.equal(
    (await vault.inventory()).entries.some((e) => e.type === 'attachment'),
    false,
  )
})

test('save scope, early formulas, explicit image file, pause and conflicting edits', async (t) => {
  const { call, vault } = await fixture(t)
  const s = await call(startArgs)
  await assert.rejects(call(save(s, { ...first, path: 'Other.md' })), /field/)
  await assert.rejects(call(save(s, { ...first, ticket: 'stale' })), /Resume/)
  await assert.rejects(call(save(s, { ...first, screenshot: { base64: 'bad' } })))
  assert.equal((await vault.inventory()).entries.filter((e) => e.type === 'note').length, 1)
  const solve = await call(
    save(s, {
      ...first,
      formulas: second.formulas,
      symbols: second.symbols,
      screenshot: { base64: png, storage: 'file' },
    }),
  )
  assert.match((await vault.read(solve.path)).content, /!\[\[Q001-screenshot.png\]\]/)
  const { practice, checked_answer, formulas, symbols, ...solution } = second
  const update = vault.updateUnlocked.bind(vault)
  let once = true
  vault.updateUnlocked = async (p, c, v) => {
    if (once && p === solve.path) {
      once = false
      await update(p, (await vault.read(p)).content + '\nPersonal edit\n', v)
    }
    return update(p, c, v)
  }
  const testStage = await call(save(solve, { ...solution, pause: true }))
  assert.equal(testStage.stage, 3)
  assert.ok(!testStage.skill)
  assert.equal((await call({})).practice_saved, false)
  const done = await call(save(testStage, { practice, checked_answer }))
  const text = (await vault.read(done.path)).content
  assert.match(text, /Personal edit/)
  assert.equal(text.match(/\\frac/g).length, 1)
  assert.match(text, /formula-average/)
  assert.match(text, /Pronunciation|Say it/)
  assert.match(text, /10\/2 = 5/)
  assert.equal((await vault.inventory()).entries.filter((e) => e.type === 'attachment').length, 1)
})

test('interruption resumes missing writes, pause and skill reuse work, two questions share indexes', async (t) => {
  const { call, vault } = await fixture(t)
  const s = await call(startArgs)
  const create = vault.createUnlocked.bind(vault)
  vault.createUnlocked = async (p, c) => {
    if (p.includes('Questions/')) throw new Error('interrupted')
    return create(p, c)
  }
  await assert.rejects(call(save(s, first)), /interrupted/)
  vault.createUnlocked = create
  assert.equal((await call({})).stage, 1)
  const solve = await call(save(s, { ...first, pause: true }))
  assert.equal(solve.skill, undefined)
  assert.deepEqual(solve.written, [solve.path])
  assert.ok((await call({})).skill)
  const test = await call(save(solve, second))
  await call(save(test, {}))
  const next = await call({ ...startArgs, number: '2', question: 'Find the mean of 3 and 5.' })
  assert.equal(next.skill, undefined)
  const nextSolve = await call(save(next, first))
  const nextTest = await call(save(nextSolve, second))
  assert.equal(nextTest.question_id, 'Q002')
  const index = (await vault.read('Stats/Patterns/Pattern Index.md')).content
  assert.equal(index.match(/\^pattern-equal-share/g).length, 1)
  assert.match(index, /Quiz · 2025 \| 2 \|/)
  assert.match(index, /Q001.*Q002/)
  assert.match(index, /> \| Similar-looking patterns/)
  const fallback = await call(startArgs, null)
  await assert.rejects(call({}, null), /valid study_id/)
  assert.equal((await call({ study_id: fallback.study_id }, null)).stage, 1)
})
